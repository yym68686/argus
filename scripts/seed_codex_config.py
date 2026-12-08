#!/usr/bin/env python3
"""Seed or reconcile managed Codex settings in $CODEX_HOME/config.toml.

Preserves existing user or Codex-managed keys and sections (such as [projects],
[plugins], [marketplaces], and custom model/reasoning choices) while keeping
Argus gateway MCP and model-provider routing settings up to date.
"""

from __future__ import annotations

import os
from pathlib import Path
import re
import sys
import tempfile
import tomllib
from typing import Any


DEFAULT_MODEL = "gpt-5.4"
DEFAULT_REASONING_EFFORT = "high"
DEFAULT_MCP_URL = "http://gateway:8080/mcp"
PROVIDER_ID = "OpenAI"
MODEL_RE = re.compile(r"^[A-Za-z0-9._:/+-]{1,128}$")
BARE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]+$")
HEADER_RE = re.compile(r"^\s*\[(.+)\]\s*(?:#.*)?$")
KEY_ASSIGN_RE = re.compile(r'^\s*("[^"\\]*(?:\\.[^"\\]*)*"|\'[^\']*\'|[A-Za-z0-9_-]+)\s*=')


def normalize_model(raw: str | None) -> str:
    value = str(raw or "").replace("\r", "").replace("\n", "").strip()
    if not value or not MODEL_RE.fullmatch(value):
        return DEFAULT_MODEL
    return value


def _toml_quote(value: str) -> str:
    escaped = (
        value.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\b", "\\b")
        .replace("\t", "\\t")
        .replace("\n", "\\n")
        .replace("\f", "\\f")
        .replace("\r", "\\r")
    )
    return f'"{escaped}"'


def _toml_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return _toml_quote(value)
    raise TypeError(f"Unsupported TOML value type: {type(value).__name__}")


def _toml_key_segment(segment: str) -> str:
    if BARE_KEY_RE.fullmatch(segment):
        return segment
    return _toml_quote(segment)


def _split_toml_path(raw_path: str) -> tuple[str, ...]:
    text = raw_path.strip()
    if text.startswith("[") and text.endswith("]"):
        return ()
    parts: list[str] = []
    idx = 0
    length = len(text)
    while idx < length:
        while idx < length and text[idx].isspace():
            idx += 1
        if idx >= length:
            break
        ch = text[idx]
        if ch in {'"', "'"}:
            quote = ch
            idx += 1
            buf: list[str] = []
            while idx < length:
                c = text[idx]
                if c == "\\" and quote == '"' and idx + 1 < length:
                    idx += 1
                    buf.append(text[idx])
                    idx += 1
                    continue
                if c == quote:
                    idx += 1
                    break
                buf.append(c)
                idx += 1
            parts.append("".join(buf))
        else:
            start = idx
            while idx < length and text[idx] not in ". \t":
                idx += 1
            parts.append(text[start:idx])
        while idx < length and text[idx].isspace():
            idx += 1
        if idx < length and text[idx] == ".":
            idx += 1
    return tuple(parts)


def _unquote_key(token: str) -> str:
    token = token.strip()
    if len(token) >= 2 and token[0] == '"' and token[-1] == '"':
        return bytes(token[1:-1], "utf-8").decode("unicode_escape")
    if len(token) >= 2 and token[0] == "'" and token[-1] == "'":
        return token[1:-1]
    return token


def _split_sections(text: str) -> tuple[list[str], list[tuple[tuple[str, ...], str, list[str]]]]:
    top_lines: list[str] = []
    sections: list[tuple[tuple[str, ...], str, list[str]]] = []
    current_path: tuple[str, ...] | None = None
    current_header = ""
    current_lines: list[str] = []

    for line in text.splitlines():
        match = HEADER_RE.match(line)
        if match and not line.lstrip().startswith("[["):
            if current_path is not None:
                sections.append((current_path, current_header, current_lines))
            current_path = _split_toml_path(match.group(1))
            current_header = line
            current_lines = []
            continue
        if current_path is None:
            top_lines.append(line)
        else:
            current_lines.append(line)

    if current_path is not None:
        sections.append((current_path, current_header, current_lines))
    return top_lines, sections


def _trim_trailing_blank_lines(lines: list[str]) -> list[str]:
    out = list(lines)
    while out and not out[-1].strip():
        out.pop()
    return out


def _upsert_keys_in_block(lines: list[str], updates: list[tuple[str, Any, bool]]) -> list[str]:
    """Update keys in a single TOML block (top-level or one table body).

    Each item in `updates` is `(key, value, overwrite_existing)`.
    """
    out = list(lines)
    key_indices: dict[str, list[int]] = {}
    for idx, line in enumerate(out):
        match = KEY_ASSIGN_RE.match(line)
        if not match:
            continue
        key = _unquote_key(match.group(1))
        key_indices.setdefault(key, []).append(idx)

    append_lines: list[str] = []
    remove_indices: set[int] = set()
    for key, value, overwrite_existing in updates:
        rendered = f"{_toml_key_segment(key)} = {_toml_value(value)}"
        indices = key_indices.get(key)
        if indices:
            if overwrite_existing:
                out[indices[0]] = rendered
                remove_indices.update(indices[1:])
        else:
            append_lines.append(rendered)

    if remove_indices:
        out = [line for idx, line in enumerate(out) if idx not in remove_indices]
    if append_lines:
        out = _trim_trailing_blank_lines(out)
        out.extend(append_lines)
    return out


def _render_fresh_config(
    *,
    model: str,
    mcp_url: str,
    proxy_base_url: str,
) -> str:
    lines = [
        "# Generated by Argus runtime (no secrets).",
        f"model = {_toml_value(model)}",
        f"model_reasoning_effort = {_toml_value(DEFAULT_REASONING_EFFORT)}",
    ]
    if proxy_base_url:
        lines.extend(["", f"model_provider = {_toml_value(PROVIDER_ID)}"])
    lines.extend(
        [
            "",
            "[mcp_servers.argus]",
            f"url = {_toml_value(mcp_url)}",
            'bearer_token_env_var = "ARGUS_MCP_TOKEN"',
        ]
    )
    if proxy_base_url:
        catalog_url = f"{proxy_base_url.rstrip('/')}/models"
        lines.extend(
            [
                "",
                f"[model_providers.{PROVIDER_ID}]",
                f"name = {_toml_value(PROVIDER_ID)}",
                f"base_url = {_toml_value(proxy_base_url)}",
                f"model_catalog_url = {_toml_value(catalog_url)}",
                'wire_api = "responses"',
                'env_key = "ARGUS_OPENAI_TOKEN"',
                "requires_openai_auth = false",
                "supports_websockets = false",
            ]
        )
    return "\n".join(lines) + "\n"


def reconcile_config_text(
    existing_text: str | None,
    *,
    model: str,
    mcp_url: str,
    proxy_base_url: str,
    overwrite_model: bool = False,
) -> str:
    if not existing_text or not existing_text.strip():
        return _render_fresh_config(
            model=model,
            mcp_url=mcp_url,
            proxy_base_url=proxy_base_url,
        )

    try:
        tomllib.loads(existing_text)
    except Exception:
        return _render_fresh_config(
            model=model,
            mcp_url=mcp_url,
            proxy_base_url=proxy_base_url,
        )

    top_lines, sections = _split_sections(existing_text)

    top_updates: list[tuple[str, Any, bool]] = [
        ("model", model, overwrite_model),
        ("model_reasoning_effort", DEFAULT_REASONING_EFFORT, False),
    ]
    if proxy_base_url:
        top_updates.append(("model_provider", PROVIDER_ID, True))
    top_lines = _upsert_keys_in_block(top_lines, top_updates)

    mcp_path = ("mcp_servers", "argus")
    mcp_updates: list[tuple[str, Any, bool]] = [
        ("url", mcp_url, True),
        ("bearer_token_env_var", "ARGUS_MCP_TOKEN", True),
    ]

    provider_path = ("model_providers", PROVIDER_ID)
    provider_updates: list[tuple[str, Any, bool]] = []
    if proxy_base_url:
        catalog_url = f"{proxy_base_url.rstrip('/')}/models"
        provider_updates = [
            ("name", PROVIDER_ID, True),
            ("base_url", proxy_base_url, True),
            ("model_catalog_url", catalog_url, True),
            ("wire_api", "responses", True),
            ("env_key", "ARGUS_OPENAI_TOKEN", True),
            ("requires_openai_auth", False, True),
            ("supports_websockets", False, True),
        ]

    updated_sections: list[tuple[tuple[str, ...], str, list[str]]] = []
    seen_mcp = False
    seen_provider = False
    for path, header, body in sections:
        if path == mcp_path:
            if seen_mcp:
                continue
            seen_mcp = True
            body = _upsert_keys_in_block(body, mcp_updates)
        elif path == provider_path and provider_updates:
            if seen_provider:
                continue
            seen_provider = True
            body = _upsert_keys_in_block(body, provider_updates)
        updated_sections.append((path, header, body))

    if not seen_mcp:
        updated_sections.append(
            (
                mcp_path,
                "[mcp_servers.argus]",
                _upsert_keys_in_block([], mcp_updates),
            )
        )
    if provider_updates and not seen_provider:
        updated_sections.append(
            (
                provider_path,
                f"[model_providers.{PROVIDER_ID}]",
                _upsert_keys_in_block([], provider_updates),
            )
        )

    blocks: list[str] = []
    clean_top = _trim_trailing_blank_lines(top_lines)
    if clean_top:
        blocks.append("\n".join(clean_top))
    for _path, header, body in updated_sections:
        clean_body = _trim_trailing_blank_lines(body)
        if clean_body:
            blocks.append("\n".join([header, *clean_body]))
        else:
            blocks.append(header)

    rendered = "\n\n".join(blocks) + "\n"
    tomllib.loads(rendered)
    return rendered


def resolve_model(codex_home: Path, *, env_model: str | None = None, model_file: Path | None = None) -> tuple[str, Path]:
    resolved_model_file = model_file or (codex_home / "argus-agent-model")
    raw = env_model or ""
    if resolved_model_file.is_file():
        try:
            raw = resolved_model_file.read_text(encoding="utf-8")
        except OSError:
            pass
    return normalize_model(raw), resolved_model_file


def seed_codex_config(
    codex_home: Path,
    *,
    env_model: str | None = None,
    model_file: Path | None = None,
    mcp_url: str | None = None,
    proxy_base_url: str | None = None,
    overwrite_model: bool = False,
) -> Path:
    codex_home.mkdir(parents=True, exist_ok=True)
    model, resolved_model_file = resolve_model(
        codex_home,
        env_model=env_model,
        model_file=model_file,
    )
    resolved_model_file.parent.mkdir(parents=True, exist_ok=True)
    if not resolved_model_file.exists() or overwrite_model:
        _atomic_write_text(resolved_model_file, f"{model}\n")

    config_path = codex_home / "config.toml"
    existing_text: str | None = None
    existing_mode: int | None = None
    if config_path.is_file():
        try:
            existing_mode = config_path.stat().st_mode & 0o777
            existing_text = config_path.read_text(encoding="utf-8")
        except OSError:
            existing_text = None

    rendered = reconcile_config_text(
        existing_text,
        model=model,
        mcp_url=(mcp_url or DEFAULT_MCP_URL).strip() or DEFAULT_MCP_URL,
        proxy_base_url=(proxy_base_url or "").strip(),
        overwrite_model=overwrite_model,
    )
    if existing_text != rendered:
        _atomic_write_text(config_path, rendered, mode=existing_mode)
    return config_path


def _atomic_write_text(path: Path, content: str, *, mode: int | None = None) -> None:
    fd, tmp_name = tempfile.mkstemp(prefix=f"{path.name}.", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
        if mode is not None:
            try:
                os.chmod(tmp_path, mode)
            except OSError:
                pass
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    overwrite_model = False
    positional: list[str] = []
    for arg in args:
        if arg == "--overwrite-model":
            overwrite_model = True
        else:
            positional.append(arg)

    workspace_dir = Path(os.getenv("APP_WORKSPACE") or "/workspace")
    codex_home = Path(
        positional[0]
        if positional
        else (os.getenv("CODEX_HOME") or str(workspace_dir / ".codex"))
    )
    model_file_raw = os.getenv("ARGUS_CODEX_MODEL_FILE")
    model_file = Path(model_file_raw) if model_file_raw else None

    seed_codex_config(
        codex_home,
        env_model=os.getenv("ARGUS_CODEX_MODEL"),
        model_file=model_file,
        mcp_url=os.getenv("ARGUS_CODEX_MCP_URL"),
        proxy_base_url=os.getenv("ARGUS_CODEX_OPENAI_PROXY_BASE_URL"),
        overwrite_model=overwrite_model,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
