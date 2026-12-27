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

    def test_old_workspace_follows_current_channel_without_provisioning_flag(self):
        def render(text):
            return seed.reconcile_config_text(text, model="default", proxy_base_url=PROXY)

        def catalog(text):
            return tomllib.loads(text)["model_providers"]["OpenAI"].get("model_catalog_url")

        with patch.dict(os.environ, {}, clear=True), patch.object(seed, "_discover_catalog", return_value=None) as probe:
            first = render('model = "keep"\nmodel_reasoning_effort = "xhigh"\n')
            self.assertIsNone(catalog(first))
            probe.return_value = PROXY + "/models?argus_catalog=" + "a" * 32
            upgraded = render(first)
            self.assertEqual(catalog(upgraded), probe.return_value)
            self.assertEqual(catalog(render("")), probe.return_value)
            self.assertEqual(render(upgraded), upgraded)
            previous = upgraded.replace(probe.return_value, PROXY + "/models")
            self.assertEqual(catalog(render(previous)), probe.return_value)
            probe.return_value = PROXY + "/models?argus_catalog=" + "b" * 32
            rotated = render(upgraded)
            self.assertEqual(catalog(rotated), probe.return_value)
            os.environ["ARGUS_CODEX_MODEL_CATALOG"] = "1"  # A stale Pod declaration cannot override the gateway.
            probe.return_value = None
            self.assertEqual(tomllib.loads(render(rotated)), tomllib.loads(first))

    def test_explicit_catalogs_and_opt_out_survive_reconciliation(self):
        with patch.object(seed, "_discover_catalog", side_effect=AssertionError("unexpected lookup")):
            for text in (
                'model_catalog_json = "/workspace/models.json"\n',
                "[features]\napi_key_model_discovery = false\n",
                '[model_providers.OpenAI]\nname = "Custom"\nenv_key = "MY_KEY"\n',
                '[model_providers.OpenAI]\nenv_key = "ARGUS_OPENAI_TOKEN"\n'
                'model_catalog_url = "https://example.org/custom"\n',
            ):
                rendered = seed.reconcile_config_text(text, model="m", proxy_base_url=PROXY)
                self.assertTrue(all(line in rendered.splitlines() for line in text.splitlines()))
                self.assertNotIn(PROXY + "/models", rendered)

    def test_ssh_refresh_changes_only_the_managed_catalog(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(seed, "_discover_catalog") as probe:
            home = Path(tmp)
            path = home / "config.toml"

            def refresh():
                seed.seed_codex_config(home, proxy_base_url=PROXY, catalog_only=True)

            refresh()
            self.assertFalse(path.exists())
            for text in ("", "[features]\n", 'model_provider = "other"\n', 'model = "gpt-5.5"\n' + GENERATED):
                path.write_text(text)
                refresh()
                self.assertEqual(path.read_text(), text)
            probe.assert_not_called()
            text = (
                '[model_providers."OpenAI"] # managed\n'
                f'base_url = "{PROXY}"\nenv_key = "ARGUS_OPENAI_TOKEN"\n' + GENERATED
            )
            path.write_text(text)
            probe.return_value = PROXY + "/models?argus_catalog=" + "a" * 32
            refresh()
            cfg = tomllib.loads(path.read_text())
            self.assertEqual(cfg["model_providers"]["OpenAI"].pop("model_catalog_url"), probe.return_value)
            self.assertEqual(cfg, tomllib.loads(text))
            symlink = home / "other"
            path.rename(symlink)
            path.symlink_to(symlink)
            probe.reset_mock()
            refresh()
            self.assertTrue(path.is_symlink())
            probe.assert_not_called()

    def test_discovery_only_accepts_a_gateway_scope_and_never_follows_redirects(self):
        with (
            patch.dict(os.environ, {"ARGUS_OPENAI_TOKEN": "session-only"}, clear=True),
            patch.object(seed.http.client, "HTTPConnection") as client,
        ):
            conn = client.return_value
            response = conn.getresponse.return_value.__enter__.return_value
            response.status = 204
            response.getheader.return_value = "a" * 32
            self.assertEqual(seed._discover_catalog(PROXY), PROXY + "/models?argus_catalog=" + "a" * 32)
            conn.request.assert_called_once_with("HEAD", "/openai/v1/models", headers={"Authorization": "Bearer session-only"})
            response.status = 302
            self.assertIsNone(seed._discover_catalog(PROXY))
            self.assertEqual(conn.request.call_count, 2)
            response.status = 204
            response.getheader.return_value = "https://other.invalid/"
            self.assertIsNone(seed._discover_catalog(PROXY))
            conn.request.side_effect = TimeoutError()
            self.assertIsNone(seed._discover_catalog(PROXY))
            self.assertEqual(conn.close.call_count, 4)

    def test_edit_while_checking_catalog_is_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            path = home / "config.toml"
            path.write_text('model = "initial"\n')

            def edit(_):
                path.write_text('model = "new"\n')
                return None

            with patch.object(seed, "_discover_catalog", side_effect=edit):
                seed.seed_codex_config(home, proxy_base_url=PROXY)
            self.assertEqual(path.read_text(), 'model = "new"\n')
