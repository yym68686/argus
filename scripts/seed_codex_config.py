#!/usr/bin/env python3
"""Prepare a Codex home without installing project instructions or tools."""

import hashlib
import http.client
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


def _discover_catalog(proxy: str) -> str | None:
    """Ask only the configured Argus gateway. Never follow redirects or use a shell HTTP proxy."""
    token = os.getenv("ARGUS_OPENAI_TOKEN")
    if not proxy or not token:
        return None
    try:
        url = urlsplit(proxy)
        if (
            url.scheme not in ("http", "https")
            or not url.hostname
            or url.username is not None
            or url.query or url.fragment
        ):
            return None
        client = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        conn = client(url.hostname, url.port, timeout=2)
        try:
            conn.request("HEAD", url.path + "/models", headers={"Authorization": "Bearer " + token})
            with conn.getresponse() as response:
                scope = response.getheader("X-Argus-Catalog", "")
                if response.status == 204 and re.fullmatch(r"[a-f0-9]{32}", scope):
                    return proxy + "/models?argus_catalog=" + scope
        finally:
            conn.close()
    except (OSError, ValueError, http.client.HTTPException):
        # Unavailable gateway or older deployment. Leave the bundled picker usable.
        pass
    return None


def _managed_catalog(data: dict, provider: dict, proxy: str) -> str | None:
    current = provider.get("model_catalog_url")
    if current is not None:
        old_base = str(provider.get("base_url", "")).rstrip("/")
        if not any(
            re.fullmatch(re.escape(base) + r"/models(?:\?argus_catalog=[a-f0-9]{32})?", current)
            for base in (old_base, proxy)
            if base
        ):
            return current  # A user-supplied URL is not managed by Argus.
    if data.get("model_catalog_json") or data.get("features", {}).get("api_key_model_discovery") is False:
        return None
    return _discover_catalog(proxy)


def reconcile_config_text(text: str, *, model: str, proxy_base_url: str, catalog_only: bool = False) -> str:
    proxy = proxy_base_url.strip().rstrip("/")
    if not catalog_only:
        text = remove_legacy_tool(text, proxy)
    data = tomllib.loads(text)
    if not catalog_only:
        defaults = {"model": model, "model_reasoning_effort": "high"}
        if proxy:
            defaults["model_provider"] = "OpenAI"
        text = "".join(f"{k} = {json.dumps(v)}\n" for k, v in defaults.items() if k not in data) + text

    if proxy and data.get("model_provider", "OpenAI") == "OpenAI":
        providers = data.get("model_providers", {})
        existing = providers.get("OpenAI")
        if catalog_only and (not existing or existing.get("base_url") != proxy):
            return text
        if existing is None:
            catalog = _managed_catalog(data, {}, proxy)
            catalog_line = f"model_catalog_url = {json.dumps(catalog)}\n" if catalog else ""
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
            catalog = _managed_catalog(data, existing, proxy)
            for key, value in (("base_url", proxy), ("model_catalog_url", catalog)):
                if existing.get(key) == value:
                    continue
                expected = tomllib.loads(text)
                if value is None:
                    del expected["model_providers"]["OpenAI"][key]
                else:
                    expected["model_providers"]["OpenAI"][key] = value
                header = re.search(
                    r"""(?m)^[ \t]*\[model_providers\.(?:OpenAI|"OpenAI"|'OpenAI')\][ \t]*(?:#.*)?\r?$""", text
                )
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
                try:
                    if tomllib.loads(changed) == expected:
                        text = changed
                except tomllib.TOMLDecodeError:
                    # An apparent header in a multiline string is not a TOML table.
                    continue
    tomllib.loads(text)
    return text


def seed_codex_config(home: Path, *, env_model: str = "", proxy_base_url: str = "", catalog_only: bool = False) -> None:
    path = home / "config.toml"
    if catalog_only and (not path.is_file() or path.is_symlink()):
        return
    home.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise ValueError("Refusing to rewrite a linked config.toml")
    original = path.read_bytes().decode() if path.exists() else ""
    legacy = home / "argus-agent-model"
    if not catalog_only and legacy.is_file() and not legacy.is_symlink():
        env_model = legacy.read_text()
    model = env_model.strip()
    if not re.fullmatch(r"[A-Za-z0-9._:/+-]{1,128}", model):
        model = DEFAULT_MODEL
    rendered = reconcile_config_text(original, model=model, proxy_base_url=proxy_base_url, catalog_only=catalog_only)
    if original == rendered:
        return
    with tempfile.NamedTemporaryFile(dir=home, delete=False) as handle:
        tmp = Path(handle.name)
        try:
            handle.write(rendered.encode())
            handle.close()
            # A user or a second launcher can edit the file during discovery.
            if path.is_symlink() or (path.read_bytes().decode() if path.exists() else "") != original:
                return
            if path.exists():
                tmp.chmod(path.stat().st_mode & 0o777)
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[2:] not in ([], ["--catalog-only"]):
        sys.exit("usage: seed_codex_config.py CODEX_HOME [--catalog-only]")
    only_catalog = "--catalog-only" in sys.argv[2:]
    seed_codex_config(
        Path(sys.argv[1]),
        catalog_only=only_catalog,
        env_model=os.getenv("ARGUS_CODEX_MODEL", ""),
        proxy_base_url=os.getenv("ARGUS_CODEX_OPENAI_PROXY_BASE_URL", ""),
    )
    if not only_catalog:
        retire_generated_instructions(Path(os.getenv("APP_WORKSPACE", "/workspace")))
