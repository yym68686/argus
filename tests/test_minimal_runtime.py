import hashlib
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import tomllib
import yaml

from scripts import seed_codex_config as seed

ROOT = Path(__file__).resolve().parents[1]
PROXY = "http://argus-gateway:8080/openai/v1"
GENERATED = """[mcp_servers.argus]
url = "http://argus-gateway:8080/mcp"
bearer_token_env_var = "ARGUS_MCP_TOKEN"
"""


class RuntimeTests(unittest.TestCase):
    def test_fugue_only(self):
        manifest = yaml.safe_load((ROOT / "fugue.yaml").read_text())
        services = manifest["services"]
        self.assertEqual(set(services), {"web", "gateway", "postgres", "runtime", "telegram-bot"})
        self.assertEqual(manifest["env_file"], ".env.fugue.example")
        shared = (ROOT / manifest["env_file"]).read_text()
        self.assertFalse(any(line.strip() and not line.lstrip().startswith("#") for line in shared.splitlines()))
        self.assertEqual(services["runtime"]["network_mode"], "internal")
        self.assertEqual(services["telegram-bot"]["network_mode"], "internal")
        self.assertEqual(services["runtime"]["port"], 7777)
        self.assertEqual(services["gateway"]["env"]["ARGUS_FUGUE_RUNTIME_NETWORK_POLICY"], "required")
        for suffix in ("WORKSPACE_STORAGE_CLASS", "WORKSPACE_STORAGE_MODE", "RUNTIME_ID"):
            self.assertNotIn("ARGUS_FUGUE_" + suffix, services["gateway"]["env"])
        for key in ("runtime", "web", "gateway"):
            build = services[key]["build"]
            recipe = (ROOT / build["context"] / build["dockerfile"]).read_text()
            for tool in ("sshd", "node-host", "openssh-server", "start_runtime.sh", "docker.sock"):
                self.assertNotIn(tool, recipe)

    def test_exact_generated_mcp_only_and_idempotent(self):
        original = (
            """model = "custom"
model_reasoning_effort = "low"
last_seen = 2026-05-05
[mcp_servers.example]
command = "/user/service"
"""
            + GENERATED
            + """
[projects."/workspace"]
trust_level = "trusted"
"""
        )
        rendered = seed.reconcile_config_text(original, model="other", proxy_base_url=PROXY)
        config = tomllib.loads(rendered)
        self.assertEqual(config["model"], "custom")
        self.assertEqual(config["model_reasoning_effort"], "low")
        self.assertEqual(config["mcp_servers"], {"example": {"command": "/user/service"}})
        self.assertEqual(config["projects"]["/workspace"]["trust_level"], "trusted")
        self.assertEqual(config["model_providers"]["OpenAI"]["env_key"], "ARGUS_OPENAI_TOKEN")
        self.assertEqual(seed.reconcile_config_text(rendered, model="other", proxy_base_url=PROXY), rendered)
        self.assertNotIn("mcp_servers", tomllib.loads(seed.remove_legacy_tool(GENERATED, PROXY)))
        for raw in [
            GENERATED + "enabled = false\n",
            GENERATED.replace("argus-gateway", "custom.example"),
            'notes = """\n' + GENERATED + '\n"""\n',
        ]:
            self.assertEqual(seed.remove_legacy_tool(raw, PROXY), raw)

    def test_custom_provider_and_history_survive_upgrade(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            cfg = home / "config.toml"
            cfg.write_text('model_provider = "ours"\n[model_providers.ours]\nname = "Personal"\n')
            hist = home / "history.jsonl"
            hist.write_bytes(b"unchanged")
            seed.seed_codex_config(home, proxy_base_url=PROXY)
            self.assertEqual(tomllib.loads(cfg.read_text())["model_providers"], {"ours": {"name": "Personal"}})
            self.assertEqual(hist.read_bytes(), b"unchanged")
            invalid = "model = ["
            cfg.write_text(invalid)
            with self.assertRaises(tomllib.TOMLDecodeError):
                seed.seed_codex_config(home, proxy_base_url=PROXY)
            self.assertEqual(cfg.read_text(), invalid)

    def test_old_instructions_are_archived_only_on_exact_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw = b"controlled fixture\n"
            digest = hashlib.sha256(raw).hexdigest()
            target = root / "AGENTS.md"
            with patch.object(seed, "LEGACY_INSTRUCTIONS", {digest}):
                target.write_bytes(raw + b"user instructions")
                seed.retire_generated_instructions(root)
                self.assertEqual(target.read_bytes(), raw + b"user instructions")
                target.write_bytes(raw)
                seed.retire_generated_instructions(root)
                self.assertFalse(target.exists())
                self.assertEqual((root / f".argus-legacy-instructions-{digest}.md").read_bytes(), raw)
                target.symlink_to(root / f".argus-legacy-instructions-{digest}.md")
                seed.retire_generated_instructions(root)
                self.assertTrue(target.is_symlink())

    def test_runner_does_not_create_agent_files_or_replace_user_content(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stub = root / "codex"
            stub.write_text('#!/bin/sh\n[ "$1" = app-server ] && [ "$#" = 1 ] || exit 2\npwd\necho "$CODEX_HOME"\n')
            stub.chmod(0o700)
            workspace = root / "work"
            env = {
                "APP_WORKSPACE": str(workspace),
                "PATH": f"{root}:{os.environ['PATH']}",
                "ARGUS_CODEX_OPENAI_PROXY_BASE_URL": PROXY,
            }

            def start():
                return subprocess.run(
                    ["sh", str(ROOT / "run_app_server.sh")], env=env, capture_output=True, check=True, text=True
                )

            result = start()
            self.assertEqual(
                [Path(s).resolve() for s in result.stdout.splitlines()],
                [workspace.resolve(), workspace.resolve() / ".codex"],
            )
            self.assertEqual({f.name for f in workspace.iterdir()}, {".codex", ".argus"})
            for name in ("AGENTS.md", "HEARTBEAT.md", "SOUL.md", "USER.md", "MEMORY.md"):
                (workspace / name).write_text("user content")
            start()
            self.assertTrue(all(p.read_text() == "user content" for p in workspace.glob("*.md")))
            self.assertFalse((workspace / ".codex" / "skills").exists())
            self.assertNotIn("mcp_servers", tomllib.loads((workspace / ".codex" / "config.toml").read_text()))

    def test_only_supported_providers_get_catalog_url(self):
        first = seed.reconcile_config_text("", model="default", proxy_base_url=PROXY)
        self.assertNotIn("model_catalog_url", first)
        with_catalog = seed.reconcile_config_text(first, model="default", proxy_base_url=PROXY, catalog=True)
        self.assertEqual(
            tomllib.loads(with_catalog)["model_providers"]["OpenAI"]["model_catalog_url"], PROXY + "/models"
        )
        without_catalog = seed.reconcile_config_text(with_catalog, model="default", proxy_base_url=PROXY)
        self.assertEqual(tomllib.loads(first), tomllib.loads(without_catalog))
