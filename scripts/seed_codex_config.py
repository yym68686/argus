#!/usr/bin/env python3
"""Prepare a Codex home without installing project instructions or tools."""

import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import tomllib
from urllib.parse import urlsplit

# SHA-256 of the two historical renderings (shell and gateway) at each
# revision of docs/templates/AGENTS.default.md. Never match on name alone.
LEGACY_INSTRUCTIONS = {
    "00c027c25e35c8ff09f135236d4ca8be7cd397e0166c3e847afac8627a58f357",  # a0d54bb
    "d89c2d03ed83f3b49b1cd2470c3f574817240a14b8621aa1487b439066da06a1",  # a0d54bb
    "cad93d23438a45087a8499465fe5ed359088791e3dafcff2775da313f515a12d",  # 873b20d
    "c52710aa6f54baa87273db40418a558b11fce99e3a7dd8a556ae7c9b1c1734f8",  # 873b20d
    "a121cf2ac0d6ce37784fa723b989c5e0530789d845589404621d8575a83fc693",  # 64a0db2
    "80c3d4179091ef17db366148035b9232dda58b50785022afdf1b1c6e602d6732",  # 64a0db2
    "d331c276325e70b55a5aa47dc1214104961531391a8a1c818f739e8523206602",  # 27171d7
    "2e899aa3ebdc6136a72644a74ba0370b9776c4416e10c742697f8e1cdb973960",  # 27171d7
    "c42d622ad6ffba738d1e1cfc6fa5befef1219cbdf1f4bd4c1b03ba8914b6a6a2",  # dca15f9
    "f9c4ae1c370e5fc89b1462c03d57eb5ca121c5c0554880a2d1f938db53e80517",  # dca15f9
    "1adbdc4fea31219265c3028f0c7fd7ec9179f81e47e313bd2ab9bbdd81b3278c",  # df7f881
    "7f218ec6c9fd1022e31bc92abdb5c605e3b32b3532723039b019ff1b17e40962",  # df7f881
    "c3c5ed06a8d487015a2627b7ff5b2b74caa0153e25f01cbff5d4b6614a60508f",  # 32416fb
    "6c8b10e6cc3bdc984c264648c7f75d1fa46a84b8df574d1a4c2f6e6c3874da94",  # 32416fb
    "daa4e9414956ba76e6dae4d3d36982be6f01ab05fa03a411aeba900e84e29977",  # 4a6d1fa
    "16a06298debae5f7813fd907d486e7a0af96e8474191b26e6d81c6b12cb46fb1",  # 4a6d1fa
}
DEFAULT_MODEL = "gpt-5.4"


def retire_generated_instructions(workspace: Path) -> None:
    path = workspace / "AGENTS.md"
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
        return
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest not in LEGACY_INSTRUCTIONS:
        return
    # Preserve the original on the same volume. Never overwrite an earlier
    # backup (including a file placed there by the user).
    backup = workspace / f".argus-legacy-instructions-{digest}.md"
    try:
        os.link(path, backup, follow_symlinks=False)
    except FileExistsError:
        if backup.is_symlink() or not backup.is_file() or backup.read_bytes() != path.read_bytes():
            raise RuntimeError("Legacy instruction backup name is already in use")
    if path.is_file() and not path.is_symlink() and hashlib.sha256(path.read_bytes()).hexdigest() == digest:
        path.unlink()


def remove_legacy_tool(text: str, proxy: str) -> str:
    data = tomllib.loads(text)
    tools = data.get("mcp_servers", {})
    if not isinstance(tools, dict):
        return text
    entry = tools.get("argus")
    endpoints = {"http://gateway:8080/mcp"}
    if proxy:
        url = urlsplit(proxy)
        endpoints.add(f"{url.scheme}://{url.netloc}/mcp")
    if not any(entry == {"url": url, "bearer_token_env_var": "ARGUS_MCP_TOKEN"} for url in endpoints):
        return text
    # Remove only the generated table. A similar string in a multiline
    # project setting must never be interpreted as a real table header.
    # Work with the parsed table in place. TOML values can include datetimes.
    del tools["argus"]
    if not tools:
        del data["mcp_servers"]
    for match in re.finditer(r"(?m)^[ \t]*\[mcp_servers\.argus\][ \t]*\r?$", text):
        end = re.search(r"(?m)^[ \t]*\[", text[match.end() :])
        stop = match.end() + end.start() if end else len(text)
        candidate = text[: match.start()] + text[stop:]
        try:
            check = tomllib.loads(candidate)
        except tomllib.TOMLDecodeError:
            continue
        if check.get("mcp_servers") == {}:
            del check["mcp_servers"]
        if check == data:
            return candidate
    return text


def reconcile_config_text(text: str, *, model: str, proxy_base_url: str, catalog: bool = False) -> str:
    proxy = proxy_base_url.strip().rstrip("/")
    text = remove_legacy_tool(text, proxy)
    data = tomllib.loads(text)
    defaults = {"model": model, "model_reasoning_effort": "high"}
    if proxy:
        defaults["model_provider"] = "OpenAI"
    prefix = "".join(f"{k} = {json.dumps(v)}\n" for k, v in defaults.items() if k not in data)
    text = prefix + text

    if proxy and data.get("model_provider", "OpenAI") == "OpenAI":
        catalog_line = f"model_catalog_url = {json.dumps(proxy + '/models')}\n" if catalog else ""
        providers = data.get("model_providers", {})
        existing = providers.get("OpenAI")
        if existing is None:
            text += (
                '\n[model_providers.OpenAI]\nname = "OpenAI"\n'
                f"base_url = {json.dumps(proxy)}\n"
                f"{catalog_line}"
                'wire_api = "responses"\nenv_key = "ARGUS_OPENAI_TOKEN"\n'
                "requires_openai_auth = false\nsupports_websockets = false\n"
            )
        elif existing.get("env_key") == "ARGUS_OPENAI_TOKEN":
            # Older managed providers have no model catalog. Update just
            # managed URLs, checking the full parse before committing.
            for key, value in (("base_url", proxy), ("model_catalog_url", proxy + "/models")):
                if key == "model_catalog_url" and not catalog:
                    # Remove only the default URL that Argus previously set.
                    if existing.get(key) != str(existing.get("base_url", "")).rstrip("/") + "/models":
                        continue
                    value = None
                if existing.get(key) == value:
                    continue
                expected = tomllib.loads(text)
                if value is None:
                    del expected["model_providers"]["OpenAI"][key]
                else:
                    expected["model_providers"]["OpenAI"][key] = value
                header = re.search(r"(?m)^\[model_providers\.OpenAI\][ \t]*\r?$", text)
                if header is None:
                    continue
                start = header.end()
                match = re.search(r"(?m)^\s*" + key + r"\s*=.*$", text[start:])
                line = f"{key} = {json.dumps(value)}" if value is not None else ""
                if key not in existing:
                    changed = text[:start] + "\n" + line + text[start:]
                elif match:
                    changed = text[: start + match.start()] + "\n" + line + text[start + match.end() :]
                else:
                    continue
                if tomllib.loads(changed) == expected:
                    text = changed
    tomllib.loads(text)
    return text


def seed_codex_config(home: Path, *, env_model: str = "", proxy_base_url: str = "", catalog: bool = False) -> None:
    home.mkdir(parents=True, exist_ok=True)
    path = home / "config.toml"
    if path.is_symlink():
        raise ValueError("Refusing to rewrite a linked config.toml")
    original = path.read_bytes().decode() if path.exists() else ""
    legacy = home / "argus-agent-model"
    model = (legacy.read_text() if legacy.is_file() and not legacy.is_symlink() else env_model).strip()
    if not re.fullmatch(r"[A-Za-z0-9._:/+-]{1,128}", model):
        model = DEFAULT_MODEL
    rendered = reconcile_config_text(original, model=model, proxy_base_url=proxy_base_url, catalog=catalog)
    if original == rendered:
        return
    with tempfile.NamedTemporaryFile(dir=home, delete=False) as handle:
        tmp = Path(handle.name)
        try:
            handle.write(rendered.encode())
            handle.close()
            if path.exists():
                tmp.chmod(path.stat().st_mode & 0o777)
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


if __name__ == "__main__":
    seed_codex_config(
        Path(sys.argv[1]),
        catalog=os.getenv("ARGUS_CODEX_MODEL_CATALOG") == "1",
        env_model=os.getenv("ARGUS_CODEX_MODEL", ""),
        proxy_base_url=os.getenv("ARGUS_CODEX_OPENAI_PROXY_BASE_URL", ""),
    )
    retire_generated_instructions(Path(os.getenv("APP_WORKSPACE", "/workspace")))
