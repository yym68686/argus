import asyncio
import base64
import codecs
import copy
import errno
import hashlib
import hmac
import ipaddress
import socket
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, contextmanager, nullcontext
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

import requests

try:
    from apps.api import zerozero
except ModuleNotFoundError:  # Standalone gateway container
    import zerozero
from fastapi import (
    Body,
    FastAPI,
    HTTPException,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse, StreamingResponse
from starlette.websockets import WebSocketState

try:
    import psycopg
    from psycopg.rows import dict_row as psycopg_dict_row
except Exception:
    psycopg = None
    psycopg_dict_row = None

try:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
except Exception:
    AESGCM = None


log = logging.getLogger("argus_gateway")
latency_log = logging.getLogger("argus_gateway.latency")
latency_log.setLevel(logging.INFO)
latency_log.propagate = False
if not latency_log.handlers:
    latency_log.addHandler(logging.StreamHandler())


@contextmanager
def _latency_span(stage: str, **fields: Any):
    started = time.monotonic()
    outcome = "ok"
    try:
        yield
    except BaseException:
        outcome = "error"
        raise
    finally:
        duration_ms = round((time.monotonic() - started) * 1000, 2)
        if (
            stage != "rpc"
            or fields.get("method") in {"thread/resume", "thread/start", "turn/start"}
            or duration_ms >= 1000
        ):
            # Only timing and routing identifiers: never prompts, credentials,
            # RPC parameters, or response bodies. Keep these facts visible even
            # when the general application logger inherits WARNING.
            latency_log.info(
                json.dumps(
                    {
                        "ts": datetime.now(timezone.utc).isoformat(),
                        "ev": "gw.latency",
                        "stage": stage,
                        "outcome": outcome,
                        "duration_ms": duration_ms,
                        **fields,
                    },
                    separators=(",", ":"),
                )
            )


DEFAULT_ARGUS_VERSION = "0.0.0"


def _load_argus_version() -> str:
    override = (os.getenv("ARGUS_VERSION") or "").strip()
    if override:
        return override

    candidates = [
        Path(__file__).resolve().parents[2] / "VERSION",
        Path.cwd() / "VERSION",
    ]
    seen: set[Path] = set()
    for candidate in candidates:
        resolved = candidate.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        try:
            value = candidate.read_text(encoding="utf-8").strip()
        except FileNotFoundError:
            continue
        except OSError:
            continue
        if value:
            return value
    return DEFAULT_ARGUS_VERSION


ARGUS_VERSION = _load_argus_version()


RUNTIME_LAYOUT = "root_argus_v1"


RUNTIME_SESSION_ID_RE = re.compile(r"^[a-f0-9]{12}$")


def _event_iso_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _event_log_value(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in value.items():
            key = str(k).strip()
            if not key:
                continue
            out[key] = _event_log_value(v)
        return out
    if isinstance(value, (list, tuple, set)):
        return [_event_log_value(v) for v in value]
    return str(value)


def _event_log(level: str, event: str, **fields: Any) -> None:
    payload: dict[str, Any] = {
        "ts": _event_iso_now(),
        "lvl": str(level or "INFO").upper(),
        "svc": "gateway",
        "ev": str(event or "gateway.event"),
    }
    for key, value in fields.items():
        if value is None:
            continue
        payload[str(key)] = _event_log_value(value)
    line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), default=str)
    level_name = str(level or "info").strip().lower()
    if level_name == "debug":
        log.debug(line)
    elif level_name == "warning":
        log.warning(line)
    elif level_name == "error":
        log.error(line)
    else:
        log.info(line)


class FixedWindowRateLimiter:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: dict[str, dict[str, int]] = {}

    def allow(self, *, key: str, limit: int, window_ms: int) -> tuple[bool, int, int]:
        if limit <= 0 or window_ms <= 0:
            return True, 0, 0
        now_ms = _now_ms()
        window_start = now_ms - (now_ms % window_ms)
        reset_at_ms = window_start + window_ms
        with self._lock:
            bucket = self._buckets.get(key)
            if bucket is None or int(bucket.get("windowStartMs") or 0) != window_start:
                bucket = {"windowStartMs": window_start, "count": 0}
                self._buckets[key] = bucket
            count = int(bucket.get("count") or 0)
            if count >= limit:
                retry_after_ms = max(0, reset_at_ms - now_ms)
                return False, retry_after_ms, count
            bucket["count"] = count + 1
            return True, max(0, reset_at_ms - now_ms), bucket["count"]


_RATE_LIMITER = FixedWindowRateLimiter()


class UpstreamSessionClosedError(RuntimeError):
    pass


class RuntimeStorageFullError(RuntimeError):
    category = "runtime_storage_full"

    def __init__(self) -> None:
        super().__init__("运行环境存储空间已满，请扩容或清理后重试。")


@dataclass(frozen=True)
class FugueProvisionConfig:
    base_url: str
    token: str
    project_id: str
    runtime_id: str
    gateway_internal_host: str
    tenant_id: Optional[str] = None
    image: Optional[str] = None
    runtime_image_mode: Optional[str] = None
    runtime_app_id: Optional[str] = None
    runtime_app_name: Optional[str] = None
    runtime_compose_service: Optional[str] = None
    gateway_compose_service: Optional[str] = None
    runtime_network_policy: str = "auto"
    runtime_allow_public_egress: bool = True
    workspace_mount_path: str = "/workspace"
    home_container_path: str = "/root/.argus"
    connect_timeout_s: float = 30.0
    jsonl_line_limit_bytes: int = 8 * 1024 * 1024
    workspace_storage_size: str = "1Gi"
    service_port: int = 7777
    app_name_prefix: str = "argus-session"


@dataclass(frozen=True)
class FugueRuntimeImageResolution:
    image_ref: str
    source: str
    registry_check_ref: Optional[str] = None
    runtime_app_id: Optional[str] = None
    runtime_app_name: Optional[str] = None
    runtime_operation_id: Optional[str] = None
    runtime_last_message: Optional[str] = None
    runtime_phase: Optional[str] = None


class FugueRuntimeImageMissingError(RuntimeError):
    category = "runtime_image_digest_missing"

    def __init__(
        self,
        message: str,
        *,
        image_ref: Optional[str] = None,
        runtime_app_id: Optional[str] = None,
        operation_id: Optional[str] = None,
        last_message: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.image_ref = image_ref
        self.runtime_app_id = runtime_app_id
        self.operation_id = operation_id
        self.last_message = last_message


def _has_runtime_work(live: "LiveRuntimeSession") -> bool:
    return bool(
        live.pending_internal_requests
        or live.pending_client_requests
        or live.pending_server_requests
        or live.active_threads
        or live.pending_client_turn_starts
    )


@dataclass
class LiveRuntimeSession:
    session_id: str
    provider: str
    runtime_id: str
    runtime_name: str
    workspace_runtime_path: str
    jsonl_line_limit_bytes: int
    upstream_host: str
    upstream_port: int
    reader: asyncio.StreamReader
    writer: asyncio.StreamWriter
    pump_task: Optional[asyncio.Task[None]]

    attach_lock: asyncio.Lock
    attached_wss: set[WebSocket]
    request_handler_ws: Optional[WebSocket]

    initialized_result: Optional[dict[str, Any]]
    handshake_done: bool
    pending_initialize_ids: set[str]
    initialize_waiters: list[tuple[WebSocket, Any]]

    pending_client_requests: dict[str, tuple[WebSocket, Any]]
    pending_internal_requests: dict[str, asyncio.Future[dict[str, Any]]]
    next_upstream_id: int

    pending_server_requests: dict[str, str]
    outbox: deque[str]
    pending_client_turn_starts: dict[str, str]

    turn_owners_by_thread: dict[str, WebSocket]
    non_json_lines_dropped: int = 0
    metadata: dict[str, Any] = field(default_factory=dict)

    closed: bool = False
    initialize_future: Optional[asyncio.Future[dict[str, Any]]] = None
    initialize_send_task: Optional[asyncio.Task[None]] = None
    handshake_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    startup_error: Optional[RuntimeError] = None

    active_threads: set[str] = field(default_factory=set)
    approval_owners: dict[str, WebSocket] = field(default_factory=dict)
    catalog_scope: Optional[str] = None

    def accept_server_reply(self, ws: WebSocket, rid: str) -> bool:
        if rid not in self.pending_server_requests or self.approval_owners.get(rid) is not ws:
            return False
        self.pending_server_requests.pop(rid, None)
        self.approval_owners.pop(rid, None)
        return True

    async def begin_initialize(self, params: Any) -> asyncio.Future[dict[str, Any]]:
        # Internal RPCs and downstream clients share one upstream connection. Its
        # handshake belongs to the connection, not to an individual caller.
        async with self.attach_lock:
            if self.initialized_result is not None:
                done = asyncio.get_running_loop().create_future()
                done.set_result({"result": self.initialized_result})
                return done
            if self.initialize_future is not None:
                return self.initialize_future
            rid = self.next_upstream_id
            self.next_upstream_id += 1
            fut = asyncio.get_running_loop().create_future()
            # WebSocket-only initialization also uses this future; consume a
            # close exception even when no internal caller is waiting.
            fut.add_done_callback(lambda f: None if f.cancelled() else f.exception())
            self.initialize_future = fut
            self.pending_initialize_ids.add(str(rid))
            self.pending_internal_requests[str(rid)] = fut
            self.initialize_send_task = asyncio.create_task(self._send_initialize(rid, params, fut))
            self.initialize_send_task.add_done_callback(lambda t: None if t.cancelled() else t.exception())
        # Cancellation of a client must not interrupt a write already sent to
        # the server and permit another caller to send a duplicate initialize.
        await asyncio.shield(self.initialize_send_task)
        return fut

    async def _send_initialize(self, rid: int, params: Any, fut: asyncio.Future[dict[str, Any]]) -> None:
        log.info("Runtime initialize started session=%s upstream_request_id=%s", self.session_id, rid)
        try:
            # Clients sharing this connection can use experimental methods
            # (such as thread/resume with excludeTurns) after the first handshake.
            # Copy valid parameters so the caller's capabilities are unchanged;
            # leave malformed inputs for the runtime to validate as before.
            if isinstance(params, dict):
                capabilities = params.get("capabilities")
                if capabilities is None or isinstance(capabilities, dict):
                    params = {**params, "capabilities": {**(capabilities or {}), "experimentalApi": True}}
            await self.write_upstream(_jsonrpc_upstream_text({"method": "initialize", "id": rid, "params": params}))
        except BaseException as exc:
            async with self.attach_lock:
                self.pending_internal_requests.pop(str(rid), None)
                self.pending_initialize_ids.discard(str(rid))
                self.initialize_future = None
            if not fut.done():
                fut.set_exception(exc)
            raise

    async def complete_initialize_handshake(self) -> None:
        async with self.handshake_lock:
            if self.handshake_done or self.initialized_result is None:
                return
            await self.write_upstream(_jsonrpc_upstream_text({"method": "initialized"}))
            self.handshake_done = True

    @property
    def container_id(self) -> str:
        return self.runtime_id

    @property
    def container_name(self) -> str:
        return self.runtime_name

    async def attach(self, ws: WebSocket) -> None:
        async with self.attach_lock:
            if self.closed:
                raise self.startup_error or UpstreamSessionClosedError("Upstream session closed")
            self.attached_wss.add(ws)
            if self.request_handler_ws is None or self.request_handler_ws.client_state != WebSocketState.CONNECTED:
                self.request_handler_ws = ws

    async def detach(self, ws: WebSocket) -> None:
        async with self.attach_lock:
            self.attached_wss.discard(ws)
            reassign = False
            for rid, owner in list(self.approval_owners.items()):
                if owner is ws:
                    del self.approval_owners[rid]
                    reassign = True
            if self.request_handler_ws is ws:
                self.request_handler_ws = None
                for candidate in list(self.attached_wss):
                    if candidate.client_state == WebSocketState.CONNECTED:
                        self.request_handler_ws = candidate
                        break

            for tid, owner in list(self.turn_owners_by_thread.items()):
                if owner is ws:
                    self.turn_owners_by_thread.pop(tid, None)

            for rid, (pending_ws, _) in list(self.pending_client_requests.items()):
                if pending_ws is ws:
                    self.pending_client_requests.pop(rid, None)

            if self.initialize_waiters:
                self.initialize_waiters = [(w, did) for (w, did) in self.initialize_waiters if w is not ws]

            next_handler = self.request_handler_ws
        if reassign and next_handler is not None:
            await self.flush_pending(next_handler)

    async def reserve_upstream_id(self, ws: WebSocket, downstream_id: Any) -> int:
        async with self.attach_lock:
            rid = self.next_upstream_id
            self.next_upstream_id += 1
            self.pending_client_requests[str(rid)] = (ws, downstream_id)
            return rid

    async def reserve_internal_id(self) -> tuple[int, asyncio.Future[dict[str, Any]]]:
        async with self.attach_lock:
            rid = self.next_upstream_id
            self.next_upstream_id += 1
            fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
            self.pending_internal_requests[str(rid)] = fut
            return rid, fut

    async def resolve_internal_response(self, msg: dict[str, Any]) -> bool:
        rid = str(msg.get("id"))
        async with self.attach_lock:
            fut = self.pending_internal_requests.pop(rid, None)
        if fut is None:
            return False
        if not fut.done():
            fut.set_result(msg)
        return True

    async def _send_ws(self, ws: WebSocket, text: str) -> bool:
        if ws.client_state != WebSocketState.CONNECTED:
            return False
        try:
            await ws.send_text(text)
            return True
        except Exception:
            return False

    async def broadcast(self, text: str, *, buffer_when_detached: bool = True) -> None:
        async with self.attach_lock:
            targets = [w for w in self.attached_wss if w.client_state == WebSocketState.CONNECTED]

        if not targets:
            if not buffer_when_detached:
                return
            self.outbox.append(text)
            while len(self.outbox) > 2000:
                self.outbox.popleft()
            return

        dead: list[WebSocket] = []
        for w in targets:
            try:
                await w.send_text(text)
            except Exception:
                dead.append(w)

        for w in dead:
            await self.detach(w)

    async def deliver_response(self, msg: dict[str, Any]) -> bool:
        rid = str(msg.get("id"))
        async with self.attach_lock:
            pending = self.pending_client_requests.pop(rid, None)
        if pending is None:
            return False
        ws, downstream_id = pending
        if ws.client_state != WebSocketState.CONNECTED:
            return True
        try:
            rewritten = dict(msg)
            rewritten["id"] = downstream_id
            await ws.send_text(json.dumps(rewritten))
            return True
        except Exception:
            await self.detach(ws)
            return True

    async def resolve_initialize_waiters(self, response: dict[str, Any]) -> None:
        async with self.attach_lock:
            waiters = list(self.initialize_waiters)
            self.initialize_waiters.clear()
        if not waiters:
            return
        for ws, downstream_id in waiters:
            if ws.client_state != WebSocketState.CONNECTED:
                continue
            try:
                rewritten = dict(response)
                rewritten["id"] = downstream_id
                await ws.send_text(json.dumps(rewritten))
            except Exception:
                await self.detach(ws)

    async def set_turn_owner(self, *, thread_id: Optional[str], ws: WebSocket) -> None:
        if not thread_id:
            return
        async with self.attach_lock:
            self.turn_owners_by_thread[thread_id] = ws
            self.request_handler_ws = ws

    async def clear_turn_owner(self, thread_id: Optional[str]) -> None:
        if not thread_id:
            return
        async with self.attach_lock:
            self.turn_owners_by_thread.pop(thread_id, None)

    async def deliver_server_request(self, text: str, *, thread_id: Optional[str]) -> None:
        ws: Optional[WebSocket] = None
        async with self.attach_lock:
            if thread_id and thread_id in self.turn_owners_by_thread:
                candidate = self.turn_owners_by_thread.get(thread_id)
                if candidate and candidate.client_state == WebSocketState.CONNECTED:
                    ws = candidate
                    self.request_handler_ws = candidate
            if (
                ws is None
                and self.request_handler_ws is not None
                and self.request_handler_ws.client_state == WebSocketState.CONNECTED
            ):
                ws = self.request_handler_ws
            if ws is None:
                for candidate in list(self.attached_wss):
                    if candidate.client_state == WebSocketState.CONNECTED:
                        ws = candidate
                        self.request_handler_ws = candidate
                        break
        if ws is None:
            return
        self.approval_owners[str(json.loads(text)["id"])] = ws
        ok = await self._send_ws(ws, text)
        if not ok:
            await self.detach(ws)

    async def flush_pending(self, ws: WebSocket) -> None:
        if ws.client_state != WebSocketState.CONNECTED:
            return
        async with self.attach_lock:
            is_handler = self.request_handler_ws is ws
            pending_requests = []
            if is_handler:
                for rid, raw in self.pending_server_requests.items():
                    if rid not in self.approval_owners:
                        self.approval_owners[rid] = ws
                        pending_requests.append(raw)
        for raw in pending_requests:
            if not await self._send_ws(ws, raw):
                await self.detach(ws)
                return
        while self.outbox:
            raw = self.outbox.popleft()
            if not await self._send_ws(ws, raw):
                self.outbox.appendleft(raw)
                await self.detach(ws)
                break

    async def close_attached_websockets(self, *, code: int, reason: str) -> None:
        async with self.attach_lock:
            targets = list(self.attached_wss)
        if targets:
            log.info("Closing %s downstream websocket(s) for session %s: %s", len(targets), self.session_id, reason)
        for ws in targets:
            if ws.client_state == WebSocketState.CONNECTED:
                try:
                    await ws.close(code=code, reason=reason)
                except Exception:
                    pass
            await self.detach(ws)

    async def write_upstream(self, text: str) -> None:
        try:
            writer_closing = self.writer.is_closing()
        except Exception:
            writer_closing = False
        if self.closed or writer_closing:
            if self.startup_error is not None:
                raise self.startup_error
            raise UpstreamSessionClosedError(f"Upstream session {self.session_id} is closed")
        if not text.endswith("\n"):
            text += "\n"
        try:
            self.writer.write(text.encode("utf-8"))
            await self.writer.drain()
        except Exception as e:
            self.closed = True
            try:
                self.writer.close()
            except Exception:
                pass
            raise UpstreamSessionClosedError(f"Upstream session {self.session_id} is closed") from e


def _with_jsonrpc_version_for_upstream(msg: dict[str, Any]) -> dict[str, Any]:
    if "jsonrpc" in msg:
        return msg
    if "method" not in msg and "id" not in msg:
        return msg
    out = dict(msg)
    out["jsonrpc"] = "2.0"
    return out


def _jsonrpc_upstream_text(msg: dict[str, Any]) -> str:
    return json.dumps(_with_jsonrpc_version_for_upstream(msg))


def _now_ms() -> int:
    return int(time.time() * 1000)


def _ms_to_dt_utc(ms: int) -> datetime:
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc)


DEFAULT_JSONL_LINE_LIMIT_BYTES = 128 * 1024 * 1024


AGENT_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")


CHANNEL_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")


CONSOLE_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


CONSOLE_USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


CONSOLE_SESSION_ID_RE = re.compile(r"^[a-f0-9]{24}$")


DEVELOPER_API_KEY_ID_RE = re.compile(r"^[a-f0-9]{16}$")


ARGUS_AGENT_MODEL_DEFAULT = "gpt-5.5"


ARGUS_AGENT_MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$")


CHANNEL_ID_GATEWAY = "gateway"


CHANNEL_ID_ZERO_ZERO_PRO = "0-0.pro"


CHANNEL_IDS_BUILTIN = frozenset((CHANNEL_ID_GATEWAY, CHANNEL_ID_ZERO_ZERO_PRO))


CHANNEL_ZERO_ZERO_PRO_BASE_URL = zerozero.ENDPOINTS[0]


CHANNEL_ZERO_ZERO_PRO_PROMO_URL = "https://0-0.pro"


ZERO_ZERO_CODEX_CATALOG_BASE_URLS = frozenset((*zerozero.ENDPOINTS, zerozero.ISSUER + "/v1"))


GATEWAY_OPENAI_DEFAULT_RESPONSES_UPSTREAM_URL = "https://api.openai.com/v1/responses"


BUILTIN_ACCESS_MODE_INHERIT = "inherit"


BUILTIN_ACCESS_MODE_ALLOW = "allow"


BUILTIN_ACCESS_MODE_DENY = "deny"
BUILTIN_ACCESS_MODES = {"inherit", "allow", "deny"}
TELEGRAM_BOT_TOKEN_MAX_LEN = 512


GATEWAY_OPENAI_DEFAULT_SOURCE_ADMIN = "admin"


GATEWAY_OPENAI_DEFAULT_SOURCE_ENV = "env"


GATEWAY_OPENAI_DEFAULT_SOURCE_STORED = "stored"


GATEWAY_OPENAI_DEFAULT_SOURCE_DEFAULT = "default"


GATEWAY_OPENAI_DEFAULT_SOURCES = frozenset(
    (
        GATEWAY_OPENAI_DEFAULT_SOURCE_ADMIN,
        GATEWAY_OPENAI_DEFAULT_SOURCE_ENV,
        GATEWAY_OPENAI_DEFAULT_SOURCE_STORED,
        GATEWAY_OPENAI_DEFAULT_SOURCE_DEFAULT,
    )
)


CONSOLE_SESSION_TOKEN_PREFIX = "argus-console-v1"


DEVELOPER_API_KEY_TOKEN_PREFIX = "argus-dev-v1"


CONSOLE_PASSWORD_HASH_KIND = "pbkdf2_sha256"


CONSOLE_PASSWORD_PBKDF2_ITERATIONS = 600_000


CONSOLE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000


STATE_SECRET_SEAL_PREFIX = "argus-seal-v1"
OAUTH_SEAL_PREFIX = "argus-oauth-v1"


AUTH_RATE_LIMIT_WINDOW_MS = 60_000


USER_RATE_LIMIT_WINDOW_MS = 60_000


def _normalize_bool_flag(raw: Any, *, default: bool = False) -> bool:
    if raw is None:
        return default
    if isinstance(raw, bool):
        return raw
    value = str(raw).strip().lower()
    if not value:
        return default
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off"}:
        return False
    return default


def _env_bool(name: str, default: bool) -> bool:
    return _normalize_bool_flag(os.getenv(name), default=default)


def _env_bool_value(name: str) -> Optional[bool]:
    raw = os.getenv(name)
    if raw is None or not str(raw).strip():
        return None
    return _normalize_bool_flag(raw, default=True)


def _gateway_openai_default_enabled_env_value() -> Optional[bool]:
    return _env_bool_value("ARGUS_GATEWAY_OPENAI_DEFAULT_ENABLED")


def _gateway_openai_default_enabled_env() -> bool:
    value = _gateway_openai_default_enabled_env_value()
    return True if value is None else bool(value)


def _gateway_openai_default_source_env() -> str:
    return (
        GATEWAY_OPENAI_DEFAULT_SOURCE_ENV
        if _gateway_openai_default_enabled_env_value() is not None
        else GATEWAY_OPENAI_DEFAULT_SOURCE_DEFAULT
    )


def _normalize_gateway_openai_default_source(raw: Any) -> str:
    value = str(raw or "").strip().lower()
    return value if value in GATEWAY_OPENAI_DEFAULT_SOURCES else ""


def _resolve_gateway_openai_default_enabled(
    raw_enabled: Any,
    raw_source: Any = None,
) -> tuple[bool, str]:
    source = _normalize_gateway_openai_default_source(raw_source)
    env_value = _gateway_openai_default_enabled_env_value()
    if source == GATEWAY_OPENAI_DEFAULT_SOURCE_ADMIN and raw_enabled is not None:
        return (
            _normalize_bool_flag(raw_enabled, default=_gateway_openai_default_enabled_env()),
            GATEWAY_OPENAI_DEFAULT_SOURCE_ADMIN,
        )
    if env_value is not None and source in {"", GATEWAY_OPENAI_DEFAULT_SOURCE_ENV}:
        return bool(env_value), GATEWAY_OPENAI_DEFAULT_SOURCE_ENV
    if raw_enabled is not None:
        return (
            _normalize_bool_flag(raw_enabled, default=_gateway_openai_default_enabled_env()),
            source or GATEWAY_OPENAI_DEFAULT_SOURCE_STORED,
        )
    if env_value is not None:
        return bool(env_value), GATEWAY_OPENAI_DEFAULT_SOURCE_ENV
    return True, GATEWAY_OPENAI_DEFAULT_SOURCE_DEFAULT


def _normalize_builtin_access_mode(raw: Any, *, allow_inherit: bool = False) -> Optional[str]:
    value = str(raw or "").strip().lower()
    if not value:
        return BUILTIN_ACCESS_MODE_INHERIT if allow_inherit else None
    if value in {"allow", "allowed", "enable", "enabled", "on", "true", "1"}:
        return BUILTIN_ACCESS_MODE_ALLOW
    if value in {"deny", "denied", "disable", "disabled", "off", "false", "0", "block", "blocked"}:
        return BUILTIN_ACCESS_MODE_DENY
    if allow_inherit and value in {"inherit", "default", "reset", "auto"}:
        return BUILTIN_ACCESS_MODE_INHERIT
    return None


def _env_optional_int(name: str, *, default: Optional[int] = None, minimum: Optional[int] = None) -> Optional[int]:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except Exception:
        return default
    if minimum is not None and value < minimum:
        return minimum
    return value


def _env_optional_int_any(
    names: list[str],
    *,
    default: Optional[int] = None,
    minimum: Optional[int] = None,
) -> Optional[int]:
    for name in names:
        raw = os.getenv(name)
        if raw is not None and str(raw).strip():
            return _env_optional_int(name, default=default, minimum=minimum)
    return default


def _allow_registration() -> bool:
    return _env_bool("ARGUS_ALLOW_REGISTRATION", True)


def _registration_invite_code() -> Optional[str]:
    value = str(os.getenv("ARGUS_REGISTRATION_INVITE_CODE") or "").strip()
    return value or None


def _registration_requires_invite() -> bool:
    return bool(_registration_invite_code())


def _auth_rate_limit_per_minute() -> int:
    return max(0, int(_env_optional_int("ARGUS_AUTH_RATE_LIMIT_PER_MINUTE", default=20, minimum=0) or 0))


def _user_api_rate_limit_per_minute() -> int:
    return max(0, int(_env_optional_int("ARGUS_USER_API_RATE_LIMIT_PER_MINUTE", default=300, minimum=0) or 0))


def _developer_max_managed_sessions() -> Optional[int]:
    return _env_optional_int_any(
        ["ARGUS_USER_MAX_MANAGED_SESSIONS", "ARGUS_DEVELOPER_MAX_MANAGED_SESSIONS"],
        default=20,
        minimum=1,
    )


def _developer_monthly_token_quota() -> Optional[int]:
    value = _env_optional_int_any(
        ["ARGUS_USER_MONTHLY_TOKEN_QUOTA", "ARGUS_DEVELOPER_MONTHLY_TOKEN_QUOTA"],
        default=0,
        minimum=0,
    )
    if value is None or value <= 0:
        return None
    return value


def _state_encryption_key_material() -> Optional[bytes]:
    raw = str(os.getenv("ARGUS_STATE_ENCRYPTION_KEY") or "").strip()
    if not raw:
        return None
    return hashlib.sha256(raw.encode("utf-8")).digest()


def _state_encryption_enabled() -> bool:
    return _state_encryption_key_material() is not None


def _state_require_encryption_backend() -> None:
    if _state_encryption_enabled() and AESGCM is None:
        raise RuntimeError("ARGUS_STATE_ENCRYPTION_KEY requires the 'cryptography' package")


def _oauth_storage_key():
    # Existing deployments can lack a dedicated state key. Use a separate
    # envelope so enabling one later doesn't make the original unreadable.
    master = _admin_token()
    return hmac.digest(master.encode(), b"argus/zerozero/storage/v1", "sha256") if master else None


def _secret_storage_is_sealed(raw: Any) -> bool:
    value = str(raw or "").strip()
    return bool(value and value.startswith((f"{STATE_SECRET_SEAL_PREFIX}.", f"{OAUTH_SEAL_PREFIX}.")))


def _secret_storage_prepare(raw: Any, *, oauth=False) -> Optional[str]:
    value = _normalize_channel_api_key(raw)
    if not value:
        return None
    if _secret_storage_is_sealed(value):
        return value
    prefix = STATE_SECRET_SEAL_PREFIX
    key = _state_encryption_key_material()
    if key is None and oauth:
        prefix = OAUTH_SEAL_PREFIX
        key = _oauth_storage_key()
        if key is None:
            raise RuntimeError("Missing OAuth storage key")
    if key is None:
        return value
    if AESGCM is None:
        raise RuntimeError("ARGUS_STATE_ENCRYPTION_KEY requires the 'cryptography' package")
    nonce = secrets.token_bytes(12)
    aes = AESGCM(key)
    ciphertext = aes.encrypt(nonce, value.encode("utf-8"), None)
    payload = _b64url_no_pad(nonce + ciphertext)
    return f"{prefix}.{payload}"


def _secret_storage_resolve(raw: Any) -> tuple[Optional[str], Optional[str]]:
    value = _normalize_channel_api_key(raw)
    if not value:
        return None, None
    if not _secret_storage_is_sealed(value):
        return value, None
    key = _oauth_storage_key() if value.startswith(OAUTH_SEAL_PREFIX + ".") else _state_encryption_key_material()
    if key is None:
        return None, "Encryption key required to decrypt stored secrets"
    if AESGCM is None:
        return None, "The 'cryptography' package is required to decrypt stored secrets"
    try:
        payload = value.split(".", 1)[1]
        data = base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))
        if len(data) <= 12:
            return None, "Stored secret payload is invalid"
        nonce = data[:12]
        ciphertext = data[12:]
        aes = AESGCM(key)
        plaintext = aes.decrypt(nonce, ciphertext, None).decode("utf-8")
        normalized = _normalize_channel_api_key(plaintext)
        if not normalized:
            return None, "Stored secret payload is empty"
        return normalized, None
    except Exception:
        return None, "Stored secret could not be decrypted"


def _month_start_ms(now_ms: Optional[int] = None) -> int:
    now = _ms_to_dt_utc(now_ms if isinstance(now_ms, int) and now_ms > 0 else _now_ms())
    month_start = datetime(year=now.year, month=now.month, day=1, tzinfo=timezone.utc)
    return int(month_start.timestamp() * 1000)


def _normalize_runtime_session_id(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    sid = raw.strip().lower()
    if not sid:
        return ""
    if not RUNTIME_SESSION_ID_RE.match(sid):
        return ""
    return sid


def _normalize_console_email(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    email = raw.strip().lower()
    if not email or len(email) > 320:
        return ""
    if not CONSOLE_EMAIL_RE.match(email):
        return ""
    return email


def _normalize_console_username(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    username = raw.strip()
    if not username or len(username) > 128:
        return ""
    if not CONSOLE_USERNAME_RE.match(username):
        return ""
    return username


def _normalize_console_password(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    password = raw
    if len(password) < 8 or len(password) > 1024:
        return ""
    return password


def _hash_console_password(password: str) -> str:
    normalized = _normalize_console_password(password)
    if not normalized:
        raise ValueError("Password must be at least 8 characters")
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        normalized.encode("utf-8"),
        salt,
        CONSOLE_PASSWORD_PBKDF2_ITERATIONS,
    )
    return "$".join(
        (
            CONSOLE_PASSWORD_HASH_KIND,
            str(CONSOLE_PASSWORD_PBKDF2_ITERATIONS),
            _b64url_no_pad(salt),
            _b64url_no_pad(digest),
        )
    )


def _verify_console_password(stored_hash: Any, provided_password: Any) -> bool:
    stored = str(stored_hash or "").strip()
    password = _normalize_console_password(provided_password)
    if not stored or not password:
        return False
    parts = stored.split("$", 3)
    if len(parts) != 4:
        return False
    kind, iterations_raw, salt_raw, digest_raw = parts
    if kind != CONSOLE_PASSWORD_HASH_KIND:
        return False
    try:
        iterations = int(iterations_raw)
    except Exception:
        return False
    if iterations <= 0:
        return False
    try:
        salt = base64.urlsafe_b64decode(salt_raw + "=" * (-len(salt_raw) % 4))
        expected = base64.urlsafe_b64decode(digest_raw + "=" * (-len(digest_raw) % 4))
    except Exception:
        return False
    actual = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt,
        iterations,
    )
    return hmac.compare_digest(expected, actual)


def _hash_console_session_token(token: Any) -> str:
    return hashlib.sha256(str(token or "").encode("utf-8")).hexdigest()


def _parse_console_session_token(token: Any) -> Optional[str]:
    raw = str(token or "").strip()
    if not raw:
        return None
    parts = raw.split(".", 2)
    if len(parts) != 3:
        return None
    prefix, session_id, _secret = parts
    if prefix != CONSOLE_SESSION_TOKEN_PREFIX:
        return None
    if not CONSOLE_SESSION_ID_RE.match(session_id):
        return None
    return session_id


def _issue_console_session_token() -> tuple[str, str, int]:
    session_id = uuid.uuid4().hex[:24]
    secret = _b64url_no_pad(secrets.token_bytes(24))
    token = f"{CONSOLE_SESSION_TOKEN_PREFIX}.{session_id}.{secret}"
    expires_at_ms = _now_ms() + CONSOLE_SESSION_TTL_MS
    return session_id, token, expires_at_ms


def _hash_developer_api_key_token(token: Any) -> str:
    return hashlib.sha256(str(token or "").encode("utf-8")).hexdigest()


def _parse_developer_api_key_token(token: Any) -> Optional[str]:
    raw = str(token or "").strip()
    if not raw:
        return None
    parts = raw.split(".", 2)
    if len(parts) != 3:
        return None
    prefix, key_id, _secret = parts
    if prefix != DEVELOPER_API_KEY_TOKEN_PREFIX:
        return None
    if not DEVELOPER_API_KEY_ID_RE.match(key_id):
        return None
    return key_id


def _normalize_agent_id(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    agent_id = raw.strip().lower()
    if not agent_id:
        return ""
    if not AGENT_ID_RE.match(agent_id):
        return ""
    return agent_id


def _normalize_channel_id(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    channel_id = raw.strip().lower()
    if not channel_id:
        return ""
    if not CHANNEL_ID_RE.match(channel_id):
        return ""
    return channel_id


def _normalize_channel_name(raw: Any) -> str:
    return _normalize_channel_id(raw)


def _normalize_developer_api_key_name(raw: Any) -> str:
    if raw is None:
        return "default"
    value = " ".join(str(raw).strip().split())
    if not value:
        return "default"
    if len(value) > 64:
        value = value[:64].rstrip()
    return value or "default"


def _normalize_channel_api_key(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    value = str(raw).strip()
    return value or None


def _normalize_openai_base_url(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    value = raw.strip()
    if not value:
        return ""
    try:
        parsed = urllib.parse.urlparse(value)
    except Exception:
        return ""
    if parsed.scheme not in {"http", "https"}:
        return ""
    if not parsed.netloc:
        return ""
    if parsed.query or parsed.fragment:
        return ""
    path = parsed.path.rstrip("/")
    for suffix in ("/responses", "/models"):
        if path.lower().endswith(suffix):
            path = path[: -len(suffix)].rstrip("/")
            break
    normalized = urllib.parse.urlunparse((parsed.scheme, parsed.netloc, path, "", "", ""))
    return normalized.rstrip("/")


def _custom_channel_endpoint(url: str):
    # Requests normalizes IDNA, escapes and authority delimiters. Validate
    # the same authority that will be used by the transport.
    parsed = urllib.parse.urlsplit(requests.Request("POST", url).prepare().url)
    if parsed.scheme != "https" or parsed.username is not None or not parsed.hostname or parsed.port == 0:
        raise ValueError("Custom channels require a public HTTPS base URL without credentials")
    return parsed


def _validated_custom_base_url(raw: str) -> str:
    url = _normalize_openai_base_url(raw)
    try:
        if not url:
            raise ValueError
        parsed = _custom_channel_endpoint(url)
        # DNS names are resolved and pinned by _post_custom_channel at request time.
        host = parsed.hostname.rstrip(".").lower()
        if host == "localhost" or host.endswith(".localhost"):
            raise ValueError
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            pass
        else:
            if not address.is_global or address.is_multicast:
                raise ValueError
    except (ValueError, requests.RequestException):
        raise ValueError("Enter a public HTTPS base URL without credentials or query parameters.") from None
    return url


def _validated_custom_key(raw: str) -> str:
    value = _normalize_channel_api_key(raw)
    if not value or "***" in value or _secret_storage_is_sealed(value) or not value.isascii() or not value.isprintable():
        raise ValueError("Invalid API key")
    return value


def _post_custom_channel(url: str, **kwargs):
    # The gateway also has private access to Fugue and all runtimes. Connect
    # directly to a validated address, retaining the original TLS/HTTP identity.
    try:
        parsed = _custom_channel_endpoint(url)
        ips = [
            ipaddress.ip_address(row[4][0])
            for row in socket.getaddrinfo(parsed.hostname, parsed.port or 443, type=socket.SOCK_STREAM)
        ]
        if not ips or any(not ip.is_global or ip.is_multicast for ip in ips):
            raise ValueError("Non-public address")
        ip = next((i for i in ips if i.version == 4), ips[0])
    except (OSError, ValueError) as e:
        raise requests.RequestException("Custom channel requires a public HTTPS address") from e
    host = f"[{ip}]" if ip.version == 6 else str(ip)
    pinned = parsed._replace(netloc=f"{host}:{parsed.port or 443}").geturl()
    kwargs["headers"]["Host"] = parsed.netloc
    with requests.Session() as session:
        session.trust_env = False
        adapter = session.get_adapter(pinned)
        adapter.poolmanager.connection_pool_kw.update(server_hostname=parsed.hostname, assert_hostname=parsed.hostname)
        return session.post(pinned, allow_redirects=False, **kwargs)


def _responses_url_from_base_url(base_url: Any) -> str:
    normalized = _normalize_openai_base_url(base_url)
    if not normalized:
        return ""
    return f"{normalized}/responses"


def _models_url_from_base_url(base_url: Any) -> str:
    normalized = _normalize_openai_base_url(base_url)
    if not normalized:
        return ""
    return f"{normalized}/models"


def _base_url_from_responses_url(raw: Any) -> str:
    value = str(raw or "").strip()
    if not value:
        return ""
    value = value.rstrip("/")
    if value.lower().endswith("/responses"):
        value = value[: -len("/responses")]
    return value.rstrip("/")


def _gateway_openai_env_api_key() -> Optional[str]:
    return _normalize_channel_api_key(os.getenv("OPENAI_API_KEY") or os.getenv("ARGUS_OPENAI_API_KEY"))


def _gateway_openai_env_responses_upstream_url() -> str:
    return (os.getenv("ARGUS_OPENAI_RESPONSES_UPSTREAM_URL") or GATEWAY_OPENAI_DEFAULT_RESPONSES_UPSTREAM_URL).strip()


def _gateway_openai_env_base_url() -> str:
    raw = _gateway_openai_env_responses_upstream_url()
    normalized = _normalize_openai_base_url(raw)
    if normalized:
        return normalized
    return _base_url_from_responses_url(raw)


def _gateway_openai_env_base_url_source() -> str:
    return "env" if str(os.getenv("ARGUS_OPENAI_RESPONSES_UPSTREAM_URL") or "").strip() else "default"


def _mask_secret(raw: Any) -> Optional[str]:
    value = _normalize_channel_api_key(raw)
    if not value:
        return None
    if len(value) <= 8:
        return "*" * len(value)
    return f"{value[:4]}***{value[-4:]}"


def _normalize_agent_model(raw: Any) -> str:
    if raw is None:
        return ""
    model = str(raw).strip()
    if not model or len(model) > 128:
        return ""
    if not ARGUS_AGENT_MODEL_RE.match(model):
        return ""
    return model


def _effective_agent_model(agent: Optional["PersistedAgentRuntime"]) -> str:
    if isinstance(agent, PersistedAgentRuntime):
        model = _normalize_agent_model(getattr(agent, "model", None))
        if model:
            return model
    return ARGUS_AGENT_MODEL_DEFAULT


AGENT_PROVISIONING_STATE_PENDING = "pending"


AGENT_PROVISIONING_STATE_READY = "ready"


AGENT_PROVISIONING_STATE_FAILED = "failed"


AGENT_PROVISIONING_STATES = {
    AGENT_PROVISIONING_STATE_PENDING,
    AGENT_PROVISIONING_STATE_READY,
    AGENT_PROVISIONING_STATE_FAILED,
}


def _normalize_agent_provisioning_state(raw: Any, *, default: str = AGENT_PROVISIONING_STATE_READY) -> str:
    state = str(raw or "").strip().lower()
    if state in AGENT_PROVISIONING_STATES:
        return state
    return default


@dataclass
class PersistedAgentRuntime:
    agent_id: str
    session_id: str
    workspace_host_path: str
    created_at_ms: int
    owner_user_id: Optional[int] = None
    short_name: Optional[str] = None
    allowed_user_ids: list[int] = field(default_factory=list)
    model: str = ARGUS_AGENT_MODEL_DEFAULT
    provisioning_state: str = AGENT_PROVISIONING_STATE_READY
    provisioning_error: Optional[str] = None
    provisioning_updated_at_ms: Optional[int] = None
    last_ready_at_ms: Optional[int] = None
    retry_count: int = 0

    def to_json(self) -> dict[str, Any]:
        out = {
            "agentId": self.agent_id,
            "sessionId": self.session_id,
            "workspaceHostPath": self.workspace_host_path,
            "createdAtMs": int(self.created_at_ms),
            "ownerUserId": int(self.owner_user_id) if isinstance(self.owner_user_id, int) else None,
            "shortName": self.short_name,
            "allowedUserIds": list(self.allowed_user_ids or []),
            "model": _effective_agent_model(self),
            "provisioningState": _normalize_agent_provisioning_state(self.provisioning_state),
            "provisioningUpdatedAtMs": int(self.provisioning_updated_at_ms)
            if self.provisioning_updated_at_ms is not None
            else int(self.created_at_ms),
            "retryCount": max(0, int(self.retry_count or 0)),
        }
        if isinstance(self.provisioning_error, str) and self.provisioning_error.strip():
            out["provisioningError"] = self.provisioning_error.strip()
        if self.last_ready_at_ms is not None:
            out["lastReadyAtMs"] = int(self.last_ready_at_ms)
        return out

    @staticmethod
    def from_json(obj: Any) -> Optional["PersistedAgentRuntime"]:
        if not isinstance(obj, dict):
            return None
        agent_id = _normalize_agent_id(obj.get("agentId"))
        session_id = str(obj.get("sessionId") or "").strip()
        workspace_host_path = str(obj.get("workspaceHostPath") or "").strip()
        created_at_ms = obj.get("createdAtMs")
        owner_user_id = None
        owner_raw = obj.get("ownerUserId")
        if owner_raw is not None:
            try:
                owner_int = int(owner_raw)
                if owner_int > 0:
                    owner_user_id = owner_int
            except Exception:
                owner_user_id = None
        short_name = str(obj.get("shortName") or "").strip().lower() or None
        model = _normalize_agent_model(obj.get("model")) or ARGUS_AGENT_MODEL_DEFAULT
        allowed_user_ids: list[int] = []
        allowed_raw = obj.get("allowedUserIds")
        if isinstance(allowed_raw, list):
            seen: set[int] = set()
            for x in allowed_raw:
                try:
                    n = int(x)
                except Exception:
                    continue
                if n <= 0 or n in seen:
                    continue
                seen.add(n)
                allowed_user_ids.append(n)
        try:
            created_at_int = int(created_at_ms) if created_at_ms is not None else _now_ms()
        except Exception:
            created_at_int = _now_ms()
        provisioning_state = _normalize_agent_provisioning_state(obj.get("provisioningState"))
        provisioning_error = str(obj.get("provisioningError") or "").strip() or None
        provisioning_updated_at_ms = obj.get("provisioningUpdatedAtMs")
        if provisioning_updated_at_ms is not None:
            try:
                provisioning_updated_at_ms = int(provisioning_updated_at_ms)
            except Exception:
                provisioning_updated_at_ms = created_at_int
        else:
            provisioning_updated_at_ms = created_at_int
        last_ready_at_ms = obj.get("lastReadyAtMs")
        if last_ready_at_ms is not None:
            try:
                last_ready_at_ms = int(last_ready_at_ms)
            except Exception:
                last_ready_at_ms = None
        elif provisioning_state == AGENT_PROVISIONING_STATE_READY:
            last_ready_at_ms = created_at_int
        retry_count = obj.get("retryCount")
        try:
            retry_count_int = max(0, int(retry_count)) if retry_count is not None else 0
        except Exception:
            retry_count_int = 0
        if not agent_id or not session_id or not workspace_host_path:
            return None
        return PersistedAgentRuntime(
            agent_id=agent_id,
            session_id=session_id,
            workspace_host_path=workspace_host_path,
            created_at_ms=created_at_int,
            owner_user_id=owner_user_id,
            short_name=short_name,
            allowed_user_ids=allowed_user_ids,
            model=model,
            provisioning_state=provisioning_state,
            provisioning_error=provisioning_error,
            provisioning_updated_at_ms=provisioning_updated_at_ms,
            last_ready_at_ms=last_ready_at_ms,
            retry_count=retry_count_int,
        )


@dataclass
class PersistedUserChannel:
    channel_id: str
    name: str
    base_url: str
    api_key: Optional[str] = None
    created_at_ms: int = field(default_factory=_now_ms)
    updated_at_ms: int = field(default_factory=_now_ms)

    def to_json(self, *, redact_secrets: bool = False) -> dict[str, Any]:
        api_key, _err = _secret_storage_resolve(self.api_key)
        stored_api_key = _secret_storage_prepare(self.api_key)
        return {
            "channelId": self.channel_id,
            "name": self.name,
            "baseUrl": self.base_url,
            "apiKey": _mask_secret(api_key) if redact_secrets else stored_api_key,
            "createdAtMs": int(self.created_at_ms),
            "updatedAtMs": int(self.updated_at_ms),
        }

    @staticmethod
    def from_json(obj: Any) -> Optional["PersistedUserChannel"]:
        if not isinstance(obj, dict):
            return None
        channel_id = _normalize_channel_id(obj.get("channelId"))
        if not channel_id or channel_id in CHANNEL_IDS_BUILTIN:
            return None
        name = _normalize_channel_name(obj.get("name")) or channel_id
        base_url = _normalize_openai_base_url(obj.get("baseUrl"))
        if not base_url:
            return None
        api_key = _normalize_channel_api_key(obj.get("apiKey"))
        try:
            created_at_ms = int(obj.get("createdAtMs")) if obj.get("createdAtMs") is not None else _now_ms()
        except Exception:
            created_at_ms = _now_ms()
        try:
            updated_at_ms = int(obj.get("updatedAtMs")) if obj.get("updatedAtMs") is not None else created_at_ms
        except Exception:
            updated_at_ms = created_at_ms
        if created_at_ms <= 0:
            created_at_ms = _now_ms()
        if updated_at_ms <= 0:
            updated_at_ms = created_at_ms
        return PersistedUserChannel(
            channel_id=channel_id,
            name=name,
            base_url=base_url,
            api_key=api_key,
            created_at_ms=created_at_ms,
            updated_at_ms=updated_at_ms,
        )


@dataclass
class PersistedUserChannelState:
    current_channel_id: str = CHANNEL_ID_GATEWAY
    custom_channels: dict[str, PersistedUserChannel] = field(default_factory=dict)
    builtin_api_keys: dict[str, str] = field(default_factory=dict)
    builtin_access_overrides: dict[str, str] = field(default_factory=dict)
    disabled_builtin_channels: list[str] = field(default_factory=list)
    zerozero_endpoint: Optional[str] = None

    def to_json(self, *, redact_secrets: bool = False) -> dict[str, Any]:
        custom_channels: dict[str, Any] = {}
        for channel_id, channel in (self.custom_channels or {}).items():
            if not isinstance(channel, PersistedUserChannel):
                continue
            custom_channels[channel_id] = channel.to_json(redact_secrets=redact_secrets)
        builtin_api_keys: dict[str, Any] = {}
        for channel_id, api_key in (self.builtin_api_keys or {}).items():
            cid = _normalize_channel_id(channel_id)
            if cid not in CHANNEL_IDS_BUILTIN or cid == CHANNEL_ID_GATEWAY:
                continue
            resolved_key, _err = _secret_storage_resolve(api_key)
            stored_key = _secret_storage_prepare(api_key)
            if not stored_key and not resolved_key:
                continue
            builtin_api_keys[cid] = _mask_secret(resolved_key) if redact_secrets else stored_key
        builtin_access_overrides: dict[str, str] = {}
        for raw_channel_id, raw_mode in (self.builtin_access_overrides or {}).items():
            cid = _normalize_channel_id(raw_channel_id)
            mode = _normalize_builtin_access_mode(raw_mode)
            if cid not in CHANNEL_IDS_BUILTIN or mode is None:
                continue
            builtin_access_overrides[cid] = mode
        disabled_builtin_channels: list[str] = []
        seen_disabled_builtin_channels: set[str] = set()
        for raw_channel_id in self.disabled_builtin_channels or []:
            cid = _normalize_channel_id(raw_channel_id)
            if (
                cid not in CHANNEL_IDS_BUILTIN
                or cid in seen_disabled_builtin_channels
                or builtin_access_overrides.get(cid) == BUILTIN_ACCESS_MODE_ALLOW
            ):
                continue
            seen_disabled_builtin_channels.add(cid)
            disabled_builtin_channels.append(cid)
        for cid, mode in builtin_access_overrides.items():
            if mode != BUILTIN_ACCESS_MODE_DENY or cid in seen_disabled_builtin_channels:
                continue
            seen_disabled_builtin_channels.add(cid)
            disabled_builtin_channels.append(cid)
        return {
            "currentChannelId": _normalize_channel_id(self.current_channel_id) or CHANNEL_ID_GATEWAY,
            "customChannels": custom_channels,
            "builtinApiKeys": builtin_api_keys,
            "zerozeroEndpoint": self.zerozero_endpoint,
            "builtinAccessOverrides": builtin_access_overrides,
            "disabledBuiltinChannels": disabled_builtin_channels,
        }

    @staticmethod
    def from_json(obj: Any) -> "PersistedUserChannelState":
        if not isinstance(obj, dict):
            return PersistedUserChannelState()
        current_channel_id = _normalize_channel_id(obj.get("currentChannelId")) or CHANNEL_ID_GATEWAY
        custom_channels_raw = obj.get("customChannels")
        custom_channels: dict[str, PersistedUserChannel] = {}
        if isinstance(custom_channels_raw, dict):
            for raw_channel_id, raw_channel in custom_channels_raw.items():
                channel = PersistedUserChannel.from_json(raw_channel)
                channel_id = _normalize_channel_id(raw_channel_id)
                if channel is None:
                    continue
                key = channel_id or channel.channel_id
                if not key or key in CHANNEL_IDS_BUILTIN:
                    continue
                custom_channels[key] = replace(channel, channel_id=key)
        builtin_api_keys_raw = obj.get("builtinApiKeys")
        builtin_api_keys: dict[str, str] = {}
        if isinstance(builtin_api_keys_raw, dict):
            for raw_channel_id, raw_api_key in builtin_api_keys_raw.items():
                channel_id = _normalize_channel_id(raw_channel_id)
                if channel_id not in CHANNEL_IDS_BUILTIN or channel_id == CHANNEL_ID_GATEWAY:
                    continue
                api_key = _normalize_channel_api_key(raw_api_key)
                if not api_key:
                    continue
                builtin_api_keys[channel_id] = api_key
        builtin_access_overrides_raw = obj.get("builtinAccessOverrides")
        builtin_access_overrides: dict[str, str] = {}
        if isinstance(builtin_access_overrides_raw, dict):
            for raw_channel_id, raw_mode in builtin_access_overrides_raw.items():
                channel_id = _normalize_channel_id(raw_channel_id)
                mode = _normalize_builtin_access_mode(raw_mode)
                if channel_id not in CHANNEL_IDS_BUILTIN or mode is None:
                    continue
                builtin_access_overrides[channel_id] = mode
        disabled_builtin_channels_raw = obj.get("disabledBuiltinChannels")
        disabled_builtin_channels: list[str] = []
        if isinstance(disabled_builtin_channels_raw, list):
            seen_disabled_builtin_channels: set[str] = set()
            for raw_channel_id in disabled_builtin_channels_raw:
                channel_id = _normalize_channel_id(raw_channel_id)
                if channel_id not in CHANNEL_IDS_BUILTIN or channel_id in seen_disabled_builtin_channels:
                    continue
                seen_disabled_builtin_channels.add(channel_id)
                disabled_builtin_channels.append(channel_id)
                if channel_id not in builtin_access_overrides:
                    builtin_access_overrides[channel_id] = BUILTIN_ACCESS_MODE_DENY
        return PersistedUserChannelState(
            current_channel_id=current_channel_id,
            custom_channels=custom_channels,
            builtin_api_keys=builtin_api_keys,
            zerozero_endpoint=obj.get("zerozeroEndpoint")
            if obj.get("zerozeroEndpoint") in zerozero.ENDPOINTS
            else None,
            builtin_access_overrides=builtin_access_overrides,
            disabled_builtin_channels=disabled_builtin_channels,
        )


@dataclass
class PersistedDeveloperApiKey:
    key_id: str
    name: str
    token_hash: str
    token_preview: Optional[str] = None
    created_at_ms: int = field(default_factory=_now_ms)
    updated_at_ms: int = field(default_factory=_now_ms)
    last_used_at_ms: Optional[int] = None
    expires_at_ms: Optional[int] = None
    revoked_at_ms: Optional[int] = None

    def is_active(self) -> bool:
        if isinstance(self.revoked_at_ms, int) and self.revoked_at_ms > 0:
            return False
        if isinstance(self.expires_at_ms, int) and self.expires_at_ms > 0:
            return self.expires_at_ms > _now_ms()
        return True

    def to_json(self, *, redact_secrets: bool = False) -> dict[str, Any]:
        return {
            "keyId": self.key_id,
            "name": self.name,
            "tokenHash": None if redact_secrets else str(self.token_hash or "").strip(),
            "tokenPreview": self.token_preview,
            "createdAtMs": int(self.created_at_ms or 0),
            "updatedAtMs": int(self.updated_at_ms or 0),
            "lastUsedAtMs": int(self.last_used_at_ms)
            if isinstance(self.last_used_at_ms, int) and self.last_used_at_ms > 0
            else None,
            "expiresAtMs": int(self.expires_at_ms)
            if isinstance(self.expires_at_ms, int) and self.expires_at_ms > 0
            else None,
            "revokedAtMs": int(self.revoked_at_ms)
            if isinstance(self.revoked_at_ms, int) and self.revoked_at_ms > 0
            else None,
        }

    def to_public_json(self) -> dict[str, Any]:
        out = self.to_json(redact_secrets=True)
        out["active"] = self.is_active()
        return out

    @staticmethod
    def from_json(obj: Any) -> Optional["PersistedDeveloperApiKey"]:
        if not isinstance(obj, dict):
            return None
        key_id = str(obj.get("keyId") or "").strip().lower()
        if not DEVELOPER_API_KEY_ID_RE.match(key_id):
            return None
        name = _normalize_developer_api_key_name(obj.get("name"))
        token_hash = str(obj.get("tokenHash") or "").strip()
        if not name or not token_hash:
            return None

        def _opt_int(name_raw: str) -> Optional[int]:
            try:
                value = obj.get(name_raw)
                return int(value) if value is not None else None
            except Exception:
                return None

        now_ms = _now_ms()
        created_at_ms = _opt_int("createdAtMs") or now_ms
        updated_at_ms = _opt_int("updatedAtMs") or created_at_ms
        return PersistedDeveloperApiKey(
            key_id=key_id,
            name=name,
            token_hash=token_hash,
            token_preview=str(obj.get("tokenPreview") or "").strip() or None,
            created_at_ms=created_at_ms,
            updated_at_ms=updated_at_ms,
            last_used_at_ms=_opt_int("lastUsedAtMs"),
            expires_at_ms=_opt_int("expiresAtMs"),
            revoked_at_ms=_opt_int("revokedAtMs"),
        )


@dataclass
class PersistedConsoleUser:
    user_id: int
    email: Optional[str]
    password_hash: str
    username: Optional[str] = None
    is_admin: bool = False
    created_at_ms: int = field(default_factory=_now_ms)
    updated_at_ms: int = field(default_factory=_now_ms)
    last_login_at_ms: Optional[int] = None
    developer_api_keys: dict[str, PersistedDeveloperApiKey] = field(default_factory=dict)

    def to_json(self, *, redact_secrets: bool = False) -> dict[str, Any]:
        return {
            "userId": int(self.user_id),
            "email": self.email,
            "username": self.username,
            "passwordHash": None if redact_secrets else str(self.password_hash or "").strip(),
            "isAdmin": bool(self.is_admin),
            "createdAtMs": int(self.created_at_ms),
            "updatedAtMs": int(self.updated_at_ms),
            "lastLoginAtMs": int(self.last_login_at_ms)
            if isinstance(self.last_login_at_ms, int) and self.last_login_at_ms > 0
            else None,
            "developerApiKeys": {
                key_id: api_key.to_json(redact_secrets=redact_secrets)
                for key_id, api_key in (self.developer_api_keys or {}).items()
                if isinstance(key_id, str) and key_id.strip() and isinstance(api_key, PersistedDeveloperApiKey)
            },
        }

    def to_public_json(self) -> dict[str, Any]:
        return {
            "userId": int(self.user_id),
            "email": self.email,
            "username": self.username,
            "isAdmin": bool(self.is_admin),
            "createdAtMs": int(self.created_at_ms),
            "updatedAtMs": int(self.updated_at_ms),
            "lastLoginAtMs": int(self.last_login_at_ms)
            if isinstance(self.last_login_at_ms, int) and self.last_login_at_ms > 0
            else None,
            "developerApiKeyCount": sum(
                1
                for api_key in (self.developer_api_keys or {}).values()
                if isinstance(api_key, PersistedDeveloperApiKey) and api_key.is_active()
            ),
        }

    @staticmethod
    def from_json(obj: Any) -> Optional["PersistedConsoleUser"]:
        if not isinstance(obj, dict):
            return None
        try:
            user_id = int(obj.get("userId"))
        except Exception:
            return None
        if user_id <= 0:
            return None
        email = _normalize_console_email(obj.get("email")) or None
        username = _normalize_console_username(obj.get("username")) or None
        password_hash = str(obj.get("passwordHash") or "").strip()
        if not (email or username) or not password_hash:
            return None
        try:
            created_at_ms = int(obj.get("createdAtMs")) if obj.get("createdAtMs") is not None else _now_ms()
        except Exception:
            created_at_ms = _now_ms()
        try:
            updated_at_ms = int(obj.get("updatedAtMs")) if obj.get("updatedAtMs") is not None else created_at_ms
        except Exception:
            updated_at_ms = created_at_ms
        try:
            last_login_at_ms = int(obj.get("lastLoginAtMs")) if obj.get("lastLoginAtMs") is not None else None
        except Exception:
            last_login_at_ms = None
        developer_api_keys_raw = obj.get("developerApiKeys")
        developer_api_keys: dict[str, PersistedDeveloperApiKey] = {}
        if isinstance(developer_api_keys_raw, dict):
            for raw_key_id, raw_api_key in developer_api_keys_raw.items():
                api_key = PersistedDeveloperApiKey.from_json(raw_api_key)
                key_id = str(raw_key_id or "").strip().lower()
                if api_key is None:
                    continue
                developer_api_keys[key_id or api_key.key_id] = api_key
        return PersistedConsoleUser(
            user_id=user_id,
            email=email,
            password_hash=password_hash,
            username=username,
            is_admin=bool(obj.get("isAdmin")),
            created_at_ms=created_at_ms,
            updated_at_ms=updated_at_ms,
            last_login_at_ms=last_login_at_ms,
            developer_api_keys=developer_api_keys,
        )


@dataclass
class PersistedConsoleSession:
    session_id: str
    user_id: int
    token_hash: str
    created_at_ms: int = field(default_factory=_now_ms)
    updated_at_ms: int = field(default_factory=_now_ms)
    expires_at_ms: int = field(default_factory=lambda: _now_ms() + CONSOLE_SESSION_TTL_MS)
    revoked_at_ms: Optional[int] = None

    def to_json(self, *, redact_secrets: bool = False) -> dict[str, Any]:
        return {
            "sessionId": self.session_id,
            "userId": int(self.user_id),
            "tokenHash": None if redact_secrets else str(self.token_hash or "").strip(),
            "createdAtMs": int(self.created_at_ms),
            "updatedAtMs": int(self.updated_at_ms),
            "expiresAtMs": int(self.expires_at_ms),
            "revokedAtMs": int(self.revoked_at_ms)
            if isinstance(self.revoked_at_ms, int) and self.revoked_at_ms > 0
            else None,
        }

    def is_active(self) -> bool:
        if self.revoked_at_ms is not None:
            return False
        try:
            return int(self.expires_at_ms) > _now_ms()
        except Exception:
            return False

    @staticmethod
    def from_json(obj: Any) -> Optional["PersistedConsoleSession"]:
        if not isinstance(obj, dict):
            return None
        session_id = str(obj.get("sessionId") or "").strip().lower()
        if not CONSOLE_SESSION_ID_RE.match(session_id):
            return None
        try:
            user_id = int(obj.get("userId"))
        except Exception:
            return None
        token_hash = str(obj.get("tokenHash") or "").strip()
        if user_id <= 0 or not token_hash:
            return None
        try:
            created_at_ms = int(obj.get("createdAtMs")) if obj.get("createdAtMs") is not None else _now_ms()
        except Exception:
            created_at_ms = _now_ms()
        try:
            updated_at_ms = int(obj.get("updatedAtMs")) if obj.get("updatedAtMs") is not None else created_at_ms
        except Exception:
            updated_at_ms = created_at_ms
        try:
            expires_at_ms = (
                int(obj.get("expiresAtMs"))
                if obj.get("expiresAtMs") is not None
                else created_at_ms + CONSOLE_SESSION_TTL_MS
            )
        except Exception:
            expires_at_ms = created_at_ms + CONSOLE_SESSION_TTL_MS
        try:
            revoked_at_ms = int(obj.get("revokedAtMs")) if obj.get("revokedAtMs") is not None else None
        except Exception:
            revoked_at_ms = None
        return PersistedConsoleSession(
            session_id=session_id,
            user_id=user_id,
            token_hash=token_hash,
            created_at_ms=created_at_ms,
            updated_at_ms=updated_at_ms,
            expires_at_ms=expires_at_ms,
            revoked_at_ms=revoked_at_ms,
        )


@dataclass
class PersistedUserLimits:
    max_agents: Optional[int] = None
    banned: bool = False
    updated_at_ms: int = field(default_factory=_now_ms)

    def to_json(self) -> dict[str, Any]:
        return {
            "maxAgents": int(self.max_agents) if isinstance(self.max_agents, int) and self.max_agents > 0 else None,
            **({"banned": True} if self.banned else {}),
            "updatedAtMs": int(self.updated_at_ms),
        }

    @staticmethod
    def from_json(obj: Any) -> Optional["PersistedUserLimits"]:
        if not isinstance(obj, dict):
            return None
        raw_max_agents = obj.get("maxAgents")
        max_agents: Optional[int] = None
        if raw_max_agents is not None:
            try:
                parsed = int(raw_max_agents)
            except Exception:
                parsed = 0
            if parsed > 0:
                max_agents = parsed
        try:
            updated_at_ms = int(obj.get("updatedAtMs")) if obj.get("updatedAtMs") is not None else _now_ms()
        except Exception:
            updated_at_ms = _now_ms()
        banned = obj.get("banned") is True
        if max_agents is None and not banned:
            return None
        return PersistedUserLimits(max_agents=max_agents, banned=banned, updated_at_ms=updated_at_ms)


def _persisted_user_limits_dict_from_json(obj: Any) -> dict[str, PersistedUserLimits]:
    user_limits: dict[str, PersistedUserLimits] = {}
    if not isinstance(obj, dict):
        return user_limits
    for raw_user_id, raw_limits in obj.items():
        if not isinstance(raw_user_id, str) or not raw_user_id.strip():
            continue
        try:
            user_id_int = int(raw_user_id)
        except Exception:
            continue
        if user_id_int <= 0:
            continue
        limits = PersistedUserLimits.from_json(raw_limits)
        if limits is not None:
            user_limits[str(user_id_int)] = limits
    return user_limits


@dataclass
class SessionRecord:
    """Only fields owned by the session service. Leave opaque columns untouched."""

    owner_user_id: Optional[int] = None
    runtime_unrecoverable: bool = False
    runtime_error_class: Optional[str] = None
    runtime_error_message: Optional[str] = None
    runtime_app_id: Optional[str] = None
    runtime_image_ref: Optional[str] = None
    runtime_last_message: Optional[str] = None
    runtime_operation_id: Optional[str] = None
    deletion_app_ids: tuple[str, ...] = ()
    deletion_failed: bool = False
    binding: dict[str, Any] = field(default_factory=dict)
    provisioning: bool = False

    @property
    def deleting(self) -> bool:
        return bool(self.deletion_app_ids) and not self.deletion_failed

    @property
    def managed(self) -> bool:
        return not self.binding or self.binding.get("kind") == "fugue"

    @classmethod
    def from_json(cls, obj):
        if not isinstance(obj, dict):
            raise ValueError("Invalid session record")
        ids = obj.get("deletionAppIds") or []
        if not isinstance(ids, list) or not all(isinstance(i, str) and i.strip() for i in ids):
            raise ValueError("Invalid pinned deletion")
        return cls(
            owner_user_id=int(obj.get("ownerUserId") or 0) or None,
            runtime_unrecoverable=bool(obj.get("runtimeUnrecoverable")),
            runtime_error_class=obj.get("runtimeErrorClass"),
            runtime_error_message=obj.get("runtimeErrorMessage"),
            runtime_app_id=obj.get("runtimeAppId"),
            runtime_image_ref=obj.get("runtimeImageRef") or obj.get("imageRef"),
            runtime_last_message=obj.get("runtimeLastMessage") or obj.get("lastMessage"),
            runtime_operation_id=obj.get("runtimeOperationId") or obj.get("operationId"),
            deletion_app_ids=tuple(ids),
            deletion_failed=obj.get("deletionFailed") is True,
            binding=obj.get("placement") or {},
            provisioning=obj.get("provisioning") is True,
        )

    def to_json(self):
        return {
            "ownerUserId": self.owner_user_id,
            "placement": self.binding or None,
            "provisioning": self.provisioning,
            "runtimeUnrecoverable": self.runtime_unrecoverable,
            "runtimeErrorClass": self.runtime_error_class,
            "runtimeErrorMessage": self.runtime_error_message,
            "runtimeAppId": self.runtime_app_id,
            "runtimeImageRef": self.runtime_image_ref,
            "runtimeLastMessage": self.runtime_last_message,
            "runtimeOperationId": self.runtime_operation_id,
            "deletionAppIds": list(self.deletion_app_ids),
            "deletionFailed": self.deletion_failed,
        }


@dataclass(frozen=True)
class TelegramLink:
    telegram_user_id: int
    console_user_id: int
    session_id: Optional[str] = None
    threads: dict[str, str] = field(default_factory=dict)
    recent: tuple[int, ...] = ()
    # Unconfirmed until an authenticated private message lists live workspaces.
    legacy_selection: Optional[tuple[str, Optional[str]]] = None
    # Only Telegram turns use these overrides. Never rewrite the Pod's config.
    session_models: dict[str, dict] = field(default_factory=dict)

    @classmethod
    def from_json(cls, obj):
        return cls(
            int(obj["telegramUserId"]),
            int(obj["consoleUserId"]),
            obj.get("selectedSessionId"),
            dict(obj.get("sessionThreads") or {}),
            tuple(obj.get("recentUpdates") or ()),
            session_models=dict(obj.get("sessionModels") or {}),
        )

    def to_json(self):
        return {
            "telegramUserId": self.telegram_user_id,
            "consoleUserId": self.console_user_id,
            "chatKey": str(self.telegram_user_id),
            "selectedSessionId": self.session_id,
            "sessionThreads": self.threads,
            "sessionModels": self.session_models,
            "recentUpdates": list(self.recent),
            "selectionMigrated": True,
        }


@dataclass(frozen=True)
class LinkCode:
    digest: str
    expires: int

    @classmethod
    def from_json(cls, obj):
        return cls(**obj)

    def to_json(self):
        return {"digest": self.digest, "expires": self.expires}


@dataclass
class SessionState:
    telegram_console_links: dict[str, TelegramLink] = field(default_factory=dict)
    telegram_codes: dict[str, LinkCode] = field(default_factory=dict)
    sessions: dict[str, SessionRecord] = field(default_factory=dict)
    agents: dict[str, PersistedAgentRuntime] = field(default_factory=dict)
    user_channels: dict[str, PersistedUserChannelState] = field(default_factory=dict)
    user_limits: dict[str, PersistedUserLimits] = field(default_factory=dict)
    console_users: dict[str, PersistedConsoleUser] = field(default_factory=dict)
    console_sessions: dict[str, PersistedConsoleSession] = field(default_factory=dict)
    blocked: set[str] = field(default_factory=set)
    gateway_openai_default_enabled: bool = field(default_factory=_gateway_openai_default_enabled_env)
    gateway_openai_default_source: str = field(default_factory=_gateway_openai_default_source_env)
    telegram_bot_token: Optional[str] = None
    telegram_bot_identity: str = ""
    model_order: tuple[str, ...] = ()
    default_model: Optional[str] = None
    gateway_openai_api_key: Optional[str] = None
    gateway_openai_base_url: Optional[str] = None

    def edit_channels(self, key: str) -> Optional[PersistedUserChannelState]:
        # Channel operations mutate nested indexes. Only copy the affected user's
        # state, leaving the snapshot held by the store intact until commit.
        current = self.user_channels.get(key)
        if current is not None:
            self.user_channels[key] = copy.deepcopy(current)
        return self.user_channels.get(key)


class SessionStore:
    """Single writer. Reuse the existing keys; never truncate or replace a legacy table.

    Updates use optimistic per-row checks during rolling deployments. A stale
    instance must fail closed instead of undoing another writer's changes.
    """

    TABLES = {
        "telegram_console_links": ("telegram_user_id", TelegramLink),
        "telegram_codes": ("user_id", LinkCode),
        "sessions": ("session_id", SessionRecord),
        "agents": ("agent_id", PersistedAgentRuntime),
        "user_channels": ("user_id", PersistedUserChannelState),
        "console_users": ("user_id", PersistedConsoleUser),
        "console_sessions": ("session_id", PersistedConsoleSession),
    }

    def __init__(self, path: Path, database_url: Optional[str] = None):
        self._path = path
        self._url = database_url
        if database_url and not _is_postgres_database_url(database_url):
            raise ValueError("Invalid PostgreSQL database URL")
        self._lock = asyncio.Lock()
        self.state = SessionState()
        self._raw: dict[tuple[str, str], str] = {}

    @contextmanager
    def _connect(self):
        if self._url:
            with _connect_postgres(self._url) as db:
                yield db
        else:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            db = sqlite3.connect(self._path)
            db.row_factory = sqlite3.Row
            try:
                with db:
                    yield db
            finally:
                db.close()

    def _read_legacy_telegram_selections(self, db, state, raw):
        """The old bot kept private chat selections separate from account links."""
        if not state.telegram_console_links:
            return
        exists = (
            "SELECT 1 WHERE to_regclass('automation_chat_bindings') IS NOT NULL"
            if self._url
            else "SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_chat_bindings'"
        )
        if not db.execute(exists).fetchone():
            return
        for row in db.execute("""SELECT b.chat_key, b.agent_id, b.updated_at_ms
                FROM automation_chat_bindings b
                JOIN automation_telegram_console_links l ON l.telegram_user_id=b.chat_key"""):
            key = str(row["chat_key"])
            link = state.telegram_console_links.get(key)
            if not link or str(link.telegram_user_id) != key or link.session_id or link.threads:
                continue
            old = json.loads(raw["telegram_console_links", key])
            created = old.get("createdAtMs")
            # Fresh or re-linked accounts must never inherit an earlier binding.
            if (
                old.get("selectionMigrated")
                or old.get("chatKey") != key
                or type(created) is not int
                or not 0 < created <= row["updated_at_ms"]
            ):
                continue
            agent = state.agents.get(row["agent_id"])
            if not agent or agent.agent_id != row["agent_id"] or agent.owner_user_id != link.console_user_id:
                continue
            sid = agent.session_id
            session = state.sessions.get(sid)
            if (
                sid in state.blocked
                or not session
                or session.deletion_app_ids
                or session.provisioning
                or session.owner_user_id not in (None, link.console_user_id)
            ):
                continue
            thread = json.loads(raw["sessions", sid]).get("mainThreadId")
            if not isinstance(thread, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", thread):
                thread = None
            state.telegram_console_links[key] = replace(link, legacy_selection=(sid, thread))

    def _load(self):
        state = SessionState()
        raw = {}
        with self._connect() as db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS automation_state_meta (key TEXT PRIMARY KEY, value_text TEXT NOT NULL, updated_at_ms BIGINT NOT NULL)"
            )
            meta = {r["key"]: r["value_text"] for r in db.execute("SELECT key,value_text FROM automation_state_meta")}
            state.gateway_openai_default_enabled, state.gateway_openai_default_source = (
                _resolve_gateway_openai_default_enabled(
                    meta.get("gateway_openai_default_enabled"), meta.get("gateway_openai_default_source")
                )
            )
            state.telegram_bot_token = meta.get("telegram_bot_token") or None
            state.telegram_bot_identity = meta.get("telegram_bot_identity") or ""
            state.model_order = tuple(json.loads(meta.get("model_order_json") or "[]"))
            state.default_model = meta.get("default_model") or None
            for key, value in meta.items():
                raw["meta", key] = value
            state.gateway_openai_api_key = meta.get("gateway_openai_api_key") or None
            state.gateway_openai_base_url = _normalize_openai_base_url(meta.get("gateway_openai_base_url")) or None
            state.user_limits = _persisted_user_limits_dict_from_json(json.loads(meta.get("user_limits_json") or "{}"))
            # Historical unpinned cleanup entries cannot prove an app's identity.
            # Keep them quarantined. Only pinned explicit deletes may be resumed.
            state.blocked = set(json.loads(meta.get("pending_agent_runtime_cleanup_json") or "{}"))
            for name, (key, model) in self.TABLES.items():
                table = "automation_" + name
                db.execute(
                    f"CREATE TABLE IF NOT EXISTS {table} ({key} TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at_ms BIGINT NOT NULL)"
                )
                for row in db.execute(f"SELECT {key},payload_json FROM {table}"):
                    sid = str(row[key])
                    payload = row["payload_json"]
                    record = model.from_json(json.loads(payload))
                    if record is None:
                        raise ValueError(f"Cannot read {name} record")
                    getattr(state, name)[sid] = record
                    raw[name, sid] = payload
            owners = {}
            for agent in state.agents.values():
                if agent.owner_user_id:
                    owners.setdefault(agent.session_id, set()).add(agent.owner_user_id)
            for sid, session in state.sessions.items():
                if session.owner_user_id:
                    owners.setdefault(sid, set()).add(session.owner_user_id)
                if not session.managed:
                    state.blocked.add(sid)
            state.blocked.update(sid for sid, values in owners.items() if len(values) > 1)
            self._read_legacy_telegram_selections(db, state, raw)
        return state, raw

    async def load(self):
        async with self._lock:
            self.state, self._raw = await asyncio.to_thread(self._load)
            return self.state

    def _commit(self, state):
        updated = dict(self._raw)
        with self._connect() as db:

            def write(sql, *params):
                if db.execute(sql.replace("?", "%s") if self._url else sql, params).rowcount != 1:
                    raise RuntimeError("Session data changed on another gateway")

            # Persist only changed console settings, retaining unrelated legacy metadata.
            def settings(st):
                return {
                    "gateway_openai_default_enabled": "true" if st.gateway_openai_default_enabled else "false",
                    "gateway_openai_default_source": st.gateway_openai_default_source,
                    "gateway_openai_api_key": st.gateway_openai_api_key or "",
                    "gateway_openai_base_url": st.gateway_openai_base_url or "",
                    "telegram_bot_token": st.telegram_bot_token or "",
                    "telegram_bot_identity": st.telegram_bot_identity,
                    "model_order_json": json.dumps(st.model_order),
                    "default_model": st.default_model or "",
                    "user_limits_json": json.dumps({k: v.to_json() for k, v in st.user_limits.items()}, sort_keys=True),
                }

            previous = settings(self.state)
            for key, value in settings(state).items():
                if value == previous[key]:
                    continue
                original = updated.get(("meta", key))
                if original is None:
                    write(
                        "INSERT INTO automation_state_meta (key,value_text,updated_at_ms) VALUES (?,?,?)",
                        key,
                        value,
                        _now_ms(),
                    )
                else:
                    write(
                        "UPDATE automation_state_meta SET value_text=?,updated_at_ms=? WHERE key=? AND value_text=?",
                        value,
                        _now_ms(),
                        key,
                        original,
                    )
                updated["meta", key] = value
            for name, (key, _) in self.TABLES.items():
                old, new = getattr(self.state, name), getattr(state, name)
                table = "automation_" + name
                for sid in old.keys() - new.keys():
                    write(f"DELETE FROM {table} WHERE {key}=? AND payload_json=?", sid, updated.pop((name, sid)))
                for sid, row in new.items():
                    if row == old.get(sid):
                        continue
                    before = updated.get((name, sid))
                    values = json.loads(before) if before else {}
                    values.update(row.to_json())
                    data = json.dumps(values, ensure_ascii=False)
                    if before is None:
                        write(
                            f"INSERT INTO {table} ({key},payload_json,updated_at_ms) VALUES (?,?,?)",
                            sid,
                            data,
                            _now_ms(),
                        )
                    else:
                        write(
                            f"UPDATE {table} SET payload_json=?,updated_at_ms=? WHERE {key}=? AND payload_json=?",
                            data,
                            _now_ms(),
                            sid,
                            before,
                        )
                    updated[name, sid] = data
        return updated

    async def update(self, fn, *, skip_unchanged=False):
        async with self._lock:
            state = replace(self.state, **{name: dict(getattr(self.state, name)) for name in self.TABLES})
            state.user_limits = dict(state.user_limits)
            changed = fn(state)
            if skip_unchanged and changed is False:
                return self.state
            if state != self.state:
                commit = asyncio.create_task(asyncio.to_thread(self._commit, state))
                try:
                    self._raw = await asyncio.shield(commit)
                except asyncio.CancelledError:
                    self._raw = await commit
                    self.state = state
                    raise
                self.state = state
            return state


def _normalized_database_url(raw: Optional[str]) -> Optional[str]:
    value = str(raw or "").strip()
    return value or None


def _database_url_from_db_env() -> Optional[str]:
    db_type = (os.getenv("DB_TYPE") or "").strip().lower()
    db_host = (os.getenv("DB_HOST") or "").strip()
    db_port = (os.getenv("DB_PORT") or "").strip() or "5432"
    db_user = (os.getenv("DB_USER") or "").strip()
    db_password = os.getenv("DB_PASSWORD") or ""
    db_name = (os.getenv("DB_NAME") or "").strip()

    db_fields = {
        "DB_HOST": db_host,
        "DB_USER": db_user,
        "DB_PASSWORD": db_password,
        "DB_NAME": db_name,
    }
    if not db_type and not any(db_fields.values()):
        return None
    if db_type and db_type not in {"postgres", "postgresql"}:
        return None

    missing = [name for name, value in db_fields.items() if value == ""]
    if missing:
        raise RuntimeError(
            "DB_HOST, DB_USER, DB_PASSWORD, and DB_NAME are required when using DB_* database binding env; "
            f"missing {', '.join(missing)}"
        )

    quoted_user = urllib.parse.quote(db_user, safe="")
    quoted_password = urllib.parse.quote(db_password, safe="")
    quoted_name = urllib.parse.quote(db_name, safe="")
    return f"postgresql://{quoted_user}:{quoted_password}@{db_host}:{db_port}/{quoted_name}"


def _configured_database_url() -> Optional[str]:
    return (
        _normalized_database_url(os.getenv("ARGUS_DATABASE_URL") or os.getenv("DATABASE_URL"))
        or _database_url_from_db_env()
    )


def _is_postgres_database_url(database_url: Optional[str]) -> bool:
    value = _normalized_database_url(database_url)
    if not value:
        return False
    lowered = value.lower()
    return lowered.startswith("postgres://") or lowered.startswith("postgresql://")


def _connect_postgres(database_url: str):
    if not _is_postgres_database_url(database_url):
        raise RuntimeError("ARGUS_DATABASE_URL must be a PostgreSQL DSN")
    if psycopg is None or psycopg_dict_row is None:
        raise RuntimeError("psycopg is required when ARGUS_DATABASE_URL points to PostgreSQL")

    delay_s = 0.5
    last_error: Optional[Exception] = None
    for attempt in range(1, 11):
        try:
            return psycopg.connect(
                database_url,
                row_factory=psycopg_dict_row,
                connect_timeout=5,
            )
        except Exception as exc:
            last_error = exc
            if attempt >= 10:
                break
            time.sleep(delay_s)
            delay_s = min(delay_s * 1.5, 5.0)
    raise RuntimeError(f"Failed to connect to PostgreSQL: {last_error}") from last_error


def _usage_int(value: Any) -> int:
    try:
        parsed = int(value)
    except Exception:
        return 0
    return parsed if parsed > 0 else 0


def _usage_float(value: Any) -> Optional[float]:
    try:
        parsed = float(value)
    except Exception:
        return None
    if parsed < 0:
        return None
    return parsed


def _normalize_recorded_openai_usage(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        return {}

    # Streaming capture already emits a flattened usage snapshot. Re-running the
    # raw Responses parser on that shape drops token counts and responseId.
    if any(key in payload for key in ("responseId", "inputTokens", "outputTokens", "reasoningTokens", "totalTokens")):
        input_tokens = _usage_int(payload.get("inputTokens"))
        output_tokens = _usage_int(payload.get("outputTokens"))
        reasoning_tokens = _usage_int(payload.get("reasoningTokens"))
        total_tokens = _usage_int(payload.get("totalTokens"))
        if total_tokens <= 0 and (input_tokens > 0 or output_tokens > 0):
            total_tokens = max(0, input_tokens + output_tokens)
        status = str(payload.get("status") or "").strip().lower() or None
        error = str(payload.get("error") or "").strip() or None
        return {
            "responseId": str(payload.get("responseId") or "").strip() or None,
            "model": str(payload.get("model") or "").strip() or None,
            "status": status,
            "error": error,
            "inputTokens": input_tokens,
            "outputTokens": output_tokens,
            "reasoningTokens": reasoning_tokens,
            "totalTokens": total_tokens,
        }

    return _extract_openai_usage(payload)


def _extract_openai_usage(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        return {}

    root = payload
    response_obj = payload.get("response") if isinstance(payload.get("response"), dict) else payload
    usage_obj = (
        response_obj.get("usage")
        if isinstance(response_obj, dict) and isinstance(response_obj.get("usage"), dict)
        else {}
    )
    output_details = (
        usage_obj.get("output_tokens_details")
        if isinstance(usage_obj, dict) and isinstance(usage_obj.get("output_tokens_details"), dict)
        else {}
    )

    input_tokens = _usage_int(usage_obj.get("input_tokens") if isinstance(usage_obj, dict) else None)
    if input_tokens <= 0:
        input_tokens = _usage_int(usage_obj.get("prompt_tokens") if isinstance(usage_obj, dict) else None)

    output_tokens = _usage_int(usage_obj.get("output_tokens") if isinstance(usage_obj, dict) else None)
    if output_tokens <= 0:
        output_tokens = _usage_int(usage_obj.get("completion_tokens") if isinstance(usage_obj, dict) else None)

    reasoning_tokens = _usage_int(output_details.get("reasoning_tokens") if isinstance(output_details, dict) else None)
    if reasoning_tokens <= 0:
        reasoning_tokens = _usage_int(usage_obj.get("reasoning_tokens") if isinstance(usage_obj, dict) else None)

    total_tokens = _usage_int(usage_obj.get("total_tokens") if isinstance(usage_obj, dict) else None)
    if total_tokens <= 0 and (input_tokens > 0 or output_tokens > 0):
        total_tokens = max(0, input_tokens + output_tokens)

    status = ""
    if isinstance(response_obj, dict):
        status = str(response_obj.get("status") or "").strip().lower()
    if not status:
        event_type = str(root.get("type") or "").strip().lower()
        if event_type == "response.failed":
            status = "failed"
        elif event_type == "response.completed":
            status = "completed"

    error = ""
    for candidate in (
        response_obj.get("error") if isinstance(response_obj, dict) else None,
        root.get("error"),
    ):
        if isinstance(candidate, dict):
            message = candidate.get("message")
            if isinstance(message, str) and message.strip():
                error = message.strip()
                break
        elif isinstance(candidate, str) and candidate.strip():
            error = candidate.strip()
            break

    return {
        "responseId": str(
            (response_obj.get("id") if isinstance(response_obj, dict) else None) or root.get("id") or ""
        ).strip()
        or None,
        "model": str(
            (response_obj.get("model") if isinstance(response_obj, dict) else None) or root.get("model") or ""
        ).strip()
        or None,
        "status": status or None,
        "error": error or None,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "reasoningTokens": reasoning_tokens,
        "totalTokens": total_tokens,
    }


class ResponsesStreamUsageCapture:
    def __init__(self) -> None:
        self._decoder = codecs.getincrementaldecoder("utf-8")()
        self._buffer = ""
        self._current_data_lines: list[str] = []
        self._snapshot: dict[str, Any] = {}

    def feed(self, chunk: bytes) -> None:
        if not chunk:
            return
        self._buffer += self._decoder.decode(chunk)
        self._drain_lines()

    def finish(self) -> None:
        try:
            self._buffer += self._decoder.decode(b"", final=True)
        except Exception:
            pass
        self._drain_lines(flush_final=True)

    def snapshot(self) -> dict[str, Any]:
        return dict(self._snapshot)

    def _drain_lines(self, *, flush_final: bool = False) -> None:
        while True:
            newline_idx = self._buffer.find("\n")
            if newline_idx < 0:
                break
            line = self._buffer[:newline_idx]
            self._buffer = self._buffer[newline_idx + 1 :]
            self._consume_line(line.rstrip("\r"))
        if flush_final:
            tail = self._buffer.rstrip("\r")
            self._buffer = ""
            if tail:
                self._consume_line(tail)
            self._flush_event()

    def _consume_line(self, line: str) -> None:
        if line == "":
            self._flush_event()
            return
        if line.startswith(":"):
            return
        if line.startswith("data:"):
            self._current_data_lines.append(line[5:].lstrip())

    def _flush_event(self) -> None:
        if not self._current_data_lines:
            return
        raw = "\n".join(self._current_data_lines).strip()
        self._current_data_lines = []
        if not raw or raw == "[DONE]":
            return
        try:
            payload = json.loads(raw)
        except Exception:
            return
        extracted = _extract_openai_usage(payload)
        if not extracted:
            return
        for key, value in extracted.items():
            if value in (None, "", 0):
                continue
            self._snapshot[key] = value


class _SQLiteUsageLedgerStore:
    def __init__(self, db_path: Path) -> None:
        self._path = db_path
        self._lock = threading.Lock()
        self._initialized = False

    def initialize(self) -> None:
        with self._lock:
            if self._initialized:
                return
            self._path.parent.mkdir(parents=True, exist_ok=True)
            with self._connect() as conn:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS usage_events (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        created_at_ms INTEGER NOT NULL,
                        session_id TEXT,
                        agent_id TEXT,
                        owner_user_id INTEGER,
                        channel_id TEXT,
                        channel_name TEXT,
                        model TEXT,
                        requested_model TEXT,
                        provider TEXT,
                        upstream_url TEXT,
                        response_id TEXT,
                        status TEXT,
                        error TEXT,
                        request_stream INTEGER NOT NULL DEFAULT 0,
                        input_tokens INTEGER NOT NULL DEFAULT 0,
                        output_tokens INTEGER NOT NULL DEFAULT 0,
                        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                        total_tokens INTEGER NOT NULL DEFAULT 0,
                        estimated_cost_usd REAL
                    );
                    CREATE INDEX IF NOT EXISTS idx_usage_events_created_at_ms
                        ON usage_events(created_at_ms DESC);
                    CREATE INDEX IF NOT EXISTS idx_usage_events_owner_user_id_created_at
                        ON usage_events(owner_user_id, created_at_ms DESC);
                    CREATE INDEX IF NOT EXISTS idx_usage_events_agent_id_created_at
                        ON usage_events(agent_id, created_at_ms DESC);
                    CREATE INDEX IF NOT EXISTS idx_usage_events_session_id_created_at
                        ON usage_events(session_id, created_at_ms DESC);
                    CREATE INDEX IF NOT EXISTS idx_usage_events_channel_id_created_at
                        ON usage_events(channel_id, created_at_ms DESC);
                    """
                )
            self._initialized = True

    def record(self, event: dict[str, Any]) -> None:
        self.initialize()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO usage_events (
                    created_at_ms,
                    session_id,
                    agent_id,
                    owner_user_id,
                    channel_id,
                    channel_name,
                    model,
                    requested_model,
                    provider,
                    upstream_url,
                    response_id,
                    status,
                    error,
                    request_stream,
                    input_tokens,
                    output_tokens,
                    reasoning_tokens,
                    total_tokens,
                    estimated_cost_usd
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    _usage_int(event.get("createdAtMs")) or _now_ms(),
                    str(event.get("sessionId") or "").strip() or None,
                    str(event.get("agentId") or "").strip() or None,
                    _usage_int(event.get("ownerUserId")) or None,
                    str(event.get("channelId") or "").strip() or None,
                    str(event.get("channelName") or "").strip() or None,
                    str(event.get("model") or "").strip() or None,
                    str(event.get("requestedModel") or "").strip() or None,
                    str(event.get("provider") or "").strip() or None,
                    str(event.get("upstreamUrl") or "").strip() or None,
                    str(event.get("responseId") or "").strip() or None,
                    str(event.get("status") or "").strip() or None,
                    str(event.get("error") or "").strip() or None,
                    1 if bool(event.get("requestStream")) else 0,
                    _usage_int(event.get("inputTokens")),
                    _usage_int(event.get("outputTokens")),
                    _usage_int(event.get("reasoningTokens")),
                    _usage_int(event.get("totalTokens")),
                    _usage_float(event.get("estimatedCostUsd")),
                ),
            )

    def monthly_tokens(self, owner_user_id: int, since_ms: int) -> int:
        self.initialize()
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COALESCE(SUM(total_tokens), 0) AS tokens FROM usage_events "
                "WHERE owner_user_id = ? AND created_at_ms >= ?",
                (owner_user_id, since_ms),
            ).fetchone()
        return int(row["tokens"])

    @contextmanager
    def _connect(self):
        conn = sqlite3.connect(str(self._path), timeout=30.0)
        try:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            with conn:
                yield conn
        finally:
            conn.close()

    def summarize(
        self,
        *,
        owner_user_id: Optional[int] = None,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        channel_id: Optional[str] = None,
        since_ms: Optional[int] = None,
    ) -> dict[str, Any]:
        self.initialize()
        where, args = self._build_filters(
            owner_user_id=owner_user_id,
            agent_id=agent_id,
            session_id=session_id,
            channel_id=channel_id,
            since_ms=since_ms,
        )
        query = f"""
            SELECT
                COUNT(*) AS request_count,
                SUM(CASE WHEN error IS NULL OR error = '' THEN 1 ELSE 0 END) AS ok_count,
                SUM(CASE WHEN error IS NOT NULL AND error != '' THEN 1 ELSE 0 END) AS error_count,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
                MIN(created_at_ms) AS first_at_ms,
                MAX(created_at_ms) AS last_at_ms
            FROM usage_events
            {where}
        """
        with self._connect() as conn:
            row = conn.execute(query, args).fetchone()
        if row is None:
            return self._empty_summary()
        return {
            "requestCount": _usage_int(row["request_count"]),
            "okCount": _usage_int(row["ok_count"]),
            "errorCount": _usage_int(row["error_count"]),
            "inputTokens": _usage_int(row["input_tokens"]),
            "outputTokens": _usage_int(row["output_tokens"]),
            "reasoningTokens": _usage_int(row["reasoning_tokens"]),
            "totalTokens": _usage_int(row["total_tokens"]),
            "estimatedCostUsd": _usage_float(row["estimated_cost_usd"]) or 0.0,
            "firstAtMs": _usage_int(row["first_at_ms"]) or None,
            "lastAtMs": _usage_int(row["last_at_ms"]) or None,
        }

    def list_events(
        self,
        *,
        owner_user_id: Optional[int] = None,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        channel_id: Optional[str] = None,
        since_ms: Optional[int] = None,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        self.initialize()
        clamped_limit = max(1, min(int(limit or 100), 500))
        where, args = self._build_filters(
            owner_user_id=owner_user_id,
            agent_id=agent_id,
            session_id=session_id,
            channel_id=channel_id,
            since_ms=since_ms,
        )
        query = f"""
            SELECT
                created_at_ms,
                session_id,
                agent_id,
                owner_user_id,
                channel_id,
                channel_name,
                model,
                requested_model,
                provider,
                upstream_url,
                response_id,
                status,
                error,
                request_stream,
                input_tokens,
                output_tokens,
                reasoning_tokens,
                total_tokens,
                estimated_cost_usd
            FROM usage_events
            {where}
            ORDER BY created_at_ms DESC, id DESC
            LIMIT ?
        """
        with self._connect() as conn:
            rows = conn.execute(query, [*args, clamped_limit]).fetchall()
        return [self._row_to_event(row) for row in rows]

    def summarize_by_user(self, *, since_ms: Optional[int] = None) -> dict[int, dict[str, Any]]:
        self.initialize()
        where = "WHERE owner_user_id IS NOT NULL"
        args: list[Any] = []
        if since_ms is not None and since_ms > 0:
            where += " AND created_at_ms >= ?"
            args.append(int(since_ms))
        query = f"""
            SELECT
                owner_user_id,
                COUNT(*) AS request_count,
                SUM(CASE WHEN error IS NULL OR error = '' THEN 1 ELSE 0 END) AS ok_count,
                SUM(CASE WHEN error IS NOT NULL AND error != '' THEN 1 ELSE 0 END) AS error_count,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
                MAX(created_at_ms) AS last_at_ms
            FROM usage_events
            {where}
            GROUP BY owner_user_id
        """
        with self._connect() as conn:
            rows = conn.execute(query, args).fetchall()
        out: dict[int, dict[str, Any]] = {}
        for row in rows:
            user_id = _usage_int(row["owner_user_id"])
            if user_id <= 0:
                continue
            out[user_id] = {
                "requestCount": _usage_int(row["request_count"]),
                "okCount": _usage_int(row["ok_count"]),
                "errorCount": _usage_int(row["error_count"]),
                "inputTokens": _usage_int(row["input_tokens"]),
                "outputTokens": _usage_int(row["output_tokens"]),
                "reasoningTokens": _usage_int(row["reasoning_tokens"]),
                "totalTokens": _usage_int(row["total_tokens"]),
                "estimatedCostUsd": _usage_float(row["estimated_cost_usd"]) or 0.0,
                "lastAtMs": _usage_int(row["last_at_ms"]) or None,
            }
        return out

    def _empty_summary(self) -> dict[str, Any]:
        return {
            "requestCount": 0,
            "okCount": 0,
            "errorCount": 0,
            "inputTokens": 0,
            "outputTokens": 0,
            "reasoningTokens": 0,
            "totalTokens": 0,
            "estimatedCostUsd": 0.0,
            "firstAtMs": None,
            "lastAtMs": None,
        }

    def _row_to_event(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "createdAtMs": _usage_int(row["created_at_ms"]),
            "sessionId": str(row["session_id"] or "").strip() or None,
            "agentId": str(row["agent_id"] or "").strip() or None,
            "ownerUserId": _usage_int(row["owner_user_id"]) or None,
            "channelId": str(row["channel_id"] or "").strip() or None,
            "channelName": str(row["channel_name"] or "").strip() or None,
            "model": str(row["model"] or "").strip() or None,
            "requestedModel": str(row["requested_model"] or "").strip() or None,
            "provider": str(row["provider"] or "").strip() or None,
            "upstreamUrl": str(row["upstream_url"] or "").strip() or None,
            "responseId": str(row["response_id"] or "").strip() or None,
            "status": str(row["status"] or "").strip() or None,
            "error": str(row["error"] or "").strip() or None,
            "requestStream": bool(row["request_stream"]),
            "inputTokens": _usage_int(row["input_tokens"]),
            "outputTokens": _usage_int(row["output_tokens"]),
            "reasoningTokens": _usage_int(row["reasoning_tokens"]),
            "totalTokens": _usage_int(row["total_tokens"]),
            "estimatedCostUsd": _usage_float(row["estimated_cost_usd"]),
        }

    def _build_filters(
        self,
        *,
        owner_user_id: Optional[int] = None,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        channel_id: Optional[str] = None,
        since_ms: Optional[int] = None,
    ) -> tuple[str, list[Any]]:
        clauses: list[str] = []
        args: list[Any] = []
        if isinstance(owner_user_id, int) and owner_user_id > 0:
            clauses.append("owner_user_id = ?")
            args.append(owner_user_id)
        if isinstance(agent_id, str) and agent_id.strip():
            clauses.append("agent_id = ?")
            args.append(agent_id.strip())
        if isinstance(session_id, str) and session_id.strip():
            clauses.append("session_id = ?")
            args.append(session_id.strip())
        if isinstance(channel_id, str) and channel_id.strip():
            clauses.append("channel_id = ?")
            args.append(channel_id.strip())
        if isinstance(since_ms, int) and since_ms > 0:
            clauses.append("created_at_ms >= ?")
            args.append(since_ms)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        return where, args


class _PostgresUsageLedgerStore:
    def __init__(self, database_url: str, *, sqlite_usage_path: Optional[Path]) -> None:
        self._database_url = database_url
        self._sqlite_usage_path = sqlite_usage_path
        self._lock = threading.Lock()
        self._initialized = False

    def initialize(self) -> None:
        with self._lock:
            if self._initialized:
                return
            with self._connect() as conn:
                self._initialize_schema(conn)
                if self._count_events(conn) == 0:
                    imported = self._migrate_from_sqlite(conn)
                    if imported > 0 and self._sqlite_usage_path is not None:
                        log.info(
                            "Migrated %d usage events into PostgreSQL from %s",
                            imported,
                            str(self._sqlite_usage_path),
                        )
            self._initialized = True

    def record(self, event: dict[str, Any]) -> None:
        self.initialize()
        with self._connect() as conn:
            with conn:
                conn.execute(
                    """
                    INSERT INTO usage_events (
                        created_at_ms,
                        session_id,
                        agent_id,
                        owner_user_id,
                        channel_id,
                        channel_name,
                        model,
                        requested_model,
                        provider,
                        upstream_url,
                        response_id,
                        status,
                        error,
                        request_stream,
                        input_tokens,
                        output_tokens,
                        reasoning_tokens,
                        total_tokens,
                        estimated_cost_usd
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        _usage_int(event.get("createdAtMs")) or _now_ms(),
                        str(event.get("sessionId") or "").strip() or None,
                        str(event.get("agentId") or "").strip() or None,
                        _usage_int(event.get("ownerUserId")) or None,
                        str(event.get("channelId") or "").strip() or None,
                        str(event.get("channelName") or "").strip() or None,
                        str(event.get("model") or "").strip() or None,
                        str(event.get("requestedModel") or "").strip() or None,
                        str(event.get("provider") or "").strip() or None,
                        str(event.get("upstreamUrl") or "").strip() or None,
                        str(event.get("responseId") or "").strip() or None,
                        str(event.get("status") or "").strip() or None,
                        str(event.get("error") or "").strip() or None,
                        bool(event.get("requestStream")),
                        _usage_int(event.get("inputTokens")),
                        _usage_int(event.get("outputTokens")),
                        _usage_int(event.get("reasoningTokens")),
                        _usage_int(event.get("totalTokens")),
                        _usage_float(event.get("estimatedCostUsd")),
                    ),
                )

    def monthly_tokens(self, owner_user_id: int, since_ms: int) -> int:
        self.initialize()
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COALESCE(SUM(total_tokens), 0) AS tokens FROM usage_events "
                "WHERE owner_user_id = %s AND created_at_ms >= %s",
                (owner_user_id, since_ms),
            ).fetchone()
        return int(row["tokens"])

    def _initialize_schema(self, conn) -> None:
        if self._initialized:
            return
        for statement in (
            """
            CREATE TABLE IF NOT EXISTS usage_events (
                id BIGSERIAL PRIMARY KEY,
                created_at_ms BIGINT NOT NULL,
                session_id TEXT,
                agent_id TEXT,
                owner_user_id BIGINT,
                channel_id TEXT,
                channel_name TEXT,
                model TEXT,
                requested_model TEXT,
                provider TEXT,
                upstream_url TEXT,
                response_id TEXT,
                status TEXT,
                error TEXT,
                request_stream BOOLEAN NOT NULL DEFAULT FALSE,
                input_tokens BIGINT NOT NULL DEFAULT 0,
                output_tokens BIGINT NOT NULL DEFAULT 0,
                reasoning_tokens BIGINT NOT NULL DEFAULT 0,
                total_tokens BIGINT NOT NULL DEFAULT 0,
                estimated_cost_usd DOUBLE PRECISION
            )
            """,
            "CREATE INDEX IF NOT EXISTS idx_usage_events_created_at_ms ON usage_events(created_at_ms DESC)",
            "CREATE INDEX IF NOT EXISTS idx_usage_events_owner_user_id_created_at ON usage_events(owner_user_id, created_at_ms DESC)",
            "CREATE INDEX IF NOT EXISTS idx_usage_events_agent_id_created_at ON usage_events(agent_id, created_at_ms DESC)",
            "CREATE INDEX IF NOT EXISTS idx_usage_events_session_id_created_at ON usage_events(session_id, created_at_ms DESC)",
            "CREATE INDEX IF NOT EXISTS idx_usage_events_channel_id_created_at ON usage_events(channel_id, created_at_ms DESC)",
        ):
            conn.execute(statement)

    def _count_events(self, conn) -> int:
        row = conn.execute("SELECT COUNT(*) AS count FROM usage_events").fetchone()
        if row is None:
            return 0
        return _usage_int(row["count"])

    def _migrate_from_sqlite(self, conn) -> int:
        rows = self._load_usage_events_from_sqlite()
        if not rows:
            return 0
        with conn:
            with conn.cursor() as cur:
                cur.executemany(
                    """
                    INSERT INTO usage_events (
                        created_at_ms,
                        session_id,
                        agent_id,
                        owner_user_id,
                        channel_id,
                        channel_name,
                        model,
                        requested_model,
                        provider,
                        upstream_url,
                        response_id,
                        status,
                        error,
                        request_stream,
                        input_tokens,
                        output_tokens,
                        reasoning_tokens,
                        total_tokens,
                        estimated_cost_usd
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    [
                        (
                            _usage_int(row.get("createdAtMs")) or _now_ms(),
                            row.get("sessionId"),
                            row.get("agentId"),
                            _usage_int(row.get("ownerUserId")) or None,
                            row.get("channelId"),
                            row.get("channelName"),
                            row.get("model"),
                            row.get("requestedModel"),
                            row.get("provider"),
                            row.get("upstreamUrl"),
                            row.get("responseId"),
                            row.get("status"),
                            row.get("error"),
                            bool(row.get("requestStream")),
                            _usage_int(row.get("inputTokens")),
                            _usage_int(row.get("outputTokens")),
                            _usage_int(row.get("reasoningTokens")),
                            _usage_int(row.get("totalTokens")),
                            _usage_float(row.get("estimatedCostUsd")),
                        )
                        for row in rows
                    ],
                )
        return len(rows)

    def _load_usage_events_from_sqlite(self) -> list[dict[str, Any]]:
        path = self._sqlite_usage_path
        if path is None or not path.exists():
            return []
        try:
            conn = sqlite3.connect(str(path), timeout=30.0)
            conn.row_factory = sqlite3.Row
            try:
                rows = conn.execute(
                    """
                    SELECT
                        created_at_ms,
                        session_id,
                        agent_id,
                        owner_user_id,
                        channel_id,
                        channel_name,
                        model,
                        requested_model,
                        provider,
                        upstream_url,
                        response_id,
                        status,
                        error,
                        request_stream,
                        input_tokens,
                        output_tokens,
                        reasoning_tokens,
                        total_tokens,
                        estimated_cost_usd
                    FROM usage_events
                    ORDER BY id ASC
                    """
                ).fetchall()
            finally:
                conn.close()
        except Exception:
            log.exception("Failed to read sqlite usage ledger from %s", str(path))
            return []
        return [self._row_to_event(row) for row in rows]

    def _row_to_event(self, row: Any) -> dict[str, Any]:
        return {
            "createdAtMs": _usage_int(row["created_at_ms"]),
            "sessionId": str(row["session_id"] or "").strip() or None,
            "agentId": str(row["agent_id"] or "").strip() or None,
            "ownerUserId": _usage_int(row["owner_user_id"]) or None,
            "channelId": str(row["channel_id"] or "").strip() or None,
            "channelName": str(row["channel_name"] or "").strip() or None,
            "model": str(row["model"] or "").strip() or None,
            "requestedModel": str(row["requested_model"] or "").strip() or None,
            "provider": str(row["provider"] or "").strip() or None,
            "upstreamUrl": str(row["upstream_url"] or "").strip() or None,
            "responseId": str(row["response_id"] or "").strip() or None,
            "status": str(row["status"] or "").strip() or None,
            "error": str(row["error"] or "").strip() or None,
            "requestStream": bool(row["request_stream"]),
            "inputTokens": _usage_int(row["input_tokens"]),
            "outputTokens": _usage_int(row["output_tokens"]),
            "reasoningTokens": _usage_int(row["reasoning_tokens"]),
            "totalTokens": _usage_int(row["total_tokens"]),
            "estimatedCostUsd": _usage_float(row["estimated_cost_usd"]),
        }

    def _connect(self):
        return _connect_postgres(self._database_url)

    def summarize(
        self,
        *,
        owner_user_id: Optional[int] = None,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        channel_id: Optional[str] = None,
        since_ms: Optional[int] = None,
    ) -> dict[str, Any]:
        self.initialize()
        where, args = self._build_filters(
            owner_user_id=owner_user_id,
            agent_id=agent_id,
            session_id=session_id,
            channel_id=channel_id,
            since_ms=since_ms,
        )
        query = f"""
            SELECT
                COUNT(*) AS request_count,
                SUM(CASE WHEN error IS NULL OR error = '' THEN 1 ELSE 0 END) AS ok_count,
                SUM(CASE WHEN error IS NOT NULL AND error != '' THEN 1 ELSE 0 END) AS error_count,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
                MIN(created_at_ms) AS first_at_ms,
                MAX(created_at_ms) AS last_at_ms
            FROM usage_events
            {where}
        """
        with self._connect() as conn:
            row = conn.execute(query, args).fetchone()
        if row is None:
            return self._empty_summary()
        return {
            "requestCount": _usage_int(row["request_count"]),
            "okCount": _usage_int(row["ok_count"]),
            "errorCount": _usage_int(row["error_count"]),
            "inputTokens": _usage_int(row["input_tokens"]),
            "outputTokens": _usage_int(row["output_tokens"]),
            "reasoningTokens": _usage_int(row["reasoning_tokens"]),
            "totalTokens": _usage_int(row["total_tokens"]),
            "estimatedCostUsd": _usage_float(row["estimated_cost_usd"]) or 0.0,
            "firstAtMs": _usage_int(row["first_at_ms"]) or None,
            "lastAtMs": _usage_int(row["last_at_ms"]) or None,
        }

    def list_events(
        self,
        *,
        owner_user_id: Optional[int] = None,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        channel_id: Optional[str] = None,
        since_ms: Optional[int] = None,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        self.initialize()
        clamped_limit = max(1, min(int(limit or 100), 500))
        where, args = self._build_filters(
            owner_user_id=owner_user_id,
            agent_id=agent_id,
            session_id=session_id,
            channel_id=channel_id,
            since_ms=since_ms,
        )
        query = f"""
            SELECT
                created_at_ms,
                session_id,
                agent_id,
                owner_user_id,
                channel_id,
                channel_name,
                model,
                requested_model,
                provider,
                upstream_url,
                response_id,
                status,
                error,
                request_stream,
                input_tokens,
                output_tokens,
                reasoning_tokens,
                total_tokens,
                estimated_cost_usd
            FROM usage_events
            {where}
            ORDER BY created_at_ms DESC, id DESC
            LIMIT %s
        """
        with self._connect() as conn:
            rows = conn.execute(query, [*args, clamped_limit]).fetchall()
        return [self._row_to_event(row) for row in rows]

    def summarize_by_user(self, *, since_ms: Optional[int] = None) -> dict[int, dict[str, Any]]:
        self.initialize()
        where = "WHERE owner_user_id IS NOT NULL"
        args: list[Any] = []
        if since_ms is not None and since_ms > 0:
            where += " AND created_at_ms >= %s"
            args.append(int(since_ms))
        query = f"""
            SELECT
                owner_user_id,
                COUNT(*) AS request_count,
                SUM(CASE WHEN error IS NULL OR error = '' THEN 1 ELSE 0 END) AS ok_count,
                SUM(CASE WHEN error IS NOT NULL AND error != '' THEN 1 ELSE 0 END) AS error_count,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
                MAX(created_at_ms) AS last_at_ms
            FROM usage_events
            {where}
            GROUP BY owner_user_id
        """
        with self._connect() as conn:
            rows = conn.execute(query, args).fetchall()
        out: dict[int, dict[str, Any]] = {}
        for row in rows:
            user_id = _usage_int(row["owner_user_id"])
            if user_id <= 0:
                continue
            out[user_id] = {
                "requestCount": _usage_int(row["request_count"]),
                "okCount": _usage_int(row["ok_count"]),
                "errorCount": _usage_int(row["error_count"]),
                "inputTokens": _usage_int(row["input_tokens"]),
                "outputTokens": _usage_int(row["output_tokens"]),
                "reasoningTokens": _usage_int(row["reasoning_tokens"]),
                "totalTokens": _usage_int(row["total_tokens"]),
                "estimatedCostUsd": _usage_float(row["estimated_cost_usd"]) or 0.0,
                "lastAtMs": _usage_int(row["last_at_ms"]) or None,
            }
        return out

    def _empty_summary(self) -> dict[str, Any]:
        return {
            "requestCount": 0,
            "okCount": 0,
            "errorCount": 0,
            "inputTokens": 0,
            "outputTokens": 0,
            "reasoningTokens": 0,
            "totalTokens": 0,
            "estimatedCostUsd": 0.0,
            "firstAtMs": None,
            "lastAtMs": None,
        }

    def _build_filters(
        self,
        *,
        owner_user_id: Optional[int] = None,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        channel_id: Optional[str] = None,
        since_ms: Optional[int] = None,
    ) -> tuple[str, list[Any]]:
        clauses: list[str] = []
        args: list[Any] = []
        if isinstance(owner_user_id, int) and owner_user_id > 0:
            clauses.append("owner_user_id = %s")
            args.append(owner_user_id)
        if isinstance(agent_id, str) and agent_id.strip():
            clauses.append("agent_id = %s")
            args.append(agent_id.strip())
        if isinstance(session_id, str) and session_id.strip():
            clauses.append("session_id = %s")
            args.append(session_id.strip())
        if isinstance(channel_id, str) and channel_id.strip():
            clauses.append("channel_id = %s")
            args.append(channel_id.strip())
        if isinstance(since_ms, int) and since_ms > 0:
            clauses.append("created_at_ms >= %s")
            args.append(since_ms)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        return where, args


class UsageLedgerStore:
    def __init__(self, db_path: Path, *, database_url: Optional[str] = None) -> None:
        normalized_database_url = _normalized_database_url(database_url)
        if normalized_database_url is not None and not _is_postgres_database_url(normalized_database_url):
            raise RuntimeError("ARGUS_DATABASE_URL currently only supports PostgreSQL DSNs")
        self._backend: Any
        if normalized_database_url:
            self._backend = _PostgresUsageLedgerStore(
                normalized_database_url,
                sqlite_usage_path=db_path,
            )
        else:
            self._backend = _SQLiteUsageLedgerStore(db_path)

    def initialize(self) -> None:
        self._backend.initialize()

    def record(self, event: dict[str, Any]) -> None:
        self._backend.record(event)

    def monthly_tokens(self, owner_user_id: int, since_ms: int) -> int:
        # Switching to an empty local ledger on a database outage can
        # silently bypass the user's monthly limit.
        return self._backend.monthly_tokens(owner_user_id, since_ms)

    def summarize(self, **filters):
        return self._backend.summarize(**filters)

    def list_events(self, **filters):
        return self._backend.list_events(**filters)

    def summarize_by_user(self, *, since_ms=None):
        return self._backend.summarize_by_user(since_ms=since_ms)


def _fugue_drain_started_sync() -> bool:
    # Local sidecar facts only; never call the control plane or initiate drain.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open("http://127.0.0.1:19090/metrics", timeout=1) as response:
            metrics = response.read(64 * 1024).decode("utf-8")
        for line in metrics.splitlines():
            if line.startswith("fugue_app_drain_prestop_requests_total "):
                return float(line.split()[1]) > 0
    except (OSError, ValueError):
        pass
    return False


def _developer_max_api_keys() -> Optional[int]:
    return _env_optional_int_any(["ARGUS_USER_MAX_API_KEYS", "ARGUS_DEVELOPER_MAX_API_KEYS"], default=10, minimum=1)


def _developer_api_key_ttl_days() -> Optional[int]:
    value = _env_optional_int("ARGUS_DEVELOPER_API_KEY_TTL_DAYS", default=0, minimum=0)
    if value is None or value <= 0:
        return None
    return value


def _issue_developer_api_key_token() -> tuple[str, str, Optional[int]]:
    key_id = uuid.uuid4().hex[:16]
    secret = _b64url_no_pad(secrets.token_bytes(24))
    token = f"{DEVELOPER_API_KEY_TOKEN_PREFIX}.{key_id}.{secret}"
    ttl_days = _developer_api_key_ttl_days()
    expires_at_ms = _now_ms() + ttl_days * 24 * 60 * 60 * 1000 if isinstance(ttl_days, int) and ttl_days > 0 else None
    return key_id, token, expires_at_ms


def _new_custom_channel_id() -> str:
    return f"ch-{uuid.uuid4().hex[:12]}"


def _normalize_telegram_bot_token(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    value = str(raw).strip()
    if not value:
        return None
    if value[:1] in ("'", '"') and value.endswith(value[0]):
        value = value[1:-1].strip()
    if len(value) > TELEGRAM_BOT_TOKEN_MAX_LEN:
        return None
    if ":" not in value:
        return None
    left, right = value.split(":", 1)
    if not left or not right:
        return None
    return value


class SessionManager:
    """User access, model routing and explicitly requested session operations."""

    def __init__(self, state_store: SessionStore):
        self._store = state_store
        self._draining = False
        self._drain_finishing = False
        self.zerozero_pending: dict[int, tuple[zerozero.Consent, Optional[PersistedUserChannelState]]] = {}
        self._deletions = {}
        # Database commits use the event loop's default executor. A slow
        # provider must not queue those writes behind an entire delete batch.
        self._deletion_io = ThreadPoolExecutor(max_workers=4, thread_name_prefix="fugue-delete")
        self._drain_task = None
        self._active_work = 0

    async def start(self):
        state = await self._store.load()
        for sid, record in state.sessions.items():
            if record.provisioning:
                # An interrupted import cannot be adopted or deleted by name.
                log.warning("Unconfirmed session provisioning %s requires review", sid)
            elif record.deleting and sid not in state.blocked:
                self._schedule_deletion(sid)
        if os.getenv("KUBERNETES_SERVICE_HOST"):
            self._drain_task = asyncio.create_task(self._fugue_drain_loop())

    async def stop(self):
        if self._drain_task:
            self._drain_task.cancel()
            await asyncio.gather(self._drain_task, return_exceptions=True)
        # Finish in-flight requests on graceful shutdown. Pinned jobs survive a restart.
        if self._deletions:
            await asyncio.gather(*tuple(self._deletions.values()), return_exceptions=True)
        self._deletion_io.shutdown(wait=False)

    def get_workspace_host_path_for_session(self, session_id: str):
        record = self._store.state.sessions.get(session_id)
        if record and record.managed and record.binding.get("workspacePath"):
            return record.binding["workspacePath"]
        agent = self.get_agent_for_session(session_id)
        return agent.workspace_host_path if agent else None

    def _next_console_user_id_from_state(self, st):
        reserved = set(st.user_channels) | set(st.user_limits) | set(st.console_users)
        reserved.update(str(a.owner_user_id) for a in st.agents.values())
        reserved.update(str(s.owner_user_id) for s in st.sessions.values())
        reserved.update(str(s.user_id) for s in st.console_sessions.values())
        # Do not recycle a formerly linked external ID.
        while True:
            value = secrets.randbelow(2**52 - 1) + 1
            if str(value) not in reserved:
                return value

    def session_deletion_pending(self, session_id: str) -> bool:
        st = self._store.state
        record = st.sessions.get(session_id)
        return session_id in st.blocked or bool(record and record.deleting)

    async def reserve_session(self, sid, user_id):
        def quota(state):
            limits = state.user_limits.get(str(user_id)) or PersistedUserLimits()
            return limits.max_agents or _developer_max_managed_sessions()

        # Local ownership is an upper bound. Only consult Fugue when historical
        # bindings could cause a refusal, and never hold the store lock over I/O.
        before = self._store.state
        missing = set()
        if user_id:
            owned = self.list_session_ids_for_user(user_id=user_id)
            limit = quota(before)
            if limit and len(owned) >= limit:
                present = {row["sessionId"] for row in await _list_managed_sessions()}
                missing = set(owned) - present

        def reserve(state):
            if sid in state.sessions or sid in state.blocked or self.get_agent_for_session(sid):
                raise ValueError("Session already exists")
            if user_id:
                # Keep reservations and any bindings added or changed during discovery.
                limit = quota(state)
                used = 0
                for key in self.list_session_ids_for_user(user_id=user_id):
                    record = state.sessions.get(key)
                    if key in missing and record == before.sessions.get(key) and not (record and record.provisioning):
                        continue
                    used += 1
                if limit and used >= limit:
                    raise PermissionError("Managed session quota exceeded")
            mirror = _resolve_workspace_mirror_root_for_session(sid)
            if mirror is not None and (mirror.exists() or mirror.is_symlink()):
                raise ValueError("Session workspace already exists")
            state.sessions[sid] = SessionRecord(owner_user_id=user_id, binding={"kind": "fugue"}, provisioning=True)

        await self._store.update(reserve)

    async def release_reservation(self, sid: str) -> None:
        # A failed preflight must not permanently consume the owner's quota.
        # A real application binding is retained even if waiting for it fails.
        def release(state):
            row = state.sessions.get(sid)
            if row and row.provisioning and not row.runtime_app_id and not row.deletion_app_ids:
                del state.sessions[sid]

        await self._store.update(release)

    async def bind_runtime(self, sid, app_id):
        def bind(state):
            existing = state.sessions.get(sid) or SessionRecord()
            if existing.runtime_app_id and existing.runtime_app_id != app_id:
                raise ValueError("Unexpected Fugue application")
            state.sessions[sid] = replace(existing, runtime_app_id=app_id, provisioning=False)

        await self._store.update(bind)

    def _schedule_deletion(self, session_id):
        if session_id in self._deletions or session_id in self._store.state.blocked:
            return

        async def cleanup():
            async with await _session_provision_lock(session_id):
                record = self._store.state.sessions.get(session_id)
                if record and record.deleting:
                    await self._finish_session_deletion(session_id, record.deletion_app_ids)

        task = asyncio.create_task(cleanup())
        self._deletions[session_id] = task

        def done(job):
            self._deletions.pop(session_id, None)
            if not job.cancelled() and job.exception():
                log.error("Session cleanup interrupted for %s", session_id, exc_info=job.exception())

        task.add_done_callback(done)

    async def delete_session_references(self, *, session_id):
        def remove(state):
            state.sessions.pop(session_id, None)
            for key, agent in list(state.agents.items()):
                if agent.session_id == session_id:
                    del state.agents[key]

        await self._store.update(remove)

    def _has_drain_work(self):
        if self._active_work or self._deletions:
            return True
        return any(_has_runtime_work(s) for s in getattr(app.state, "sessions", {}).values())

    def get_effective_model_for_session(self, session_id: str) -> str:
        return _effective_agent_model(self.get_agent_for_session(session_id))

    def get_agent_for_session(self, session_id: str) -> Optional[PersistedAgentRuntime]:
        sid = session_id.strip() if isinstance(session_id, str) else ""
        if not sid:
            return None
        st = self._store.state
        for agent in (st.agents or {}).values():
            if not isinstance(agent, PersistedAgentRuntime):
                continue
            if agent.session_id == sid:
                return agent
        return None

    def get_agent_id_for_session(self, session_id: str) -> Optional[str]:
        agent = self.get_agent_for_session(session_id)
        if not isinstance(agent, PersistedAgentRuntime):
            return None
        aid = _normalize_agent_id(agent.agent_id)
        return aid or None

    def get_owner_user_id_for_session(self, session_id: str) -> Optional[int]:
        sid = session_id.strip() if isinstance(session_id, str) else ""
        if not sid:
            return None
        sess = self._store.state.sessions.get(sid)
        if isinstance(sess, SessionRecord):
            owner_user_id = getattr(sess, "owner_user_id", None)
            if isinstance(owner_user_id, int) and owner_user_id > 0:
                return owner_user_id
        agent = self.get_agent_for_session(session_id)
        if not isinstance(agent, PersistedAgentRuntime):
            return None
        owner_user_id = getattr(agent, "owner_user_id", None)
        if isinstance(owner_user_id, int) and owner_user_id > 0:
            return owner_user_id
        return None

    def runtime_status_for_session(self, session_id: str) -> dict[str, Any]:
        sid = session_id.strip() if isinstance(session_id, str) else ""
        if not sid:
            return {}
        sess = self._store.state.sessions.get(sid)
        if not isinstance(sess, SessionRecord):
            return {}
        out: dict[str, Any] = {}
        if bool(getattr(sess, "runtime_unrecoverable", False)):
            out["runtimeUnrecoverable"] = True
        for key, attr in (
            ("runtimeErrorClass", "runtime_error_class"),
            ("runtimeErrorMessage", "runtime_error_message"),
            ("runtimeAppId", "runtime_app_id"),
            ("imageRef", "runtime_image_ref"),
            ("lastMessage", "runtime_last_message"),
            ("operationId", "runtime_operation_id"),
        ):
            value = getattr(sess, attr, None)
            if isinstance(value, str) and value.strip():
                out[key] = value.strip()
        return out

    def list_session_ids_for_user(self, *, user_id: int) -> list[str]:
        if not isinstance(user_id, int) or user_id <= 0:
            return []
        st = self._store.state
        session_ids: set[str] = set()
        for session_id, sess in (st.sessions or {}).items():
            if not isinstance(session_id, str) or not session_id.strip():
                continue
            if not isinstance(sess, SessionRecord):
                continue
            owner_user_id = getattr(sess, "owner_user_id", None)
            if isinstance(owner_user_id, int) and owner_user_id == user_id:
                session_ids.add(session_id.strip())
        for agent in (st.agents or {}).values():
            if not isinstance(agent, PersistedAgentRuntime):
                continue
            if not (isinstance(agent.owner_user_id, int) and agent.owner_user_id == user_id):
                continue
            session_id = str(agent.session_id or "").strip()
            if session_id:
                session_ids.add(session_id)
        return sorted(session_ids)

    def can_user_access_session(self, *, user_id: int, session_id: str) -> bool:
        owner_user_id = self.get_owner_user_id_for_session(session_id)
        return isinstance(owner_user_id, int) and owner_user_id == user_id

    def count_console_users(self) -> int:
        return sum(
            1 for user in (self._store.state.console_users or {}).values() if isinstance(user, PersistedConsoleUser)
        )

    def get_console_user(self, user_id: int) -> Optional[PersistedConsoleUser]:
        if not isinstance(user_id, int) or user_id <= 0:
            return None
        raw = self._store.state.console_users.get(str(user_id))
        return raw if isinstance(raw, PersistedConsoleUser) else None

    def get_console_user_by_email(self, email: str) -> Optional[PersistedConsoleUser]:
        normalized_email = _normalize_console_email(email)
        if not normalized_email:
            return None
        for user in (self._store.state.console_users or {}).values():
            if not isinstance(user, PersistedConsoleUser):
                continue
            if user.email == normalized_email:
                return user
        return None

    def get_console_user_by_username(self, username: str) -> Optional[PersistedConsoleUser]:
        normalized_username = _normalize_console_username(username)
        if not normalized_username:
            return None
        for user in (self._store.state.console_users or {}).values():
            if not isinstance(user, PersistedConsoleUser):
                continue
            if user.username == normalized_username:
                return user
        return None

    def is_user_banned(self, user_id: int) -> bool:
        limits = self._store.state.user_limits.get(str(user_id))
        return bool(limits and limits.banned)

    def resolve_developer_api_key(self, token: Any) -> Optional[tuple[PersistedConsoleUser, PersistedDeveloperApiKey]]:
        key_id = _parse_developer_api_key_token(token)
        if not key_id:
            return None
        token_hash = _hash_developer_api_key_token(token)
        for user in (self._store.state.console_users or {}).values():
            if not isinstance(user, PersistedConsoleUser):
                continue
            api_key = (user.developer_api_keys or {}).get(key_id)
            if not isinstance(api_key, PersistedDeveloperApiKey):
                continue
            if not api_key.is_active() or self.is_user_banned(user.user_id):
                continue
            if not hmac.compare_digest(str(api_key.token_hash or ""), token_hash):
                continue
            return user, api_key
        return None

    async def register_console_user(self, *, email: str, password: str) -> PersistedConsoleUser:
        normalized_email = _normalize_console_email(email)
        if not normalized_email:
            raise ValueError("Invalid email")
        normalized_password = _normalize_console_password(password)
        if not normalized_password:
            raise ValueError("Password must be at least 8 characters")

        created: Optional[PersistedConsoleUser] = None

        def _write(st: SessionState) -> None:
            nonlocal created

            for existing in (st.console_users or {}).values():
                if isinstance(existing, PersistedConsoleUser) and existing.email == normalized_email:
                    raise ValueError("Email already registered")
            now_ms = _now_ms()
            user_id = self._next_console_user_id_from_state(st)
            created = PersistedConsoleUser(
                user_id=user_id,
                email=normalized_email,
                username=None,
                password_hash=_hash_console_password(normalized_password),
                is_admin=not any(isinstance(user, PersistedConsoleUser) for user in (st.console_users or {}).values()),
                created_at_ms=now_ms,
                updated_at_ms=now_ms,
                last_login_at_ms=None,
            )
            st.console_users[str(user_id)] = created

        await self._store.update(_write)
        if created is None:
            raise RuntimeError("Failed to create user")
        return created

    def authenticate_console_user(self, *, email: str, password: str) -> PersistedConsoleUser:
        identity = str(email or "").strip()
        normalized_email = _normalize_console_email(identity)
        normalized_username = _normalize_console_username(identity)
        normalized_password = _normalize_console_password(password)
        if not (normalized_email or normalized_username) or not normalized_password:
            raise PermissionError("Invalid email or password")
        user = self.get_console_user_by_email(normalized_email) if normalized_email else None
        if user is None and normalized_username:
            user = self.get_console_user_by_username(normalized_username)
        if user is None or not _verify_console_password(user.password_hash, normalized_password):
            raise PermissionError("Invalid email or password")
        if self.is_user_banned(user.user_id):
            raise PermissionError("Account banned")
        return user

    def resolve_console_session(self, token: Any) -> Optional[tuple[PersistedConsoleUser, PersistedConsoleSession]]:
        session_id = _parse_console_session_token(token)
        if not session_id:
            return None
        session = self._store.state.console_sessions.get(session_id)
        if not isinstance(session, PersistedConsoleSession):
            return None
        if not session.is_active():
            return None
        if not hmac.compare_digest(str(session.token_hash or ""), _hash_console_session_token(token)):
            return None
        user = self.get_console_user(session.user_id)
        if user is None or self.is_user_banned(user.user_id):
            return None
        return user, session

    async def issue_console_session(self, *, user_id: int) -> tuple[PersistedConsoleSession, str]:
        if not isinstance(user_id, int) or user_id <= 0:
            raise ValueError("Invalid userId")
        user = self.get_console_user(user_id)
        if user is None:
            raise ValueError("Unknown user")
        created: Optional[PersistedConsoleSession] = None
        issued_token: Optional[str] = None
        denied = False
        now_ms = _now_ms()

        def _write(st: SessionState) -> None:
            nonlocal created, issued_token, denied

            if str(user_id) not in st.console_users:
                raise ValueError("Unknown user")
            if self.is_user_banned(user_id):
                denied = True
                return
            session_id, token, expires_at_ms = _issue_console_session_token()
            session = PersistedConsoleSession(
                session_id=session_id,
                user_id=user_id,
                token_hash=_hash_console_session_token(token),
                created_at_ms=now_ms,
                updated_at_ms=now_ms,
                expires_at_ms=expires_at_ms,
                revoked_at_ms=None,
            )
            st.console_sessions[session_id] = session
            current_user = st.console_users.get(str(user_id))
            if isinstance(current_user, PersistedConsoleUser):
                st.console_users[str(user_id)] = replace(
                    current_user,
                    updated_at_ms=now_ms,
                    last_login_at_ms=now_ms,
                )
            created = session
            issued_token = token

        await self._store.update(_write)
        if denied:
            raise PermissionError("Account banned")
        if created is None or issued_token is None:
            raise RuntimeError("Failed to create session")
        return created, issued_token

    async def revoke_console_session(self, *, token: Any) -> bool:
        session_id = _parse_console_session_token(token)
        if not session_id:
            return False
        revoked = False

        def _write(st: SessionState) -> None:
            nonlocal revoked

            current = st.console_sessions.get(session_id)
            if not isinstance(current, PersistedConsoleSession):
                return
            if current.revoked_at_ms is not None:
                return
            st.console_sessions[session_id] = replace(current, revoked_at_ms=_now_ms(), updated_at_ms=_now_ms())
            revoked = True

        await self._store.update(_write)
        return revoked

    async def mark_session_runtime_unrecoverable(
        self,
        *,
        session_id: str,
        error_class: str,
        error_message: str,
        runtime_app_id: Optional[str] = None,
        image_ref: Optional[str] = None,
        last_message: Optional[str] = None,
        operation_id: Optional[str] = None,
    ) -> SessionRecord:
        sid = session_id.strip() if isinstance(session_id, str) else ""
        if not sid:
            raise ValueError("Invalid sessionId")
        normalized_error = str(error_message or "").strip() or "Runtime provisioning failed"
        if len(normalized_error) > 2000:
            normalized_error = normalized_error[:2000]
        updated: Optional[SessionRecord] = None

        def _clean(value: Optional[str]) -> Optional[str]:
            return (str(value).strip() or None) if value is not None else None

        def _write(st: SessionState) -> None:
            nonlocal updated

            current = st.sessions.get(sid)
            if not isinstance(current, SessionRecord):
                current = SessionRecord()
            updated = replace(
                current,
                runtime_unrecoverable=True,
                runtime_error_class=_clean(error_class) or "runtime_provision_failed",
                runtime_error_message=normalized_error,
                runtime_app_id=current.runtime_app_id
                if current.provisioning
                else current.runtime_app_id or _clean(runtime_app_id),
                runtime_image_ref=_clean(image_ref),
                runtime_last_message=_clean(last_message),
                runtime_operation_id=_clean(operation_id),
            )
            st.sessions[sid] = updated

        await self._store.update(_write)
        if updated is None:
            raise RuntimeError("Failed to update session runtime state")
        return updated

    def _get_user_channel_state_for_user(self, *, user_id: int) -> PersistedUserChannelState:
        if not isinstance(user_id, int) or user_id <= 0:
            return PersistedUserChannelState()
        st = self._store.state
        raw = st.user_channels.get(str(user_id)) if isinstance(getattr(st, "user_channels", None), dict) else None
        return raw if isinstance(raw, PersistedUserChannelState) else PersistedUserChannelState()

    def _resolve_user_channel_id(self, *, user_id: int, raw_channel: Any) -> str:
        user_state = self._get_user_channel_state_for_user(user_id=user_id)
        channel_id = _normalize_channel_id(raw_channel)
        if channel_id in CHANNEL_IDS_BUILTIN:
            return channel_id
        if channel_id and channel_id in (user_state.custom_channels or {}):
            return channel_id
        channel_name = _normalize_channel_name(raw_channel)
        if not channel_name:
            return ""
        if channel_name in CHANNEL_IDS_BUILTIN:
            return channel_name
        for channel in (user_state.custom_channels or {}).values():
            if not isinstance(channel, PersistedUserChannel):
                continue
            if channel.name == channel_name:
                return channel.channel_id
        return ""

    def _gateway_openai_default_enabled(self) -> bool:
        st = self._store.state
        return _normalize_bool_flag(
            getattr(st, "gateway_openai_default_enabled", _gateway_openai_default_enabled_env()),
            default=_gateway_openai_default_enabled_env(),
        )

    def _gateway_openai_default_source(self) -> str:
        st = self._store.state
        return (
            _normalize_gateway_openai_default_source(getattr(st, "gateway_openai_default_source", None))
            or _gateway_openai_default_source_env()
        )

    def _stored_gateway_openai_api_key(self) -> tuple[Optional[str], Optional[str]]:
        raw = getattr(self._store.state, "gateway_openai_api_key", None)
        api_key, err = _secret_storage_resolve(raw)
        normalized = _normalize_channel_api_key(api_key)
        if normalized:
            return normalized, None
        if err:
            return None, err
        if str(raw or "").strip():
            return None, "Stored gateway API key is invalid"
        return None, None

    def _effective_gateway_openai_api_key(self) -> tuple[Optional[str], str, Optional[str]]:
        stored_api_key, stored_error = self._stored_gateway_openai_api_key()
        if stored_api_key:
            return stored_api_key, "stored", stored_error
        env_api_key = _gateway_openai_env_api_key()
        if env_api_key:
            return env_api_key, "env", stored_error
        return None, "unset", stored_error

    def _stored_gateway_openai_base_url(self) -> Optional[str]:
        return _normalize_openai_base_url(getattr(self._store.state, "gateway_openai_base_url", None)) or None

    def _effective_gateway_openai_base_url(self) -> tuple[str, str]:
        stored_base_url = self._stored_gateway_openai_base_url()
        if stored_base_url:
            return stored_base_url, "stored"
        return _gateway_openai_env_base_url(), _gateway_openai_env_base_url_source()

    def _effective_gateway_openai_responses_upstream_url(self) -> str:
        stored_base_url = self._stored_gateway_openai_base_url()
        if stored_base_url:
            return _responses_url_from_base_url(stored_base_url)
        return _gateway_openai_env_responses_upstream_url()

    def _builtin_channel_access_override_for_user_state(
        self,
        *,
        user_state: PersistedUserChannelState,
        channel_id: str,
    ) -> Optional[str]:
        normalized_channel_id = _normalize_channel_id(channel_id)
        if normalized_channel_id not in CHANNEL_IDS_BUILTIN:
            return None
        overrides = getattr(user_state, "builtin_access_overrides", None)
        if isinstance(overrides, dict):
            override = _normalize_builtin_access_mode(overrides.get(normalized_channel_id))
            if override in {BUILTIN_ACCESS_MODE_ALLOW, BUILTIN_ACCESS_MODE_DENY}:
                return override
        disabled = getattr(user_state, "disabled_builtin_channels", None)
        if isinstance(disabled, list):
            for raw_channel_id in disabled:
                if _normalize_channel_id(raw_channel_id) == normalized_channel_id:
                    return BUILTIN_ACCESS_MODE_DENY
        return None

    def _builtin_channel_access_policy_for_user_state(
        self,
        *,
        user_state: PersistedUserChannelState,
        channel_id: str,
    ) -> dict[str, Any]:
        normalized_channel_id = _normalize_channel_id(channel_id)
        if normalized_channel_id not in CHANNEL_IDS_BUILTIN:
            return {
                "enabled": True,
                "accessMode": BUILTIN_ACCESS_MODE_INHERIT,
                "accessSource": "non-builtin",
                "defaultEnabled": True,
            }
        override = self._builtin_channel_access_override_for_user_state(
            user_state=user_state,
            channel_id=normalized_channel_id,
        )
        if normalized_channel_id == CHANNEL_ID_GATEWAY:
            default_enabled = self._gateway_openai_default_enabled()
            if override == BUILTIN_ACCESS_MODE_ALLOW:
                return {
                    "enabled": True,
                    "accessMode": BUILTIN_ACCESS_MODE_ALLOW,
                    "accessSource": "user-override",
                    "defaultEnabled": default_enabled,
                }
            if override == BUILTIN_ACCESS_MODE_DENY:
                return {
                    "enabled": False,
                    "accessMode": BUILTIN_ACCESS_MODE_DENY,
                    "accessSource": "user-override",
                    "defaultEnabled": default_enabled,
                }
            return {
                "enabled": bool(default_enabled),
                "accessMode": BUILTIN_ACCESS_MODE_INHERIT,
                "accessSource": "global-default",
                "defaultEnabled": bool(default_enabled),
            }
        enabled = override != BUILTIN_ACCESS_MODE_DENY
        return {
            "enabled": enabled,
            "accessMode": BUILTIN_ACCESS_MODE_DENY
            if override == BUILTIN_ACCESS_MODE_DENY
            else BUILTIN_ACCESS_MODE_INHERIT,
            "accessSource": "user-override" if override == BUILTIN_ACCESS_MODE_DENY else "builtin-default",
            "defaultEnabled": True,
        }

    def _is_builtin_channel_enabled_for_user_state(
        self,
        *,
        user_state: PersistedUserChannelState,
        channel_id: str,
    ) -> bool:
        return bool(
            self._builtin_channel_access_policy_for_user_state(
                user_state=user_state,
                channel_id=channel_id,
            ).get("enabled")
        )

    def _current_channel_id_for_user_state(self, *, user_state: PersistedUserChannelState) -> str:
        channel_id = _normalize_channel_id(getattr(user_state, "current_channel_id", None))
        if channel_id in CHANNEL_IDS_BUILTIN:
            if self._is_builtin_channel_enabled_for_user_state(user_state=user_state, channel_id=channel_id):
                return channel_id
            return self._best_channel_fallback_id_for_user_state(user_state=user_state)
        if channel_id and channel_id in (user_state.custom_channels or {}):
            return channel_id
        return self._best_channel_fallback_id_for_user_state(user_state=user_state)

    def _iter_custom_channels_for_user_state(
        self, *, user_state: PersistedUserChannelState
    ) -> list[PersistedUserChannel]:
        out: list[PersistedUserChannel] = []
        for channel in (user_state.custom_channels or {}).values():
            if isinstance(channel, PersistedUserChannel):
                out.append(channel)
        out.sort(key=lambda item: (str(item.name or item.channel_id), int(item.created_at_ms)))
        return out

    def _channel_entry_for_user_state(
        self,
        *,
        user_state: PersistedUserChannelState,
        channel_id: str,
        current_channel_id: Optional[str],
    ) -> dict[str, Any]:
        current_id = _normalize_channel_id(current_channel_id)
        normalized_channel_id = _normalize_channel_id(channel_id)
        if normalized_channel_id == CHANNEL_ID_GATEWAY:
            api_key, _api_key_source, api_key_error = self._effective_gateway_openai_api_key()
            policy = self._builtin_channel_access_policy_for_user_state(
                user_state=user_state,
                channel_id=CHANNEL_ID_GATEWAY,
            )
            enabled = bool(policy.get("enabled"))
            ready = bool(api_key) and enabled
            base_url, _base_url_source = self._effective_gateway_openai_base_url()
            responses_url = self._effective_gateway_openai_responses_upstream_url()
            reason: Optional[str] = None
            if not enabled:
                reason = (
                    "Blocked for user" if policy.get("accessMode") == BUILTIN_ACCESS_MODE_DENY else "Blocked by default"
                )
            elif api_key_error:
                reason = api_key_error
            elif not api_key:
                reason = "Gateway API key is not configured"
            return {
                "channelId": CHANNEL_ID_GATEWAY,
                "name": CHANNEL_ID_GATEWAY,
                "kind": "builtin",
                "builtinKind": "gateway",
                "isBuiltin": True,
                "selected": current_id == CHANNEL_ID_GATEWAY,
                "baseUrl": base_url,
                "responsesUrl": responses_url,
                "modelsUrl": _models_url_from_base_url(base_url),
                "hasApiKey": bool(api_key),
                "apiKeyMasked": None,
                "enabledForUser": enabled,
                "disabledByAdmin": not enabled,
                "canAdminToggleAccess": True,
                "accessMode": str(policy.get("accessMode") or BUILTIN_ACCESS_MODE_INHERIT),
                "accessSource": str(policy.get("accessSource") or "global-default"),
                "gatewayOpenaiDefaultEnabled": bool(policy.get("defaultEnabled")),
                "ready": ready,
                "reason": reason,
                "canRename": False,
                "canDelete": False,
                "canSetKey": False,
                "canClearKey": False,
                "websiteUrl": None,
            }
        if normalized_channel_id == CHANNEL_ID_ZERO_ZERO_PRO:
            api_key, api_key_error = _secret_storage_resolve(
                (user_state.builtin_api_keys or {}).get(CHANNEL_ID_ZERO_ZERO_PRO)
            )
            enabled = self._is_builtin_channel_enabled_for_user_state(
                user_state=user_state,
                channel_id=CHANNEL_ID_ZERO_ZERO_PRO,
            )
            ready = bool(api_key) and enabled
            base_url = user_state.zerozero_endpoint or CHANNEL_ZERO_ZERO_PRO_BASE_URL
            responses_url = _responses_url_from_base_url(base_url)
            reason: Optional[str] = None
            if not enabled:
                reason = "Disabled by admin"
            elif api_key_error:
                reason = api_key_error
            elif not api_key:
                reason = "Missing apiKey"
            return {
                "channelId": CHANNEL_ID_ZERO_ZERO_PRO,
                "name": CHANNEL_ID_ZERO_ZERO_PRO,
                "kind": "builtin",
                "builtinKind": "0-0.pro",
                "isBuiltin": True,
                "selected": current_id == CHANNEL_ID_ZERO_ZERO_PRO,
                "baseUrl": base_url,
                "responsesUrl": responses_url,
                "modelsUrl": _models_url_from_base_url(base_url),
                "hasApiKey": bool(api_key),
                "apiKeyMasked": _mask_secret(api_key),
                "enabledForUser": enabled,
                "disabledByAdmin": not enabled,
                "canAdminToggleAccess": False,
                "ready": ready,
                "reason": reason,
                "canRename": False,
                "canDelete": False,
                "canSetKey": False,
                "oauthConnected": bool(user_state.zerozero_endpoint and api_key),
                "canClearKey": bool((user_state.builtin_api_keys or {}).get(CHANNEL_ID_ZERO_ZERO_PRO)),
                "websiteUrl": CHANNEL_ZERO_ZERO_PRO_PROMO_URL,
            }
        channel = (user_state.custom_channels or {}).get(normalized_channel_id)
        if not isinstance(channel, PersistedUserChannel):
            raise ValueError(f"Unknown channel: {channel_id}")
        api_key, api_key_error = _secret_storage_resolve(channel.api_key)
        ready = bool(channel.base_url and api_key)
        missing: list[str] = []
        if not channel.base_url:
            missing.append("baseUrl")
        if not api_key:
            missing.append("apiKey")
        return {
            "channelId": channel.channel_id,
            "name": channel.name,
            "kind": "custom",
            "builtinKind": None,
            "isBuiltin": False,
            "selected": current_id == channel.channel_id,
            "baseUrl": channel.base_url,
            "responsesUrl": _responses_url_from_base_url(channel.base_url),
            "modelsUrl": _models_url_from_base_url(channel.base_url),
            "hasApiKey": bool(api_key),
            "apiKeyMasked": _mask_secret(api_key),
            "enabledForUser": True,
            "disabledByAdmin": False,
            "canAdminToggleAccess": False,
            "ready": ready,
            "reason": None if ready else (api_key_error or f"Missing {'/'.join(missing)}"),
            "canRename": True,
            "canDelete": True,
            "canSetKey": True,
            "canClearKey": bool(api_key),
            "websiteUrl": None,
        }

    def _best_channel_fallback_id_for_user_state(self, *, user_state: PersistedUserChannelState) -> str:
        if self._channel_entry_for_user_state(
            user_state=user_state,
            channel_id=CHANNEL_ID_GATEWAY,
            current_channel_id=None,
        ).get("ready"):
            return CHANNEL_ID_GATEWAY
        if self._channel_entry_for_user_state(
            user_state=user_state,
            channel_id=CHANNEL_ID_ZERO_ZERO_PRO,
            current_channel_id=None,
        ).get("ready"):
            return CHANNEL_ID_ZERO_ZERO_PRO
        for channel in self._iter_custom_channels_for_user_state(user_state=user_state):
            if self._channel_entry_for_user_state(
                user_state=user_state,
                channel_id=channel.channel_id,
                current_channel_id=None,
            ).get("ready"):
                return channel.channel_id
        if self._is_builtin_channel_enabled_for_user_state(user_state=user_state, channel_id=CHANNEL_ID_GATEWAY):
            return CHANNEL_ID_GATEWAY
        if self._is_builtin_channel_enabled_for_user_state(user_state=user_state, channel_id=CHANNEL_ID_ZERO_ZERO_PRO):
            return CHANNEL_ID_ZERO_ZERO_PRO
        first_custom = next(iter(self._iter_custom_channels_for_user_state(user_state=user_state)), None)
        if isinstance(first_custom, PersistedUserChannel):
            return first_custom.channel_id
        return CHANNEL_ID_ZERO_ZERO_PRO

    def _resolve_model_catalog_target_for_user(
        self,
        *,
        user_id: int,
        channel_id: Optional[str] = None,
    ) -> dict[str, Any]:
        if not isinstance(user_id, int) or user_id <= 0:
            raise ValueError("Invalid userId")
        user_state = self._get_user_channel_state_for_user(user_id=user_id)
        current_channel_id = self._current_channel_id_for_user_state(user_state=user_state)
        resolved_channel_id = (
            current_channel_id
            if channel_id is None
            else self._resolve_user_channel_id(user_id=user_id, raw_channel=channel_id)
        )
        if not resolved_channel_id:
            raise ValueError(f"Unknown channel: {channel_id}")
        channel_entry = self._channel_entry_for_user_state(
            user_state=user_state,
            channel_id=resolved_channel_id,
            current_channel_id=current_channel_id,
        )
        if not bool(channel_entry.get("ready")):
            raise RuntimeError(str(channel_entry.get("reason") or f"Channel is not ready: {resolved_channel_id}"))

        if resolved_channel_id == CHANNEL_ID_GATEWAY:
            api_key, _api_key_source, api_key_error = self._effective_gateway_openai_api_key()
            base_url, _base_url_source = self._effective_gateway_openai_base_url()
            responses_url = self._effective_gateway_openai_responses_upstream_url()
            if api_key_error:
                raise RuntimeError(api_key_error)
        elif resolved_channel_id == CHANNEL_ID_ZERO_ZERO_PRO:
            api_key, api_key_error = _secret_storage_resolve(
                (user_state.builtin_api_keys or {}).get(CHANNEL_ID_ZERO_ZERO_PRO)
            )
            base_url = user_state.zerozero_endpoint or CHANNEL_ZERO_ZERO_PRO_BASE_URL
            responses_url = _responses_url_from_base_url(base_url)
            if api_key_error:
                raise RuntimeError(api_key_error)
        else:
            channel = (user_state.custom_channels or {}).get(resolved_channel_id)
            if not isinstance(channel, PersistedUserChannel):
                raise RuntimeError(f"Unknown channel: {resolved_channel_id}")
            api_key, api_key_error = _secret_storage_resolve(channel.api_key)
            base_url = channel.base_url
            responses_url = _responses_url_from_base_url(base_url)
            if api_key_error:
                raise RuntimeError(api_key_error)

        if not api_key:
            raise RuntimeError(f"Channel '{channel_entry.get('name') or resolved_channel_id}' is missing apiKey")
        models_url = _models_url_from_base_url(base_url)
        if not models_url:
            raise RuntimeError(f"Channel '{channel_entry.get('name') or resolved_channel_id}' has no usable models URL")
        return {
            "ownerUserId": user_id,
            "channelId": resolved_channel_id,
            "name": str(channel_entry.get("name") or resolved_channel_id),
            "baseUrl": base_url,
            "responsesUrl": responses_url,
            "modelsUrl": models_url,
            "apiKey": api_key,
            "channel": dict(channel_entry),
        }

    def count_active_developer_api_keys(self, *, user_id: int) -> int:
        user = self.get_console_user(user_id)
        if user is None:
            return 0
        return sum(
            1
            for api_key in (user.developer_api_keys or {}).values()
            if isinstance(api_key, PersistedDeveloperApiKey) and api_key.is_active()
        )

    def list_developer_api_keys(self, *, user_id: int) -> list[dict[str, Any]]:
        user = self.get_console_user(user_id)
        if user is None:
            return []
        keys = [
            api_key.to_public_json()
            for api_key in (user.developer_api_keys or {}).values()
            if isinstance(api_key, PersistedDeveloperApiKey)
        ]
        keys.sort(
            key=lambda item: (
                bool(item.get("revokedAtMs")),
                -int(item.get("createdAtMs") or 0),
                str(item.get("name") or ""),
            )
        )
        return keys

    async def issue_developer_api_key(self, *, user_id: int, name: str) -> tuple[PersistedDeveloperApiKey, str]:
        if not isinstance(user_id, int) or user_id <= 0:
            raise ValueError("Invalid userId")
        user = self.get_console_user(user_id)
        if user is None:
            raise ValueError("Unknown user")
        normalized_name = _normalize_developer_api_key_name(name)
        max_api_keys = _developer_max_api_keys()
        if (
            isinstance(max_api_keys, int)
            and max_api_keys > 0
            and self.count_active_developer_api_keys(user_id=user_id) >= max_api_keys
        ):
            raise ValueError(f"Developer API key quota exceeded ({max_api_keys})")

        created: Optional[PersistedDeveloperApiKey] = None
        issued_token: Optional[str] = None
        now_ms = _now_ms()

        def _write(st: SessionState) -> None:
            nonlocal created, issued_token
            current = st.console_users.get(str(user_id))
            if not isinstance(current, PersistedConsoleUser):
                raise ValueError("Unknown user")
            active_count = sum(
                1
                for api_key in (current.developer_api_keys or {}).values()
                if isinstance(api_key, PersistedDeveloperApiKey) and api_key.is_active()
            )
            if isinstance(max_api_keys, int) and max_api_keys > 0 and active_count >= max_api_keys:
                raise ValueError(f"Developer API key quota exceeded ({max_api_keys})")
            key_id, token, expires_at_ms = _issue_developer_api_key_token()
            developer_api_key = PersistedDeveloperApiKey(
                key_id=key_id,
                name=normalized_name,
                token_hash=_hash_developer_api_key_token(token),
                token_preview=_mask_secret(token),
                created_at_ms=now_ms,
                updated_at_ms=now_ms,
                last_used_at_ms=None,
                expires_at_ms=expires_at_ms,
                revoked_at_ms=None,
            )
            next_keys = dict(current.developer_api_keys or {})
            next_keys[key_id] = developer_api_key
            st.console_users[str(user_id)] = replace(current, updated_at_ms=now_ms, developer_api_keys=next_keys)
            created = developer_api_key
            issued_token = token

        await self._store.update(_write)
        if created is None or issued_token is None:
            raise RuntimeError("Failed to create developer API key")
        return created, issued_token

    async def revoke_developer_api_key(self, *, user_id: int, key_id: str) -> bool:
        if not isinstance(user_id, int) or user_id <= 0:
            raise ValueError("Invalid userId")
        key_norm = str(key_id or "").strip().lower()
        if not DEVELOPER_API_KEY_ID_RE.match(key_norm):
            raise ValueError("Invalid keyId")
        revoked = False
        now_ms = _now_ms()

        def _write(st: SessionState) -> None:
            nonlocal revoked
            current = st.console_users.get(str(user_id))
            if not isinstance(current, PersistedConsoleUser):
                raise ValueError("Unknown user")
            current_api_key = (current.developer_api_keys or {}).get(key_norm)
            if not isinstance(current_api_key, PersistedDeveloperApiKey):
                raise ValueError("Unknown keyId")
            if current_api_key.revoked_at_ms is not None:
                return
            next_keys = dict(current.developer_api_keys or {})
            next_keys[key_norm] = replace(current_api_key, revoked_at_ms=now_ms, updated_at_ms=now_ms)
            st.console_users[str(user_id)] = replace(current, updated_at_ms=now_ms, developer_api_keys=next_keys)
            revoked = True

        await self._store.update(_write)
        return revoked

    def list_channels_for_user(self, *, user_id: int) -> dict[str, Any]:
        user_state = self._get_user_channel_state_for_user(user_id=user_id)
        current_channel_id = self._current_channel_id_for_user_state(user_state=user_state)
        channels: list[dict[str, Any]] = [
            self._channel_entry_for_user_state(
                user_state=user_state,
                channel_id=CHANNEL_ID_GATEWAY,
                current_channel_id=current_channel_id,
            ),
            self._channel_entry_for_user_state(
                user_state=user_state,
                channel_id=CHANNEL_ID_ZERO_ZERO_PRO,
                current_channel_id=current_channel_id,
            ),
        ]
        for channel in self._iter_custom_channels_for_user_state(user_state=user_state):
            channels.append(
                self._channel_entry_for_user_state(
                    user_state=user_state,
                    channel_id=channel.channel_id,
                    current_channel_id=current_channel_id,
                )
            )
        current_channel = next((dict(item) for item in channels if item.get("channelId") == current_channel_id), None)
        return {
            "ok": True,
            "userId": user_id,
            "currentChannelId": current_channel_id,
            "currentChannel": current_channel,
            "channels": channels,
        }

    def get_current_channel_for_user(self, *, user_id: int) -> Optional[dict[str, Any]]:
        listed = self.list_channels_for_user(user_id=user_id)
        current_channel = listed.get("currentChannel")
        return dict(current_channel) if isinstance(current_channel, dict) else None

    async def create_user_channel(
        self, *, user_id: int, name: str, base_url: str, api_key: str
    ) -> PersistedUserChannel:
        if not isinstance(user_id, int) or user_id <= 0:
            raise ValueError("Invalid userId")
        channel_name = _normalize_channel_name(name)
        if not channel_name:
            raise ValueError("Invalid channel name")
        if channel_name in CHANNEL_IDS_BUILTIN:
            raise ValueError("Channel name already in use")
        normalized_base_url = _validated_custom_base_url(base_url)
        normalized_api_key = _validated_custom_key(api_key)

        created: Optional[PersistedUserChannel] = None

        def _write(st: SessionState) -> None:
            nonlocal created
            user_key = str(user_id)
            user_state = st.edit_channels(user_key)
            if not isinstance(user_state, PersistedUserChannelState):
                user_state = PersistedUserChannelState()
                st.user_channels[user_key] = user_state
            for existing in (user_state.custom_channels or {}).values():
                if isinstance(existing, PersistedUserChannel) and existing.name == channel_name:
                    raise ValueError("Channel name already in use")
            channel_id = _new_custom_channel_id()
            while channel_id in CHANNEL_IDS_BUILTIN or channel_id in (user_state.custom_channels or {}):
                channel_id = _new_custom_channel_id()
            now = _now_ms()
            created = PersistedUserChannel(
                channel_id=channel_id,
                name=channel_name,
                base_url=normalized_base_url,
                api_key=normalized_api_key,
                created_at_ms=now,
                updated_at_ms=now,
            )
            user_state.custom_channels[channel_id] = created
            if not _normalize_channel_id(getattr(user_state, "current_channel_id", None)):
                user_state.current_channel_id = CHANNEL_ID_GATEWAY

        await self._store.update(_write)
        if created is None:
            raise RuntimeError("Channel was not created")
        return created

    async def update_user_channel(
        self,
        *,
        user_id: int,
        channel_id: str,
        name: Optional[str] = None,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        expected_base_url: Optional[str] = None,
    ) -> PersistedUserChannel:
        """Commit related changes together. A saved key never follows a changed endpoint."""
        resolved = self._resolve_user_channel_id(user_id=user_id, raw_channel=channel_id)
        if not resolved:
            raise ValueError("Unknown channel")
        if resolved in CHANNEL_IDS_BUILTIN:
            raise ValueError("Built-in channel settings are managed separately")
        if name is not None:
            name = _normalize_channel_name(name)
            if not name or name in CHANNEL_IDS_BUILTIN:
                raise ValueError("Invalid channel name")
        if base_url is not None:
            base_url = _validated_custom_base_url(base_url)
        if api_key is not None:
            api_key = _validated_custom_key(api_key)
        updated = None

        def _write(st: SessionState):
            nonlocal updated
            state = st.edit_channels(str(user_id))
            channel = state.custom_channels.get(resolved) if state else None
            if not channel:
                raise ValueError("Unknown channel")
            if expected_base_url is not None and channel.base_url != expected_base_url:
                raise HTTPException(409, "Channel endpoint changed. Refresh and try again.")
            if name and any(c.channel_id != resolved and c.name == name for c in state.custom_channels.values()):
                raise ValueError("Channel name already in use")
            if base_url and base_url != channel.base_url and channel.api_key and not api_key:
                raise ValueError("Enter a new API key when changing the base URL.")
            updated = replace(
                channel,
                name=name or channel.name,
                base_url=base_url or channel.base_url,
                api_key=api_key or channel.api_key,
                updated_at_ms=_now_ms(),
            )
            state.custom_channels[resolved] = updated

        await self._store.update(_write)
        return updated

    async def delete_user_channel(self, *, user_id: int, channel_id: str) -> dict[str, Any]:
        if not isinstance(user_id, int) or user_id <= 0:
            raise ValueError("Invalid userId")
        resolved_channel_id = self._resolve_user_channel_id(user_id=user_id, raw_channel=channel_id)
        if not resolved_channel_id:
            raise ValueError(f"Unknown channel: {channel_id}")
        if resolved_channel_id in CHANNEL_IDS_BUILTIN:
            raise ValueError("Builtin channel cannot be deleted")

        deleted: Optional[PersistedUserChannel] = None

        def _write(st: SessionState) -> None:
            nonlocal deleted
            user_state = st.edit_channels(str(user_id))
            if not isinstance(user_state, PersistedUserChannelState):
                raise ValueError(f"Unknown channel: {channel_id}")
            selected_before = (
                _normalize_channel_id(getattr(user_state, "current_channel_id", None)) == resolved_channel_id
            )
            deleted = (user_state.custom_channels or {}).pop(resolved_channel_id, None)
            if not isinstance(deleted, PersistedUserChannel):
                raise ValueError(f"Unknown channel: {channel_id}")
            if selected_before:
                user_state.current_channel_id = self._best_channel_fallback_id_for_user_state(user_state=user_state)

        await self._store.update(_write)
        listed = self.list_channels_for_user(user_id=user_id)
        return {
            "deletedChannelId": resolved_channel_id,
            "deletedName": deleted.name if isinstance(deleted, PersistedUserChannel) else None,
            "currentChannelId": listed.get("currentChannelId"),
            "currentChannel": listed.get("currentChannel"),
        }

    def _select_channel(self, st: SessionState, user_id: int, resolved_channel_id: str):
        user_key = str(user_id)
        user_state = st.edit_channels(user_key)
        if not isinstance(user_state, PersistedUserChannelState):
            user_state = PersistedUserChannelState()
            st.user_channels[user_key] = user_state
        if resolved_channel_id not in CHANNEL_IDS_BUILTIN and resolved_channel_id not in (
            user_state.custom_channels or {}
        ):
            raise ValueError(f"Unknown channel: {resolved_channel_id}")
        channel_entry = self._channel_entry_for_user_state(
            user_state=user_state,
            channel_id=resolved_channel_id,
            current_channel_id=None,
        )
        if not channel_entry.get("ready"):
            raise ValueError(str(channel_entry.get("reason") or f"Channel is not ready: {resolved_channel_id}"))
        user_state.current_channel_id = resolved_channel_id

    async def select_user_channel(self, *, user_id: int, channel_id: str) -> dict[str, Any]:
        if not isinstance(user_id, int) or user_id <= 0:
            raise ValueError("Invalid userId")
        resolved_channel_id = self._resolve_user_channel_id(user_id=user_id, raw_channel=channel_id)
        if not resolved_channel_id:
            raise ValueError(f"Unknown channel: {channel_id}")

        def _write(st: SessionState):
            self._select_channel(st, user_id, resolved_channel_id)

        await self._store.update(_write)
        current_channel = self.get_current_channel_for_user(user_id=user_id)
        return {
            "currentChannelId": resolved_channel_id,
            "currentChannel": current_channel,
        }

    async def set_user_channel_api_key(
        self,
        *,
        user_id: int,
        channel_id: str,
        api_key: str,
        expected_base_url: Optional[str] = None,
    ) -> dict[str, Any]:
        updated = await self.update_user_channel(
            user_id=user_id,
            channel_id=channel_id,
            api_key=api_key,
            expected_base_url=expected_base_url,
        )
        resolved_channel_id = updated.channel_id
        listed = self.list_channels_for_user(user_id=user_id)
        current_channel = listed.get("currentChannel")
        selected_channel = next(
            (
                dict(item)
                for item in listed.get("channels", [])
                if isinstance(item, dict) and item.get("channelId") == resolved_channel_id
            ),
            None,
        )
        return {
            "channelId": resolved_channel_id,
            "channel": selected_channel,
            "currentChannel": current_channel,
            "currentChannelId": listed.get("currentChannelId"),
        }

    async def clear_user_channel_api_key(self, *, user_id: int, channel_id: str) -> dict[str, Any]:
        if not isinstance(user_id, int) or user_id <= 0:
            raise ValueError("Invalid userId")
        resolved_channel_id = self._resolve_user_channel_id(user_id=user_id, raw_channel=channel_id)
        if not resolved_channel_id:
            raise ValueError(f"Unknown channel: {channel_id}")
        if resolved_channel_id == CHANNEL_ID_GATEWAY:
            raise ValueError("Gateway channel key is managed by gateway env")

        def _write(st: SessionState) -> None:
            user_state = st.edit_channels(str(user_id))
            if not isinstance(user_state, PersistedUserChannelState):
                raise ValueError(f"Unknown channel: {channel_id}")
            selected_before = (
                _normalize_channel_id(getattr(user_state, "current_channel_id", None)) == resolved_channel_id
            )
            if resolved_channel_id == CHANNEL_ID_ZERO_ZERO_PRO:
                if CHANNEL_ID_ZERO_ZERO_PRO not in (user_state.builtin_api_keys or {}):
                    raise ValueError(f"Unknown channel: {channel_id}")
                user_state.builtin_api_keys.pop(CHANNEL_ID_ZERO_ZERO_PRO, None)
                user_state.zerozero_endpoint = None
            else:
                channel = (user_state.custom_channels or {}).get(resolved_channel_id)
                if not isinstance(channel, PersistedUserChannel):
                    raise ValueError(f"Unknown channel: {channel_id}")
                user_state.custom_channels[resolved_channel_id] = replace(
                    channel,
                    api_key=None,
                    updated_at_ms=_now_ms(),
                )
            if selected_before:
                user_state.current_channel_id = self._best_channel_fallback_id_for_user_state(user_state=user_state)

        await self._store.update(_write)
        listed = self.list_channels_for_user(user_id=user_id)
        current_channel = listed.get("currentChannel")
        selected_channel = next(
            (
                dict(item)
                for item in listed.get("channels", [])
                if isinstance(item, dict) and item.get("channelId") == resolved_channel_id
            ),
            None,
        )
        return {
            "channelId": resolved_channel_id,
            "channel": selected_channel,
            "currentChannel": current_channel,
            "currentChannelId": listed.get("currentChannelId"),
        }

    def get_gateway_openai_access_settings(self) -> dict[str, Any]:
        st = self._store.state
        default_enabled = self._gateway_openai_default_enabled()
        stored_api_key_raw = getattr(st, "gateway_openai_api_key", None)
        has_stored_api_key = bool(str(stored_api_key_raw or "").strip())
        stored_api_key, stored_api_key_error = self._stored_gateway_openai_api_key()
        env_api_key = _gateway_openai_env_api_key()
        effective_api_key, api_key_source, api_key_error = self._effective_gateway_openai_api_key()
        stored_base_url = self._stored_gateway_openai_base_url()
        effective_base_url, base_url_source = self._effective_gateway_openai_base_url()
        responses_url = self._effective_gateway_openai_responses_upstream_url()
        allow_override_count = 0
        deny_override_count = 0
        for user_state in (getattr(st, "user_channels", None) or {}).values():
            if not isinstance(user_state, PersistedUserChannelState):
                continue
            override = self._builtin_channel_access_override_for_user_state(
                user_state=user_state,
                channel_id=CHANNEL_ID_GATEWAY,
            )
            if override == BUILTIN_ACCESS_MODE_ALLOW:
                allow_override_count += 1
            elif override == BUILTIN_ACCESS_MODE_DENY:
                deny_override_count += 1
        return {
            "ok": True,
            "gatewayOpenaiDefaultEnabled": default_enabled,
            "gatewayOpenaiDefaultSource": self._gateway_openai_default_source(),
            "allowOverrideCount": allow_override_count,
            "denyOverrideCount": deny_override_count,
            "gatewayOpenaiConfigured": bool(effective_api_key),
            "gatewayOpenaiApiKeySource": api_key_source,
            "gatewayOpenaiApiKeyMasked": _mask_secret(effective_api_key),
            "hasStoredGatewayOpenaiApiKey": has_stored_api_key,
            "storedGatewayOpenaiApiKeyMasked": _mask_secret(stored_api_key),
            "envGatewayOpenaiApiKeyMasked": _mask_secret(env_api_key),
            "storedGatewayOpenaiApiKeyReadable": stored_api_key_error is None,
            "gatewayOpenaiApiKeyError": api_key_error,
            "gatewayOpenaiBaseUrl": effective_base_url,
            "gatewayOpenaiBaseUrlSource": base_url_source,
            "hasStoredGatewayOpenaiBaseUrl": bool(stored_base_url),
            "storedGatewayOpenaiBaseUrl": stored_base_url,
            "envGatewayOpenaiBaseUrl": _gateway_openai_env_base_url(),
            "gatewayOpenaiResponsesUrl": responses_url,
            "gatewayOpenaiModelsUrl": _models_url_from_base_url(effective_base_url),
        }

    async def set_gateway_openai_default_enabled(self, *, enabled: bool) -> dict[str, Any]:
        return await self.set_gateway_openai_settings(enabled=bool(enabled))

    async def set_gateway_openai_settings(
        self,
        *,
        enabled: Optional[bool] = None,
        api_key: Any = None,
        update_api_key: bool = False,
        base_url: Any = None,
        update_base_url: bool = False,
    ) -> dict[str, Any]:
        enabled_provided = enabled is not None
        enabled_flag = bool(enabled) if enabled_provided else None
        if update_api_key:
            normalized_api_key = None if api_key is None else _normalize_channel_api_key(api_key)
            if api_key is not None and not normalized_api_key:
                raise ValueError("Invalid apiKey")
            stored_api_key = _secret_storage_prepare(normalized_api_key) if normalized_api_key else None
        else:
            stored_api_key = None
        if update_base_url:
            normalized_base_url = None if base_url is None else _normalize_openai_base_url(base_url)
            if base_url is not None and not normalized_base_url:
                raise ValueError("Invalid baseUrl")
        else:
            normalized_base_url = None

        def _write(st: SessionState) -> None:
            if enabled_provided:
                st.gateway_openai_default_enabled = bool(enabled_flag)
                st.gateway_openai_default_source = GATEWAY_OPENAI_DEFAULT_SOURCE_ADMIN
            if update_api_key:
                st.gateway_openai_api_key = stored_api_key
            if update_base_url:
                st.gateway_openai_base_url = normalized_base_url

        await self._store.update(_write)
        return self.get_gateway_openai_access_settings()

    def _stored_telegram_bot_token(self) -> tuple[Optional[str], Optional[str]]:
        raw = getattr(self._store.state, "telegram_bot_token", None)
        token, err = _secret_storage_resolve(raw)
        normalized = _normalize_telegram_bot_token(token)
        if normalized:
            return normalized, None
        if err:
            return None, err
        if str(raw or "").strip():
            return None, "Stored Telegram bot token is invalid"
        return None, None

    def get_effective_telegram_bot_token(self) -> Optional[str]:
        stored_token, _stored_error = self._stored_telegram_bot_token()
        if stored_token:
            return stored_token
        return _normalize_telegram_bot_token(os.getenv("TELEGRAM_BOT_TOKEN"))

    def get_telegram_bot_token_settings(self) -> dict[str, Any]:
        raw_stored = getattr(self._store.state, "telegram_bot_token", None)
        has_stored_token = bool(str(raw_stored or "").strip())
        stored_token, stored_error = self._stored_telegram_bot_token()
        env_token = _normalize_telegram_bot_token(os.getenv("TELEGRAM_BOT_TOKEN"))
        effective_token = stored_token or env_token
        source = "stored" if stored_token else "env" if env_token else "unset"
        result: dict[str, Any] = {
            "ok": True,
            "configured": bool(effective_token),
            "source": source,
            "hasStoredToken": has_stored_token,
            "tokenMasked": _mask_secret(effective_token),
            "storedTokenMasked": _mask_secret(stored_token),
            "envTokenMasked": _mask_secret(env_token),
            "storedTokenReadable": stored_error is None,
            "error": stored_error,
        }
        return result

    async def set_user_builtin_channel_access(
        self, *, user_id: int, channel_id: str, access_mode: str
    ) -> dict[str, Any]:
        if not isinstance(user_id, int) or user_id <= 0:
            raise ValueError("Invalid userId")
        normalized_channel_id = _normalize_channel_id(channel_id)
        if normalized_channel_id != CHANNEL_ID_GATEWAY:
            raise ValueError(f"Unsupported builtin channel: {channel_id}")
        normalized_access_mode = _normalize_builtin_access_mode(access_mode, allow_inherit=True)
        if normalized_access_mode not in BUILTIN_ACCESS_MODES:
            raise ValueError("Invalid access mode")

        def _write(st: SessionState) -> None:
            user_key = str(user_id)
            user_state = st.edit_channels(user_key)
            if not isinstance(user_state, PersistedUserChannelState):
                user_state = PersistedUserChannelState()
                st.user_channels[user_key] = user_state
            overrides = {
                cid: mode
                for cid, mode in (user_state.builtin_access_overrides or {}).items()
                if _normalize_channel_id(cid) in CHANNEL_IDS_BUILTIN
                and _normalize_builtin_access_mode(mode) in {BUILTIN_ACCESS_MODE_ALLOW, BUILTIN_ACCESS_MODE_DENY}
            }
            if normalized_access_mode == BUILTIN_ACCESS_MODE_INHERIT:
                overrides.pop(normalized_channel_id, None)
            else:
                overrides[normalized_channel_id] = normalized_access_mode
            user_state.builtin_access_overrides = overrides
            disabled = [
                cid
                for cid in (user_state.disabled_builtin_channels or [])
                if _normalize_channel_id(cid) in CHANNEL_IDS_BUILTIN
            ]
            disabled = [cid for cid in disabled if cid != normalized_channel_id]
            if normalized_access_mode == BUILTIN_ACCESS_MODE_DENY:
                disabled.append(normalized_channel_id)
            user_state.disabled_builtin_channels = disabled

        await self._store.update(_write)
        listed = self.list_channels_for_user(user_id=user_id)
        selected_channel = next(
            (
                dict(item)
                for item in listed.get("channels", [])
                if isinstance(item, dict) and item.get("channelId") == normalized_channel_id
            ),
            None,
        )
        return {
            "channelId": normalized_channel_id,
            "accessMode": normalized_access_mode,
            "enabled": bool(selected_channel.get("enabledForUser")) if isinstance(selected_channel, dict) else None,
            "channel": selected_channel,
            "currentChannel": listed.get("currentChannel"),
            "currentChannelId": listed.get("currentChannelId"),
        }

    def model_access_allowed(self, sid: str) -> bool:
        if self.session_deletion_pending(sid):
            return False
        record = self._store.state.sessions.get(sid)
        if (record and record.provisioning) or (not record and not self.get_agent_for_session(sid)):
            return False
        owner = self.get_owner_user_id_for_session(sid)
        return owner is None or not self.is_user_banned(owner)

    def resolve_openai_proxy_target_for_session(self, session_id: str) -> dict[str, Any]:
        sid = session_id.strip() if isinstance(session_id, str) else ""
        if not sid:
            raise ValueError("Missing sessionId")
        owner_user_id = self.get_owner_user_id_for_session(sid)
        if owner_user_id is None:
            if not self._gateway_openai_default_enabled():
                raise RuntimeError("Gateway channel is disabled by default")
            api_key, _api_key_source, api_key_error = self._effective_gateway_openai_api_key()
            if not api_key:
                raise RuntimeError(api_key_error or "Gateway channel is not configured (missing API key)")
            base_url, _base_url_source = self._effective_gateway_openai_base_url()
            return {
                "ownerUserId": None,
                "channelId": CHANNEL_ID_GATEWAY,
                "name": CHANNEL_ID_GATEWAY,
                "baseUrl": base_url,
                "upstreamUrl": self._effective_gateway_openai_responses_upstream_url(),
                "modelsUrl": _models_url_from_base_url(base_url),
                "apiKey": api_key,
            }
        target = self._resolve_model_catalog_target_for_user(user_id=owner_user_id)
        upstream_url = str(target.get("responsesUrl") or "").strip()
        if not upstream_url:
            raise RuntimeError(f"Current channel '{target.get('channelId')}' has no usable upstream URL")
        return {
            "ownerUserId": owner_user_id,
            "channelId": str(target.get("channelId") or ""),
            "name": str(target.get("name") or target.get("channelId") or ""),
            "baseUrl": str(target.get("baseUrl") or ""),
            "upstreamUrl": upstream_url,
            "modelsUrl": str(target.get("modelsUrl") or ""),
            "apiKey": target.get("apiKey"),
        }

    async def queue_fugue_session_deletion(
        self, session_id: str, *, expected_container_id: Optional[str] = None, prefer_async: bool = False
    ) -> None:
        def _check_target(ids: tuple[str, ...]) -> None:
            if expected_container_id is not None and (not ids or ids[0] != expected_container_id):
                raise HTTPException(status_code=409, detail="The session container changed. Refresh before deleting.")

        current = self._store.state.sessions.get(session_id)
        if self.session_deletion_pending(session_id):
            if current and current.deletion_app_ids:
                _check_target(current.deletion_app_ids)
            return
        # An explicit confirmation and an independent durable binding are both
        # required to defer discovery. The worker rechecks the project before
        # requesting deletion of the pinned application.
        if prefer_async and expected_container_id and current and current.runtime_app_id:
            ids = (current.runtime_app_id,)
        else:
            try:
                matches = await asyncio.wait_for(
                    asyncio.to_thread(_fugue_find_session_apps_sync, _fugue_cfg(), session_id), timeout=10
                )
            except asyncio.TimeoutError as e:
                raise HTTPException(status_code=503, detail="Session lookup timed out") from e
            ids = tuple(str(item.get("id") or "").strip() for item in matches)
            if not ids:
                if not current or not current.deletion_app_ids:
                    raise KeyError("Unknown session")
                ids = current.deletion_app_ids
        _check_target(ids)
        if len(ids) != 1 or not ids[0]:
            raise HTTPException(status_code=409, detail="Ambiguous Fugue session identity")

        def _queue(st: SessionState) -> bool:
            session = st.sessions.get(session_id) or SessionRecord()
            if (session.runtime_app_id and ids[0] != session.runtime_app_id) or (
                session.deletion_app_ids and ids != session.deletion_app_ids
            ):
                raise HTTPException(status_code=409, detail="Original application no longer matches")
            if session.deleting or session_id in st.blocked:
                return False
            st.sessions[session_id] = replace(session, deletion_app_ids=ids, deletion_failed=False)
            return True

        try:
            await self._store.update(_queue, skip_unchanged=True)
        finally:
            # SessionStore completes a started commit even if the HTTP client
            # disconnects. Start cleanup only when that commit actually landed.
            saved = self._store.state.sessions.get(session_id)
            if saved and saved.deleting:
                self._schedule_deletion(session_id)

    async def _finish_session_deletion(self, session_id: str, app_ids: tuple[str, ...]) -> None:
        try:
            with _latency_span("session_delete", session_id=session_id):
                if len(app_ids) != 1 or not app_ids[0]:
                    raise RuntimeError("A single pinned application is required")
                app_id = app_ids[0]
                live = app.state.sessions.get(session_id)
                if live:
                    if live.runtime_id != app_id:
                        raise RuntimeError("Connected runtime no longer matches the confirmed application")
                    try:
                        await live.close_attached_websockets(code=1000, reason="Session is being deleted")
                    finally:
                        await _close_live_session(session_id)
                await _fugue_delete_session(session_id, app_id, executor=self._deletion_io)
                await self.delete_session_references(session_id=session_id)
        except Exception:
            # Keep ownership, workspace paths and agent bindings intact for explicit retry.
            def _failed(st: SessionState) -> None:
                current = st.sessions.get(session_id)
                if current and current.deletion_app_ids == app_ids:
                    st.sessions[session_id] = replace(current, deletion_failed=True)

            await self._store.update(_failed)
            log.exception("Failed to delete managed session %s", session_id)

    async def _fugue_drain_loop(self) -> None:
        quiet_since = None
        while True:
            await asyncio.sleep(0.5)
            if not self._draining:
                if not await asyncio.to_thread(_fugue_drain_started_sync):
                    continue
                self._draining = True
                latency_log.info(json.dumps({"ev": "gw.drain.started"}))
            if self._has_drain_work():
                quiet_since = None
                continue
            if quiet_since is None:
                quiet_since = time.monotonic()
                continue
            if time.monotonic() - quiet_since < 2:
                continue
            self._drain_finishing = True
            for sid, live in list(getattr(app.state, "sessions", {}).items()):
                await live.close_attached_websockets(code=1012, reason="Gateway rolling deployment")
                await _close_live_session(sid)
            latency_log.info(json.dumps({"ev": "gw.drain.runtime_connections_released"}))
            return

    async def _ensure_initialized(self, live: LiveRuntimeSession) -> None:
        if live.initialized_result is not None and live.handshake_done:
            return
        fut = await live.begin_initialize(
            {"clientInfo": {"name": "argus_gateway", "title": "Argus Gateway", "version": ARGUS_VERSION}}
        )
        try:
            # A caller timing out must not cancel the shared handshake or discard
            # its eventual reply. The pump caches it for subsequent clients.
            resp = await asyncio.wait_for(asyncio.shield(fut), timeout=30.0)
        except TimeoutError:
            log.warning(
                "Runtime initialize waiter timed out session=%s; upstream handshake remains pending", live.session_id
            )
            raise
        if resp.get("error") is not None:
            err = resp["error"]
            raise RuntimeError((err.get("message") if isinstance(err, dict) else str(err)) or "Initialize failed")
        if not isinstance(resp.get("result"), dict):
            raise RuntimeError("Invalid initialize response")
        await live.complete_initialize_handshake()

    async def _rpc(self, live: LiveRuntimeSession, method: str, params: Any) -> Any:
        with _latency_span(
            "rpc",
            session_id=live.session_id,
            method=method,
            thread_id=params.get("threadId") if isinstance(params, dict) else None,
        ):
            rid, fut = await live.reserve_internal_id()
            try:
                await live.write_upstream(_jsonrpc_upstream_text({"method": method, "id": rid, "params": params}))
                resp = await asyncio.wait_for(fut, timeout=120.0)
            except (Exception, asyncio.CancelledError):
                async with live.attach_lock:
                    live.pending_internal_requests.pop(str(rid), None)
                raise
            if not isinstance(resp, dict):
                raise RuntimeError("Invalid JSON-RPC response")
            if "error" in resp and resp["error"] is not None:
                err = resp["error"]
                msg = err.get("message") if isinstance(err, dict) else str(err)
                raise RuntimeError(msg or "RPC error")
            return resp.get("result")


def _configured_home_host_path() -> Optional[str]:
    return os.getenv("ARGUS_FUGUE_HOME_PATH") or os.getenv("ARGUS_HOME_HOST_PATH") or None


def _configured_workspace_host_path() -> Optional[str]:
    return os.getenv("ARGUS_FUGUE_WORKSPACE_PATH") or os.getenv("ARGUS_WORKSPACE_HOST_PATH") or None


def _is_manifest_missing_error_text(text: Any) -> bool:
    value = str(text or "").strip().lower()
    if not value:
        return False
    return any(
        marker in value
        for marker in (
            "manifest_unknown",
            "manifest unknown",
            "name_unknown",
            "configured runtime image digest is missing",
            "image-manifest-missing",
        )
    )


def _runtime_error_category(exc: BaseException) -> str:
    category = getattr(exc, "category", None)
    if isinstance(category, str) and category.strip():
        return category.strip()
    # Provisioning can fail before a live session exists (e.g. Fugue import).
    # Only classify explicit OS errors; never infer a cause from a TCP close.
    seen: set[int] = set()
    cause: Optional[BaseException] = exc
    while cause is not None and id(cause) not in seen:
        seen.add(id(cause))
        if isinstance(cause, OSError) and cause.errno in (errno.ENOSPC, errno.EDQUOT):
            return "runtime_storage_full"
        if "no space left on device" in str(cause).lower():
            return "runtime_storage_full"
        cause = cause.__cause__
    if _is_manifest_missing_error_text(str(exc)):
        return "runtime_image_digest_missing"
    if "did not have enough free storage" in str(exc).lower():
        return "runtime_storage_capacity_unavailable"
    return "runtime_provision_failed"


def _is_unrecoverable_runtime_manifest_failure(exc: BaseException) -> bool:
    return _runtime_error_category(exc) == "runtime_image_digest_missing"


def _runtime_error_metadata(exc: BaseException) -> dict[str, Optional[str]]:
    message = str(exc or "").strip() or "Runtime provisioning failed"
    if len(message) > 2000:
        message = message[:2000]
    return {
        "error_class": _runtime_error_category(exc),
        "error_message": message,
        "runtime_app_id": str(getattr(exc, "runtime_app_id", "") or "").strip() or None,
        "image_ref": str(getattr(exc, "image_ref", "") or "").strip() or None,
        "last_message": str(getattr(exc, "last_message", "") or "").strip() or None,
        "operation_id": str(getattr(exc, "operation_id", "") or "").strip() or None,
    }


async def _mark_session_runtime_failure_if_unrecoverable(session_id: str, exc: BaseException) -> None:
    sid = session_id.strip() if isinstance(session_id, str) else ""
    if not sid or not _is_unrecoverable_runtime_manifest_failure(exc):
        return
    manager: Optional[SessionManager] = getattr(app.state, "manager", None)
    if manager is None:
        return
    meta = _runtime_error_metadata(exc)
    try:
        await manager.mark_session_runtime_unrecoverable(
            session_id=sid,
            error_class=meta["error_class"] or "runtime_image_digest_missing",
            error_message=meta["error_message"] or "Runtime image digest missing",
            runtime_app_id=meta.get("runtime_app_id"),
            image_ref=meta.get("image_ref"),
            last_message=meta.get("last_message"),
            operation_id=meta.get("operation_id"),
        )
    except Exception:
        log.exception("Failed to persist unrecoverable runtime failure for session %s", sid)


def _runtime_provision_ws_close_reason(exc: BaseException) -> str:
    category = _runtime_error_category(exc)
    if category == "runtime_image_digest_missing":
        return "Runtime image digest missing"
    if category == "runtime_storage_capacity_unavailable":
        return "Runtime storage capacity unavailable"
    if category == "runtime_storage_full":
        return "Runtime storage full"
    if category == "runtime_disabled":
        return "Session disabled"
    return "Runtime provisioning failed"


def _runtime_failure_notification(session_id: str, exc: BaseException) -> dict[str, Any]:
    category = _runtime_error_category(exc)
    message = {
        "runtime_disabled": "此工作区的运行环境已停用，文件仍保留在原工作区。",
        "runtime_storage_full": "运行环境存储空间已满，请扩容或清理后重试。",
        "runtime_storage_capacity_unavailable": "运行环境暂时无法启动：存储空间不足，请联系管理员。",
        "runtime_image_digest_missing": "运行环境暂时无法启动：镜像不可用，请联系管理员。",
    }.get(category, "运行环境暂时无法启动，请稍后重试或联系管理员。")
    return {
        "method": "argus/runtime/error",
        "params": {
            "sessionId": session_id,
            "errorClass": category,
            "message": message,
        },
    }


async def _send_runtime_provision_failure(ws: WebSocket, session_id: str, exc: BaseException) -> None:
    try:
        await ws.send_text(json.dumps(_runtime_failure_notification(session_id, exc)))
        await ws.close(code=1011, reason=_runtime_provision_ws_close_reason(exc))
    except (WebSocketDisconnect, RuntimeError, OSError):
        # The caller may already have disconnected during provisioning.
        pass


def _principal_can_access_session(principal: "RequestAuthPrincipal", session_id: str) -> bool:
    sid = session_id.strip() if isinstance(session_id, str) else ""
    if not sid or sid in app.state.manager._store.state.blocked:
        return False
    session = app.state.manager._store.state.sessions.get(sid)
    if session and session.provisioning:
        return False
    if principal.kind == "admin_token":
        return True
    user_id = principal.user_id
    if not isinstance(user_id, int) or user_id <= 0:
        return False
    manager: Optional[SessionManager] = getattr(app.state, "manager", None)
    if manager is None:
        return False
    return manager.can_user_access_session(user_id=user_id, session_id=sid)


def _resolve_workspace_mirror_root_for_session(session_id: str) -> Optional[Path]:
    workspace_host_path = _resolve_workspace_host_path_for_session(
        session_id
    ) or _derive_default_workspace_host_path_for_session(
        session_id,
        home_host_path=_configured_home_host_path(),
        workspace_base_host_path=_configured_workspace_host_path(),
    )
    if not workspace_host_path or not os.path.isabs(workspace_host_path):
        return None
    return Path(workspace_host_path)


def _extract_token(ws: WebSocket) -> Optional[str]:
    auth = ws.headers.get("authorization") or ws.headers.get("Authorization")
    if auth:
        parts = auth.split(" ", 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            return parts[1].strip() or None
        return auth.strip() or None
    return ws.query_params.get("token")


def _extract_token_http(request: Request) -> Optional[str]:
    auth = request.headers.get("authorization") or request.headers.get("Authorization")
    if auth:
        parts = auth.split(" ", 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            return parts[1].strip() or None
        return auth.strip() or None
    return request.query_params.get("token")


def _admin_token() -> Optional[str]:
    return os.getenv("ARGUS_TOKEN") or None


def _request_client_ip(request: Request) -> str:
    try:
        return request.client.host if request.client and request.client.host else "unknown"
    except Exception:
        return "unknown"


def _enforce_fixed_window_limit(*, key: str, limit: int, window_ms: int, detail: str) -> None:
    allowed, retry_after_ms, _count = _RATE_LIMITER.allow(key=key, limit=limit, window_ms=window_ms)
    if allowed:
        return
    retry_after_s = max(1, int((retry_after_ms + 999) / 1000))
    raise HTTPException(
        status_code=429,
        detail=detail,
        headers={"Retry-After": str(retry_after_s)},
    )


def _enforce_auth_rate_limit(*, request: Request, action: str) -> None:
    limit = _auth_rate_limit_per_minute()
    if limit <= 0:
        return
    ip = _request_client_ip(request)
    _enforce_fixed_window_limit(
        key=f"auth:{action}:{ip}",
        limit=limit,
        window_ms=AUTH_RATE_LIMIT_WINDOW_MS,
        detail="Authentication rate limit exceeded",
    )


def _enforce_principal_rate_limit(*, principal: "RequestAuthPrincipal", scope: str) -> None:
    if principal.kind == "admin_token":
        return
    user_id = principal.user_id
    limit = _user_api_rate_limit_per_minute()
    if not isinstance(user_id, int) or user_id <= 0 or limit <= 0:
        return
    _enforce_fixed_window_limit(
        key=f"user:{scope}:{user_id}",
        limit=limit,
        window_ms=USER_RATE_LIMIT_WINDOW_MS,
        detail="Developer API rate limit exceeded",
    )


@dataclass(frozen=True)
class RequestAuthPrincipal:
    kind: str
    user: Optional[PersistedConsoleUser] = None
    session: Optional[PersistedConsoleSession] = None
    api_key: Optional[PersistedDeveloperApiKey] = None

    @property
    def is_admin(self) -> bool:
        if self.kind == "admin_token":
            return True
        return bool(self.user is not None and self.user.is_admin)

    @property
    def user_id(self) -> Optional[int]:
        if self.user is None:
            return None
        return int(self.user.user_id)


def _resolve_auth_principal_from_token(token: Any) -> Optional[RequestAuthPrincipal]:
    provided = str(token or "").strip()
    if not provided:
        return None
    expected_admin = _admin_token()
    if expected_admin is not None and hmac.compare_digest(provided, expected_admin):
        return RequestAuthPrincipal(kind="admin_token")
    manager: Optional[SessionManager] = getattr(app.state, "manager", None)
    if manager is None:
        return None
    resolved = manager.resolve_console_session(provided)
    if resolved is not None:
        user, session = resolved
        return RequestAuthPrincipal(kind="console_session", user=user, session=session)
    resolved_api_key = manager.resolve_developer_api_key(provided)
    if resolved_api_key is None:
        return None
    user, api_key = resolved_api_key
    return RequestAuthPrincipal(kind="developer_api_key", user=user, api_key=api_key)


def _http_optional_auth(request: Request) -> Optional[RequestAuthPrincipal]:
    return _resolve_auth_principal_from_token(_extract_token_http(request))


def _http_require_auth(request: Request) -> RequestAuthPrincipal:
    principal = _http_optional_auth(request)
    if principal is None:
        raise HTTPException(status_code=401, detail="Unauthorized")
    _enforce_principal_rate_limit(principal=principal, scope="http")
    return principal


@asynccontextmanager
async def lifespan(app: FastAPI):
    _state_require_encryption_backend()
    home = _configured_home_host_path()
    if not home or not Path(home).is_absolute():
        raise RuntimeError("ARGUS_FUGUE_HOME_PATH must be an absolute persistent path")
    database_url = _configured_database_url()
    root = Path(home) / "gateway"
    app.state.sessions_lock = asyncio.Lock()
    app.state.sessions = {}
    app.state.telegram_tickets = {}
    app.state.session_provision_locks = {}
    app.state.manager = SessionManager(SessionStore(root / "state.db", database_url))
    app.state.usage_store = UsageLedgerStore(root / "usage.db", database_url=database_url)
    app.state.usage_store.initialize()
    await app.state.manager.start()
    try:
        yield
    finally:
        await app.state.manager.stop()
        for sid in list(app.state.sessions):
            await _close_live_session(sid)


app = FastAPI(
    title="Argus gateway", version=ARGUS_VERSION, lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[s.strip() for s in os.getenv("ARGUS_CORS_ORIGINS", "").split(",") if s.strip()] or ["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _get_manager_or_500() -> SessionManager:
    return app.state.manager


async def _list_managed_sessions(*, deletions_only: bool = False, include_usage: bool = False):
    manager = app.state.manager
    # Polling a committed deletion only needs the gateway's durable state.
    rows = [] if deletions_only else await asyncio.to_thread(_fugue_list_argus_sessions_sync, include_usage=include_usage)
    state = manager._store.state
    # A replacement with the same session name must not hide a pinned job
    # or make the client report its original application's deletion as done.
    live_ids = {(row["sessionId"], row.get("containerId")) for row in rows}
    for sid, session in state.sessions.items():
        if session.deletion_app_ids and (sid, session.deletion_app_ids[0]) not in live_ids:
            rows.append({"sessionId": sid, "provider": "fugue", "containerId": session.deletion_app_ids[0]})
    result = []
    for row in rows:
        sid = row["sessionId"]
        if sid in state.blocked:
            continue
        session = state.sessions.get(sid)
        bound_id = session.runtime_app_id if session else None
        if session and session.deletion_app_ids:
            bound_id = session.deletion_app_ids[0]
        if bound_id and bound_id != row.get("containerId"):
            # Never present a recycled name as the original workspace.
            continue
        agent = manager.get_agent_for_session(sid)
        if agent and agent.short_name:
            row["name"] = agent.short_name
        if session and session.deleting:
            row["status"] = "deleting"
        elif session and session.deletion_failed:
            row["status"] = "delete_failed"
        for attr, value in manager.runtime_status_for_session(sid).items():
            if not row.get(attr):
                row[attr] = value
        result.append(row)
    return sorted(result, key=lambda item: item["sessionId"])


def _admin_usage_since_ms(request: Request, *, default_hours: int = 24) -> Optional[int]:
    raw_since = request.query_params.get("since_ms")
    if raw_since:
        try:
            parsed = int(raw_since)
        except Exception as e:
            raise HTTPException(status_code=400, detail="Invalid 'since_ms'") from e
        return parsed if parsed > 0 else None
    raw_hours = request.query_params.get("hours")
    if raw_hours:
        try:
            hours = int(raw_hours)
        except Exception as e:
            raise HTTPException(status_code=400, detail="Invalid 'hours'") from e
        if hours <= 0:
            return None
        return _now_ms() - (hours * 60 * 60 * 1000)
    return _now_ms() - (default_hours * 60 * 60 * 1000)


def _http_require_admin(request: Request) -> RequestAuthPrincipal:
    principal = _http_require_auth(request)
    if principal.is_admin and principal.kind != "developer_api_key":
        return principal
    raise HTTPException(status_code=403, detail="Forbidden")


def _console(request: Request):
    principal = _http_require_auth(request)
    if principal.kind != "console_session" or not principal.user_id:
        raise HTTPException(403, "Console session required")
    return principal


@app.get("/me/developer-keys")
async def me_developer_keys(request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    return {
        "ok": True,
        "userId": principal.user_id,
        "keys": manager.list_developer_api_keys(user_id=principal.user_id),
    }


@app.post("/me/developer-keys")
async def me_developer_key_create(request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=400, detail="Invalid JSON body") from e
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON body")
    try:
        api_key, raw_token = await manager.issue_developer_api_key(
            user_id=principal.user_id,
            name=str(body.get("name") or "default"),
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return {
        "ok": True,
        "userId": principal.user_id,
        "keys": manager.list_developer_api_keys(user_id=principal.user_id),
        "issuedKey": {
            **api_key.to_public_json(),
            "token": raw_token,
        },
    }


@app.delete("/me/developer-keys/{key_id}")
async def me_developer_key_delete(key_id: str, request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    try:
        await manager.revoke_developer_api_key(user_id=principal.user_id, key_id=key_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return {
        "ok": True,
        "userId": principal.user_id,
        "keys": manager.list_developer_api_keys(user_id=principal.user_id),
    }


def _oauth_console(request: Request):
    if request.headers.get("origin") != zerozero.ORIGIN or not request.headers.get("authorization"):
        raise HTTPException(403, "Open API settings on argus.fugue.pro")
    return _console(request)


@app.post("/me/zerozero/start")
async def zerozero_start(request: Request):
    principal = _oauth_console(request)
    uid = principal.user_id
    manager = _get_manager_or_500()
    secret = _oauth_storage_key() or _state_encryption_key_material()
    if not secret or AESGCM is None:
        raise HTTPException(503, "Encrypted storage required")
    current = manager._store.state.user_channels.get(str(uid))
    if not manager._is_builtin_channel_enabled_for_user_state(
        user_state=current or PersistedUserChannelState(), channel_id=CHANNEL_ID_ZERO_ZERO_PRO
    ):
        raise HTTPException(403, "Provider disabled")
    if not await asyncio.to_thread(zerozero.accepts_argus):
        raise HTTPException(503, "0-0 authorization temporarily unavailable")
    now = time.monotonic()
    manager.zerozero_pending = {k: v for k, v in manager.zerozero_pending.items() if v[0].expires > now}
    if len(manager.zerozero_pending) >= 4096 and uid not in manager.zerozero_pending:
        raise HTTPException(429, "Please retry later")
    consent = zerozero.Consent(principal.session.session_id)
    manager.zerozero_pending[uid] = (consent, current)
    return JSONResponse({"url": consent.url(uid, secret)}, headers={"Cache-Control": "no-store"})


@app.post("/me/zerozero/complete")
async def zerozero_complete(request: Request, body: dict = Body(...)):
    principal = _oauth_console(request)
    uid = principal.user_id
    manager = _get_manager_or_500()
    entry = manager.zerozero_pending.get(uid)
    state, code = body.get("state"), body.get("code")
    if (
        not entry
        or not isinstance(state, str)
        or not re.fullmatch(r"[A-Za-z0-9_-]{43}", state)
        or entry[0].session_id != principal.session.session_id
        or entry[0].expires <= time.monotonic()
        or not hmac.compare_digest(entry[0].state, state)
    ):
        raise HTTPException(409, "Expired authorization")
    consent, previous = manager.zerozero_pending.pop(uid)
    if body.get("error") == "access_denied" and code is None:
        return JSONResponse({"cancelled": True}, headers={"Cache-Control": "no-store"})
    if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", code) or "error" in body:
        raise HTTPException(400, "Invalid authorization")

    def still_current(st):
        if (
            st.user_channels.get(str(uid)) is not previous
            or uid in manager.zerozero_pending
            or not manager.resolve_console_session(_extract_token_http(request))
        ):
            raise HTTPException(409, "Account or provider changed")

    still_current(manager._store.state)
    try:
        key, endpoint = await asyncio.to_thread(zerozero.provision, code, consent.verifier)
    except zerozero.ConnectionFailed:
        raise HTTPException(502, "Unable to verify 0-0 connection") from None

    def save(st):
        still_current(st)
        channels = st.edit_channels(str(uid))
        if channels is None:
            channels = st.user_channels[str(uid)] = PersistedUserChannelState()
        channels.builtin_api_keys[CHANNEL_ID_ZERO_ZERO_PRO] = _secret_storage_prepare(key, oauth=True)
        channels.zerozero_endpoint = endpoint
        channels.current_channel_id = CHANNEL_ID_ZERO_ZERO_PRO

    await manager._store.update(save)
    return JSONResponse({"connected": True}, headers={"Cache-Control": "no-store"})


@app.get("/me/channels")
async def me_channels(request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    return manager.list_channels_for_user(user_id=principal.user_id)


@app.post("/me/channels")
async def me_channel_create(request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=400, detail="Invalid JSON body") from e
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON body")
    try:
        created = await manager.create_user_channel(
            user_id=principal.user_id,
            name=str(body.get("name") or body.get("channelName") or ""),
            base_url=str(body.get("baseUrl") or ""),
            api_key=str(body.get("apiKey") or ""),
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    listed = manager.list_channels_for_user(user_id=principal.user_id)
    created_entry = next(
        (
            dict(item)
            for item in listed.get("channels", [])
            if isinstance(item, dict) and item.get("channelId") == created.channel_id
        ),
        None,
    )
    return {"ok": True, "channel": created_entry, **listed}


@app.post("/me/channels/{channel_id}/select")
async def me_channel_select(channel_id: str, request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    try:
        await manager.select_user_channel(user_id=principal.user_id, channel_id=channel_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    listed = manager.list_channels_for_user(user_id=principal.user_id)
    return {"ok": True, **listed}


@app.patch("/me/channels/{channel_id}")
async def me_channel_rename(channel_id: str, request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=400, detail="Invalid JSON body") from e
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON body")
    try:
        updated = await manager.update_user_channel(
            user_id=principal.user_id,
            channel_id=channel_id,
            name=str(body.get("newName") or body.get("name") or ""),
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    listed = manager.list_channels_for_user(user_id=principal.user_id)
    updated_entry = next(
        (
            dict(item)
            for item in listed.get("channels", [])
            if isinstance(item, dict) and item.get("channelId") == updated.channel_id
        ),
        None,
    )
    return {"ok": True, "channel": updated_entry, **listed}


@app.delete("/me/channels/{channel_id}")
async def me_channel_delete(channel_id: str, request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    try:
        deleted = await manager.delete_user_channel(user_id=principal.user_id, channel_id=channel_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    listed = manager.list_channels_for_user(user_id=principal.user_id)
    return {"ok": True, **deleted, **listed}


@app.put("/me/channels/{channel_id}/key")
async def me_channel_key_set(channel_id: str, request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=400, detail="Invalid JSON body") from e
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON body")
    try:
        result = await manager.set_user_channel_api_key(
            user_id=principal.user_id,
            channel_id=channel_id,
            api_key=str(body.get("apiKey") or ""),
            expected_base_url=body.get("expectedBaseUrl"),
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    listed = manager.list_channels_for_user(user_id=principal.user_id)
    return {"ok": True, **result, **listed}


@app.delete("/me/channels/{channel_id}/key")
async def me_channel_key_clear(channel_id: str, request: Request):
    principal = _console(request)
    manager = _get_manager_or_500()
    try:
        result = await manager.clear_user_channel_api_key(user_id=principal.user_id, channel_id=channel_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    listed = manager.list_channels_for_user(user_id=principal.user_id)
    return {"ok": True, **result, **listed}


@app.get("/admin/settings/gateway-api-access")
async def admin_gateway_api_access_get(request: Request):
    _http_require_admin(request)
    manager = _get_manager_or_500()
    return manager.get_gateway_openai_access_settings()


@app.put("/admin/settings/gateway-api-access")
async def admin_gateway_api_access_set(request: Request):
    _http_require_admin(request)
    manager = _get_manager_or_500()
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=400, detail="Invalid JSON body") from e
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON body")
    enabled: Optional[bool] = None
    if "enabled" in body:
        raw_enabled = body.get("enabled")
        if isinstance(raw_enabled, bool):
            enabled = raw_enabled
        elif isinstance(raw_enabled, str):
            lowered = raw_enabled.strip().lower()
            if lowered in {"true", "1", "yes", "on"}:
                enabled = True
            elif lowered in {"false", "0", "no", "off"}:
                enabled = False
            else:
                raise HTTPException(status_code=400, detail="Invalid 'enabled'")
        else:
            raise HTTPException(status_code=400, detail="Invalid 'enabled'")
    update_api_key = "apiKey" in body
    update_base_url = "baseUrl" in body
    if enabled is None and not update_api_key and not update_base_url:
        raise HTTPException(status_code=400, detail="Missing setting update")
    try:
        return await manager.set_gateway_openai_settings(
            enabled=enabled,
            api_key=None if body.get("apiKey") is None else str(body.get("apiKey") or ""),
            update_api_key=update_api_key,
            base_url=None if body.get("baseUrl") is None else str(body.get("baseUrl") or ""),
            update_base_url=update_base_url,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@app.get("/admin/usage")
async def admin_usage(request: Request):
    _http_require_admin(request)
    usage_store = _get_usage_store_or_500()

    owner_user_id: Optional[int] = None
    raw_user_id = request.query_params.get("user_id")
    if raw_user_id:
        try:
            owner_user_id = int(raw_user_id)
        except Exception as e:
            raise HTTPException(status_code=400, detail="Invalid 'user_id'") from e
        if owner_user_id <= 0:
            owner_user_id = None

    agent_id = str(request.query_params.get("agent_id") or "").strip() or None
    session_id = str(request.query_params.get("session_id") or "").strip() or None
    channel_id = str(request.query_params.get("channel_id") or "").strip() or None
    since_ms = _admin_usage_since_ms(request)
    raw_limit = request.query_params.get("limit") or ""
    try:
        limit = int(raw_limit) if raw_limit else 100
    except Exception as e:
        raise HTTPException(status_code=400, detail="Invalid 'limit'") from e

    summary = await asyncio.to_thread(
        usage_store.summarize,
        owner_user_id=owner_user_id,
        agent_id=agent_id,
        session_id=session_id,
        channel_id=channel_id,
        since_ms=since_ms,
    )
    events = await asyncio.to_thread(
        usage_store.list_events,
        owner_user_id=owner_user_id,
        agent_id=agent_id,
        session_id=session_id,
        channel_id=channel_id,
        since_ms=since_ms,
        limit=limit,
    )
    return {
        "ok": True,
        "filters": {
            "userId": owner_user_id,
            "agentId": agent_id,
            "sessionId": session_id,
            "channelId": channel_id,
            "sinceMs": since_ms,
            "limit": max(1, min(limit, 500)),
        },
        "summary": summary,
        "events": events,
    }


def _user_link(uid, state=None):
    links = (state or app.state.manager._store.state).telegram_console_links
    return next((l for k, l in links.items() if l.console_user_id == uid and str(l.telegram_user_id) == k), None)


@app.get("/me/telegram-link")
async def my_telegram(request: Request):
    uid = _console(request).user_id
    link = _user_link(uid)
    return {
        "linked": bool(link),
        "telegramUserId": link.telegram_user_id if link else None,
        "sessionId": link.session_id if link else None,
    }


@app.post("/me/telegram-link")
async def new_telegram_link(request: Request):
    uid = _console(request).user_id
    code = secrets.token_urlsafe(24)
    expires = _now_ms() + 600000

    def issue(st):
        if _user_link(uid, st):
            raise HTTPException(409, "Telegram already linked")
        st.telegram_codes[str(uid)] = LinkCode(hashlib.sha256(code.encode()).hexdigest(), expires)

    state = await app.state.manager._store.update(issue)
    # A gateway rollout must not erase the bot link, and switching tokens
    # must not send a new account code to the previous bot.
    fingerprint, _, username = state.telegram_bot_identity.partition(":")
    if fingerprint != _telegram_fingerprint(app.state.manager):
        username = None
    return JSONResponse(
        {"command": "/start " + code, "expiresAtMs": expires, "username": username or None},
        headers={"Cache-Control": "no-store"},
    )


@app.delete("/me/telegram-link")
async def unlink_telegram(request: Request):
    uid = _console(request).user_id

    def unlink(st):
        st.telegram_codes.pop(str(uid), None)
        st.telegram_console_links = {k: v for k, v in st.telegram_console_links.items() if v.console_user_id != uid}

    await app.state.manager._store.update(unlink)
    return {"ok": True}


def _telegram_fingerprint(manager):
    token = manager.get_effective_telegram_bot_token() or ""
    return hashlib.sha256(token.encode()).hexdigest()


def _telegram_auth(request):
    key = _admin_token()
    if not key or not hmac.compare_digest(
        request.headers.get("authorization", ""),
        "Bearer " + hmac.new(key.encode(), b"argus-telegram-v1", hashlib.sha256).hexdigest(),
    ):
        raise HTTPException(401, "Service authentication required")


def _telegram_owner(link):
    manager = app.state.manager
    if not link or manager.is_user_banned(link.console_user_id):
        return None
    return manager.get_console_user(link.console_user_id)


def _telegram_ws_principal(ws):
    # Short-lived single-use tickets are restricted to one pre-existing session.
    token = _extract_token(ws)
    if not token or not token.startswith("tg."):
        return _resolve_auth_principal_from_token(token)
    ticket = app.state.telegram_tickets.pop(token, None)
    if not ticket:
        return None
    expires, tid, uid, sid = ticket
    link = app.state.manager._store.state.telegram_console_links.get(str(tid))
    user = _telegram_owner(link)
    if (
        not user
        or user.user_id != uid
        or expires <= time.monotonic()
        or link.telegram_user_id != tid
        or link.session_id != sid
        or ws.query_params.get("session") != sid
    ):
        return None
    return RequestAuthPrincipal(kind="telegram", user=user)


class CatalogUnavailable(HTTPException):
    def __init__(self):
        super().__init__(503, "Codex model catalog unavailable")


async def _codex_catalog(manager, sid, *, live=None, refresh=False):
    """Use the same provider and model capabilities as the attached Codex client."""
    if manager._draining:
        raise HTTPException(503, "Gateway rolling deployment")
    manager._active_work += 1
    try:
        async with asyncio.timeout(30):
            if live is None:
                live, _ = await _ensure_live_fugue_session(sid, allow_create=False, refresh_catalog=refresh)
            if live.catalog_scope != _current_catalog_scope(sid):
                raise HTTPException(409, "Provider changed")
            await manager._ensure_initialized(live)
            models = {}
            default = None
            cursor = None
            seen = set()
            while True:
                page = await manager._rpc(live, "model/list", {"cursor": cursor, "limit": 100})
                for item in page["data"]:
                    model = _normalize_agent_model(item.get("model") or item.get("id"))
                    if not model or item.get("hidden"):
                        continue
                    efforts = [
                        e["reasoningEffort"]
                        for e in item.get("supportedReasoningEfforts", [])
                        if re.fullmatch(r"[a-zA-Z0-9_-]{1,40}", e.get("reasoningEffort") or "")
                    ]
                    preferred = item.get("defaultReasoningEffort")
                    models[model] = (efforts, preferred if preferred in efforts else next(iter(efforts), None))
                    if item.get("isDefault"):
                        default = model
                cursor = page.get("nextCursor")
                if not cursor:
                    break
                if cursor in seen or len(seen) >= 50:
                    raise ValueError("Invalid catalog pagination")
                seen.add(cursor)
            if not models:
                log.warning("Codex returned no selectable models session=%s", sid)
                raise CatalogUnavailable()
            native_default = default or next(iter(models))
            policy = manager._store.state
            # Keep native order for unranked entries. Never advertise a model
            # absent from the workspace's provider, even a global default.
            if policy.model_order:
                models = {m: models[m] for m in policy.model_order if m in models} | models
            if policy.default_model in models:
                return models, policy.default_model, models[policy.default_model][1]
            # Only the model and effort leave the gateway, never the full config.
            config = (await manager._rpc(live, "config/read", {"cwd": "/workspace", "excludeOrigins": True}))["config"]
            model = config.get("model")
            if model not in models:
                model = native_default
            efforts, effort = models[model]
            if config.get("model_reasoning_effort") in efforts:
                effort = config["model_reasoning_effort"]
            return models, model, effort
    except HTTPException:
        raise
    except Exception as exc:
        log.warning("Codex catalog unavailable session=%s error=%s", sid, type(exc).__name__)
        raise CatalogUnavailable() from None
    finally:
        manager._active_work -= 1


def _telegram_model_scope(manager, uid, sid):
    state = manager._get_user_channel_state_for_user(user_id=uid)
    channel = manager._current_channel_id_for_user_state(user_state=state)
    return hashlib.sha256(f"{uid}:{sid}:{channel}:{_current_catalog_scope(sid)}".encode()).hexdigest()[:32]


async def _telegram_models(manager, link, sid, body):
    uid = link.console_user_id
    scope = _telegram_model_scope(manager, uid, sid)
    saved = link.session_models.get(sid, {})
    try:
        catalog, default_model, default_effort = await _codex_catalog(
            manager, sid, refresh=body["action"] == "models" and body.get("refresh") is True
        )
    except CatalogUnavailable:
        # A catalog outage must not discard a chat. Only reuse an explicit
        # selection for this same binding, workspace and provider. A successful
        # catalog that no longer offers the selection still requires reselecting.
        if body["action"] != "chat":
            raise
        if saved.get("scope") == scope and saved.get("model"):
            return scope, saved, {"model": saved["model"], "effort": saved.get("effort")}
        return scope, saved, {}
    model, effort = default_model, default_effort
    if saved.get("scope") == scope and saved.get("model"):
        selected, level = saved["model"], saved.get("effort")
        if selected in catalog and (level in catalog[selected][0] or (not level and not catalog[selected][0])):
            model, effort = selected, level
        elif body["action"] == "chat":
            raise HTTPException(412, "Reselect a supported model and effort")

    # Bind each callback to the account, workspace, provider and current selection.
    # Regenerate from the live catalog on a tap rather than accepting raw IDs.
    def choice(kind, name, level):
        data = [scope, model, effort, kind, name, level]
        return hashlib.sha256(json.dumps(data).encode()).hexdigest()[:32]

    if body["action"] == "select_model":
        token = body.get("choice")
        options = {choice("model", m, d): (m, d) for m, (_, d) in catalog.items()}
        options.update({choice("effort", model, e): (model, e) for e in catalog[model][0]})
        options[choice("default", default_model, default_effort)] = (None, None)
        if not isinstance(token, str) or token not in options:
            raise HTTPException(409, "Model selection changed")
        model, effort = options[token]
        saved = {"scope": scope, "model": model, "effort": effort}
        if not model:
            model, effort = default_model, default_effort
    result = {"model": model, "effort": effort}
    if body["action"] != "chat":
        result.update(
            models=[{"id": m, "choice": choice("model", m, d)} for m, (_, d) in catalog.items()],
            efforts=[{"id": e, "choice": choice("effort", model, e)} for e in catalog[model][0]],
            supportsPersistent=any("persistent" in levels for levels, _ in catalog.values()),
            defaultChoice=choice("default", default_model, default_effort),
        )
    return scope, saved, result


@app.post("/internal/telegram")
async def telegram_bridge(request: Request, body: dict = Body(...)):
    _telegram_auth(request)
    manager = app.state.manager
    action = body.get("action")
    if action == "config":
        return JSONResponse(
            {"token": manager.get_effective_telegram_bot_token()}, headers={"Cache-Control": "no-store"}
        )
    if action == "ready":
        username = str(body.get("username") or "")
        if not re.fullmatch(r"[A-Za-z0-9_]{1,64}", username):
            raise HTTPException(400, "Invalid Telegram username")

        def remember_bot(st):
            st.telegram_bot_identity = _telegram_fingerprint(manager) + ":" + username

        await manager._store.update(remember_bot)
        return {"ok": True}
    tid = body.get("telegramUserId")
    update = body.get("updateId")
    if type(tid) != int or tid <= 0 or type(update) != int or update < 0:
        raise HTTPException(400, "Invalid Telegram update")
    key = str(tid)
    if action == "link":
        digest = hashlib.sha256(str(body.get("code") or "").encode()).hexdigest()

        def claim(st):
            uid = next(
                (
                    int(k)
                    for k, v in st.telegram_codes.items()
                    if v.expires > _now_ms() and hmac.compare_digest(v.digest, digest)
                ),
                None,
            )
            if (
                not uid
                or key in st.telegram_console_links
                or _user_link(uid, st)
                or not manager.get_console_user(uid)
                or manager.is_user_banned(uid)
            ):
                raise HTTPException(409, "Link unavailable")
            st.telegram_codes.pop(str(uid))
            st.telegram_console_links[key] = TelegramLink(tid, uid, recent=(update,))

        await manager._store.update(claim)
        return {"linked": True}
    link = manager._store.state.telegram_console_links.get(key)
    user = _telegram_owner(link)
    if not user or link.telegram_user_id != tid:
        raise HTTPException(403, "Link required")
    uid = user.user_id
    if action in ("providers", "select_provider"):
        # Callback IDs are scoped to the linked account. Never send keys,
        # endpoint URLs, upstream errors or console credentials to Telegram.
        def providers():
            return [
                {
                    "name": item["name"],
                    "id": item["channelId"],
                    "ready": item["ready"],
                    "selected": item["selected"],
                    # Keep the entire button under Telegram's 64-byte limit, including legacy channel IDs.
                    "choice": hashlib.sha256(f"{uid}:{item['channelId']}".encode()).hexdigest()[:32],
                }
                for item in manager.list_channels_for_user(user_id=uid)["channels"]
                if item["enabledForUser"]
            ]

        if action == "select_provider":
            if update in link.recent:
                return {"duplicate": True}
            channel = next((p["id"] for p in providers() if p["choice"] == body.get("choice") and p["ready"]), None)
            if not channel:
                raise HTTPException(409, "Provider unavailable")

            def choose(st):
                if st.telegram_console_links.get(key) != link or manager.is_user_banned(uid):
                    raise HTTPException(409, "Selection changed")
                try:
                    manager._select_channel(st, uid, channel)
                except ValueError:
                    raise HTTPException(409, "Provider unavailable") from None
                st.telegram_console_links[key] = replace(link, recent=(*link.recent[-63:], update))

            await manager._store.update(choose)
        return {"providers": providers(), "account": str(uid)}
    if action == "verify":
        # Linking can change while an inference is running. Only deliver to
        # the original binding and the selected thread.
        sid = link.session_id
        if (
            not sid
            or body.get("sessionId") != sid
            or update not in link.recent
            or not body.get("threadId")
            or link.threads.get(sid) != body["threadId"]
            or not manager.can_user_access_session(user_id=uid, session_id=sid)
            or manager.session_deletion_pending(sid)
        ):
            raise HTTPException(409, "Selection changed")
        return {"ok": True}
    if action == "remember":
        sid = body.get("sessionId")
        thread = body.get("threadId")
        if (
            not sid
            or sid != link.session_id
            or update not in link.recent
            or not isinstance(thread, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", thread)
            or not manager.can_user_access_session(user_id=uid, session_id=sid)
        ):
            raise HTTPException(409, "Selection changed")

        def remember(st):
            if st.telegram_console_links.get(key) != link:
                raise HTTPException(409, "Selection changed")
            st.telegram_console_links[key] = replace(link, threads={**link.threads, sid: thread})

        await manager._store.update(remember)
        return {"ok": True}
    if action not in ("list", "select", "new", "chat", "models", "select_model"):
        raise HTTPException(400, "Unknown action")
    if update in link.recent:
        return {"duplicate": True}
    sessions = []
    # Inline confirmations belong to the exact menu and workspace from
    # which they were opened. A later chat, selection or menu invalidates them.
    confirm = action == "new" and ("expectedSessionId" in body or "expectedUpdateId" in body)
    if confirm and (
        not link.session_id
        or link.session_id != body.get("expectedSessionId")
        or not link.recent
        or type(body.get("expectedUpdateId")) is not int
        or body["expectedUpdateId"] != link.recent[-1]
    ):
        raise HTTPException(409, "Selection changed")
    if action in ("list", "select") or confirm or not link.session_id:
        sessions = [
            {"id": r["sessionId"], "name": r.get("name") or ""}
            for r in await _list_managed_sessions()
            if manager.can_user_access_session(user_id=uid, session_id=r["sessionId"])
            and r.get("status") not in ("disabled", "deleting", "delete_failed")
        ]
    ids = {s["id"] for s in sessions}
    sid = link.session_id
    threads = dict(link.threads)
    if link.legacy_selection:
        previous, main_thread = link.legacy_selection
        if previous in ids:
            sid = previous
            if main_thread:
                threads[previous] = main_thread
    if action == "select":
        sid = body.get("sessionId")
        if sid not in ids:
            raise HTTPException(404, "Unknown session")
    if not sid and len(ids) == 1:
        sid = next(iter(ids))
    if sid and (
        not manager.can_user_access_session(user_id=uid, session_id=sid) or manager.session_deletion_pending(sid)
    ):
        sid = None
    if action == "list" and sid not in ids:
        sid = None
    if action == "new":
        if confirm and sid not in ids:
            raise HTTPException(404, "Unknown session")
        threads.pop(sid, None)

    settings = link.session_models
    selection = {}
    scope = None
    picking = action in ("models", "select_model")
    if picking and (not sid or sid != link.session_id or sid != body.get("sessionId")):
        raise HTTPException(409, "Workspace changed")
    if picking or (action == "chat" and sid and (sid in settings or manager._store.state.default_model)):
        scope, saved, selection = await _telegram_models(manager, link, sid, body)
        if action == "select_model":
            settings = {**settings, sid: saved}

    def save(st):
        if st.telegram_console_links.get(key) != link or manager.is_user_banned(uid):
            raise HTTPException(409, "Selection changed")
        if scope and (
            not manager.can_user_access_session(user_id=uid, session_id=sid)
            or manager.session_deletion_pending(sid)
            or scope != _telegram_model_scope(manager, uid, sid)
        ):
            raise HTTPException(409, "Workspace changed")
        st.telegram_console_links[key] = replace(
            link, session_id=sid, threads=threads, session_models=settings,
            recent=(*link.recent[-63:], update), legacy_selection=None
        )

    await manager._store.update(save)
    result = {"sessions": sessions, "sessionId": sid, "threadId": threads.get(sid)}
    if selection:
        result.update(selection)
    elif sid and (saved := settings.get(sid)) and saved.get("scope") == _telegram_model_scope(manager, uid, sid):
        result.update(model=saved.get("model"), effort=saved.get("effort"))
    if action == "list":
        result["menuVersion"] = update
    if action == "chat" and sid:
        now = time.monotonic()
        ticket = "tg." + secrets.token_urlsafe(32)
        app.state.telegram_tickets = {k: v for k, v in app.state.telegram_tickets.items() if v[0] > now}
        app.state.telegram_tickets[ticket] = (now + 45, tid, uid, sid)
        result["ticket"] = ticket
    return result


@app.get("/admin/sessions")
async def admin_sessions(request: Request, deletionsOnly: bool = False):
    _http_require_admin(request)
    manager = app.state.manager
    return {
        "sessions": [
            {**row, "ownerUserId": manager.get_owner_user_id_for_session(row["sessionId"])}
            for row in await _list_managed_sessions(deletions_only=deletionsOnly, include_usage=True)
        ]
    }


@app.delete("/admin/sessions/{session_id}")
async def admin_delete_session(session_id: str, request: Request):
    return await _delete_session(session_id, request, admin=True)


async def _sessions_by_owner(*, include_usage: bool = False):
    # Use the same pinned identities and visibility rules as the session directory.
    # A missing inventory must not turn every user's count into a misleading zero.
    try:
        rows = await asyncio.wait_for(_list_managed_sessions(include_usage=include_usage), timeout=5)
    except (RuntimeError, asyncio.TimeoutError) as exc:
        log.warning("Session counts unavailable: %s", type(exc).__name__)
        return None
    manager = app.state.manager
    grouped = {}
    for row in rows:
        if row.get("status") != "deleting":
            owner = manager.get_owner_user_id_for_session(row["sessionId"])
            grouped.setdefault(owner, []).append(row)
    return grouped


def _resource_totals(rows):
    totals, samples = {}, {}
    for key in ("diskBytes", "cpuMillicores", "memoryBytes"):
        values = [r["resourceUsage"][key] for r in rows if key in r.get("resourceUsage", {})]
        if values or not rows:
            totals[key] = sum(values)
        if len(values) < len(rows):
            samples[key] = len(values)
    return {"resourceUsage": totals, "resourceSamples": samples}


def _user_summary(manager, user, usage, grouped, include_usage):
    uid = user.user_id
    sessions = grouped.get(uid, []) if grouped is not None else None
    limits = manager._store.state.user_limits.get(str(uid)) or PersistedUserLimits()
    state = manager._get_user_channel_state_for_user(user_id=uid)
    link = _user_link(uid)
    return {
        **user.to_public_json(),
        "banned": limits.banned,
        "maxSessions": limits.max_agents,
        "defaultMaxSessions": _developer_max_managed_sessions(),
        "sessionCount": len(sessions) if sessions is not None else None,
        **(_resource_totals(sessions) if include_usage and sessions is not None else {}),
        "gatewayAccess": manager._builtin_channel_access_override_for_user_state(
            user_state=state, channel_id=CHANNEL_ID_GATEWAY
        )
        or "inherit",
        "usage24h": usage.get(uid, {"requestCount": 0, "totalTokens": 0}),
        "telegramProfile": {"userId": link.telegram_user_id} if link else None,
    }


@app.get("/admin/users")
async def admin_users(request: Request, includeResources: bool = True):
    _http_require_admin(request)
    manager = app.state.manager
    usage, grouped = await asyncio.gather(
        asyncio.to_thread(app.state.usage_store.summarize_by_user, since_ms=_now_ms() - 86400000),
        _sessions_by_owner(include_usage=includeResources),
    )
    totals = None
    if includeResources and grouped is not None:
        # Include unowned sessions too, independently of user/token filters.
        rows = [row for group in grouped.values() for row in group]
        totals = {"sessionCount": len(rows), **_resource_totals(rows)}
    return {
        "ok": True,
        "sessionTotals": totals,
        "users": [
            _user_summary(manager, user, usage, grouped, includeResources)
            for user in manager._store.state.console_users.values()
        ],
    }


@app.get("/admin/overview")
async def admin_overview(request: Request):
    principal = _http_require_admin(request)
    manager = app.state.manager
    day, grouped = await asyncio.gather(
        asyncio.to_thread(app.state.usage_store.summarize, since_ms=_now_ms() - 86400000),
        _sessions_by_owner(),
    )
    state = manager._store.state
    return {
        "ok": True,
        "version": ARGUS_VERSION,
        "modelSettings": {"order": state.model_order, "defaultModel": state.default_model},
        "modelSources": [
            {"id": row["sessionId"], "name": row.get("name") or row["sessionId"]}
            for row in (grouped or {}).get(principal.user_id, [])
            if principal.user_id and row.get("status") not in ("disabled", "delete_failed")
        ],
        "totals": {
            "userCount": len(state.console_users),
            "sessionCount": sum(map(len, grouped.values())) if grouped is not None else None,
            "channelCount": len(CHANNEL_IDS_BUILTIN)
            + sum(len(s.custom_channels) for s in state.user_channels.values()),
        },
        "usage24h": day,
    }


@app.get("/me/usage")
async def my_usage(request: Request):
    user_id = _console(request).user_id
    summary = await asyncio.to_thread(
        app.state.usage_store.summarize, owner_user_id=user_id, since_ms=_now_ms() - 86400000
    )
    return {"ok": True, "summary": summary}


@app.get("/admin/settings/models")
async def admin_model_catalog(request: Request, sessionId: str):
    user = _http_require_admin(request)
    manager = app.state.manager
    sid = _normalize_runtime_session_id(sessionId)
    if not sid or not manager.can_user_access_session(user_id=user.user_id, session_id=sid) or manager.session_deletion_pending(sid):
        raise HTTPException(404, "Workspace unavailable")
    catalog, _, _ = await _codex_catalog(manager, sid)
    return {"models": list(catalog)}


@app.put("/admin/settings/models")
async def admin_model_settings(request: Request, body: dict = Body(...)):
    _http_require_admin(request)
    order = body.get("order")
    default = body.get("defaultModel")
    if (
        set(body) != {"order", "defaultModel"}
        or not isinstance(order, list)
        or len(order) > 500
        or any(not isinstance(m, str) or not m or m != _normalize_agent_model(m) for m in order)
        or len(set(order)) != len(order)
        or (default is not None and default not in order)
    ):
        raise HTTPException(400, "Invalid model settings")

    def save(st):
        st.model_order = tuple(order)
        st.default_model = default

    await app.state.manager._store.update(save)
    return {"order": order, "defaultModel": default}


def _admin_target(request: Request, user_id: int):
    _http_require_admin(request)
    manager = app.state.manager
    user = manager.get_console_user(user_id)
    if not user:
        raise HTTPException(404, "Unknown user")
    return manager, user


@app.patch("/admin/users/{user_id}/limits")
async def update_limits(request: Request, user_id: int, body: dict = Body(...)):
    manager, user = _admin_target(request, user_id)
    limit = body.get("maxSessions", body.get("maxAgents"))
    if not set(body).intersection({"maxSessions", "maxAgents"}) or (
        limit is not None and (type(limit) != int or not 1 <= limit <= 100000)
    ):
        raise HTTPException(400, "Expected a positive session limit or null")

    def write(st):
        prev = st.user_limits.get(str(user_id)) or PersistedUserLimits()
        st.user_limits[str(user_id)] = replace(prev, max_agents=limit, updated_at_ms=_now_ms())

    await manager._store.update(write)
    return {"ok": True, "maxSessions": limit}


@app.put("/admin/users/{user_id}/ban")
async def update_ban(request: Request, user_id: int, body: dict = Body(...)):
    manager, user = _admin_target(request, user_id)
    flag = body.get("banned")
    if type(flag) != bool:
        raise HTTPException(400, "Expected a boolean")
    if flag and user.is_admin:
        raise HTTPException(403, "Cannot suspend an administrator")

    def write(st):
        prev = st.user_limits.get(str(user_id)) or PersistedUserLimits()
        st.user_limits[str(user_id)] = replace(prev, banned=flag, updated_at_ms=_now_ms())
        if flag:
            st.console_sessions = {k: v for k, v in st.console_sessions.items() if v.user_id != user_id}

    await manager._store.update(write)
    if flag:
        for sid in manager.list_session_ids_for_user(user_id=user_id):
            live = app.state.sessions.get(sid)
            if live:
                await live.close_attached_websockets(code=1008, reason="Account suspended")
    return {"ok": True, "banned": flag}


def _admin_channel_target(request: Request, user_id: int, channel_id: str):
    manager, _ = _admin_target(request, user_id)
    # Unlike personal shortcuts, an admin operation must match the exact ID
    # shown for this user, never a similarly named channel.
    state = manager._get_user_channel_state_for_user(user_id=user_id)
    if channel_id not in CHANNEL_IDS_BUILTIN and channel_id not in state.custom_channels:
        raise HTTPException(404, "Unknown channel")
    return manager


async def _admin_channel_fields(request: Request, *, creating=False):
    # Avoid echoing malformed key material in a validation response.
    try:
        fields = await request.json()
    except ValueError:
        raise HTTPException(400, "Invalid JSON body") from None
    editable = {"name", "baseUrl", "apiKey"}
    if (
        not isinstance(fields, dict)
        or not editable.intersection(fields)
        or (creating and set(fields) != editable)
        or set(fields) - editable - {"expectedBaseUrl"}
        or any(not isinstance(value, str) for value in fields.values())
    ):
        raise HTTPException(400, "Invalid channel settings")
    return fields


@app.get("/admin/users/{user_id}/channels")
async def admin_channels(request: Request, user_id: int):
    manager, _ = _admin_target(request, user_id)
    return manager.list_channels_for_user(user_id=user_id)


@app.post("/admin/users/{user_id}/channels")
async def admin_channel_create(request: Request, user_id: int):
    manager, _ = _admin_target(request, user_id)
    fields = await _admin_channel_fields(request, creating=True)
    try:
        created = await manager.create_user_channel(
            user_id=user_id,
            name=fields["name"],
            base_url=fields["baseUrl"],
            api_key=fields["apiKey"],
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"createdChannelId": created.channel_id, **manager.list_channels_for_user(user_id=user_id)}


@app.patch("/admin/users/{user_id}/channels/{channel_id}")
async def admin_channel_update(request: Request, user_id: int, channel_id: str):
    manager = _admin_channel_target(request, user_id, channel_id)
    fields = await _admin_channel_fields(request)
    try:
        await manager.update_user_channel(
            user_id=user_id,
            channel_id=channel_id,
            name=fields.get("name"),
            base_url=fields.get("baseUrl"),
            api_key=fields.get("apiKey"),
            expected_base_url=fields.get("expectedBaseUrl"),
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return manager.list_channels_for_user(user_id=user_id)


@app.post("/admin/users/{user_id}/channels/{channel_id}/select")
async def admin_channel_select(request: Request, user_id: int, channel_id: str):
    manager = _admin_channel_target(request, user_id, channel_id)
    try:
        await manager.select_user_channel(user_id=user_id, channel_id=channel_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return manager.list_channels_for_user(user_id=user_id)


@app.delete("/admin/users/{user_id}/channels/{channel_id}")
async def admin_channel_delete(request: Request, user_id: int, channel_id: str):
    manager = _admin_channel_target(request, user_id, channel_id)
    try:
        await manager.delete_user_channel(user_id=user_id, channel_id=channel_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return manager.list_channels_for_user(user_id=user_id)


@app.delete("/admin/users/{user_id}/channels/{channel_id}/key")
async def admin_channel_clear_key(request: Request, user_id: int, channel_id: str):
    manager = _admin_channel_target(request, user_id, channel_id)
    try:
        await manager.clear_user_channel_api_key(user_id=user_id, channel_id=channel_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return manager.list_channels_for_user(user_id=user_id)


@app.put("/admin/users/{user_id}/channels/{channel_id}/access")
async def set_channel_access(request: Request, user_id: int, channel_id: str, body: dict = Body(...)):
    manager, _ = _admin_target(request, user_id)
    mode = body.get("accessMode")
    if mode not in ("inherit", "allow", "deny"):
        raise HTTPException(400, "Invalid access mode")
    try:
        return await manager.set_user_builtin_channel_access(user_id=user_id, channel_id=channel_id, access_mode=mode)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@app.get("/admin/settings/telegram-bot-token")
async def telegram_status(request: Request):
    _http_require_admin(request)
    return app.state.manager.get_telegram_bot_token_settings()


@app.get("/sessions")
async def list_sessions(request: Request, deletionsOnly: bool = False):
    principal = _http_require_auth(request)
    rows = await _list_managed_sessions(deletions_only=deletionsOnly)
    return {"sessions": [row for row in rows if _principal_can_access_session(principal, row["sessionId"])]}


@app.delete("/sessions/{session_id}")
async def delete_session(session_id: str, request: Request):
    return await _delete_session(session_id, request, admin=False)


async def _delete_session(session_id: str, request: Request, *, admin: bool):
    principal = _http_require_admin(request) if admin else _http_require_auth(request)
    if admin and not (request.query_params.get("expectedContainerId") or "").strip():
        raise HTTPException(400, "A pinned container ID is required")
    sid = _normalize_runtime_session_id(session_id)
    manager = app.state.manager
    if (
        not sid
        or sid in manager._store.state.blocked
        or (not admin and not _principal_can_access_session(principal, sid))
    ):
        raise HTTPException(status_code=404, detail="Session not found")
    if manager._draining:
        raise HTTPException(status_code=503, detail="Gateway rolling deployment")
    try:
        with _latency_span("session_delete_accept", session_id=sid):
            lock = await _session_provision_lock(sid)
            # A duplicate confirmation checks the already committed identity
            # without waiting for the worker to finish removing the application.
            async with nullcontext() if manager.session_deletion_pending(sid) else lock:
                await manager.queue_fugue_session_deletion(
                    sid,
                    expected_container_id=request.query_params.get("expectedContainerId"),
                    prefer_async=request.headers.get("prefer", "").strip().lower() == "respond-async",
                )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Session not found") from exc
    return JSONResponse(status_code=202, content={"ok": True, "sessionId": sid, "status": "deleting"})


@app.get("/healthz")
async def healthz():
    return {"ok": True}


def _readyz_checks_sync() -> dict[str, Any]:
    _fugue_preflight_runtime_image_sync(_fugue_cfg())
    return {"fugueRuntimeImage": {"ok": True}}


@app.get("/readyz")
async def readyz():
    try:
        checks = await asyncio.to_thread(_readyz_checks_sync)
    except Exception as e:
        log.warning("Ready check failed: %s", _runtime_error_category(e))
        return JSONResponse(
            status_code=503,
            content={
                "ok": False,
                "checks": {
                    "fugueRuntimeImage": {
                        "ok": False,
                        "errorClass": _runtime_error_category(e),
                    }
                },
            },
        )
    return {"ok": True, "checks": checks}


@app.get("/")
async def index():
    return PlainTextResponse("Argus gateway is running. Optional web UI runs separately (see README.md).")


@app.get("/auth/status")
async def auth_status():
    manager = _get_manager_or_500()
    user_count = manager.count_console_users()
    return {
        "ok": True,
        "hasUsers": user_count > 0,
        "userCount": user_count,
        "allowRegistration": _allow_registration(),
        "requireInvite": _registration_requires_invite(),
    }


@app.get("/auth/me")
async def auth_me(request: Request):
    principal = _http_require_auth(request)
    if principal.user is None:
        raise HTTPException(status_code=403, detail="Console session required")
    return {"ok": True, "user": principal.user.to_public_json()}


@app.post("/auth/register")
async def auth_register(request: Request):
    _enforce_auth_rate_limit(request=request, action="register")
    manager = _get_manager_or_500()
    if not _allow_registration():
        raise HTTPException(status_code=403, detail="Registration is disabled")
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=400, detail="Invalid JSON body") from e
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON body")

    email = str(body.get("email") or "")
    password = body.get("password")
    invite_code = str(body.get("inviteCode") or "").strip() or None
    expected_invite = _registration_invite_code()
    if expected_invite is not None and not hmac.compare_digest(invite_code or "", expected_invite):
        raise HTTPException(status_code=403, detail="Invalid invite code")
    try:
        user = await manager.register_console_user(email=email, password=password)
        _session, token = await manager.issue_console_session(user_id=user.user_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return {
        "ok": True,
        "user": user.to_public_json(),
        "sessionToken": token,
    }


@app.post("/auth/login")
async def auth_login(request: Request):
    _enforce_auth_rate_limit(request=request, action="login")
    manager = _get_manager_or_500()
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=400, detail="Invalid JSON body") from e
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON body")

    email = str(body.get("identity") or body.get("username") or body.get("email") or "")
    password = body.get("password")
    try:
        user = manager.authenticate_console_user(email=email, password=password)
        _session, token = await manager.issue_console_session(user_id=user.user_id)
    except PermissionError as e:
        raise HTTPException(status_code=401, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    user_after = manager.get_console_user(user.user_id) or user
    return {"ok": True, "user": user_after.to_public_json(), "sessionToken": token}


@app.post("/auth/logout")
async def auth_logout(request: Request):
    principal = _http_require_auth(request)
    if principal.session is None:
        raise HTTPException(status_code=403, detail="Console session required")
    token = _extract_token_http(request)
    await _get_manager_or_500().revoke_console_session(token=token)
    return {"ok": True}


def _build_openai_proxy_usage_context(
    manager: SessionManager,
    *,
    session_id: Optional[str],
    target: dict[str, Any],
    body: Any,
    upstream_url: Optional[str] = None,
    proxy_path: str = "/responses",
) -> dict[str, Any]:
    scoped_session_id = str(session_id or "").strip() or None
    requested_model = ""
    if isinstance(body, dict):
        requested_model = str(body.get("model") or "").strip()
    return {
        "createdAtMs": _now_ms(),
        "sessionId": scoped_session_id,
        "agentId": manager.get_agent_id_for_session(scoped_session_id or ""),
        "ownerUserId": _usage_int(target.get("ownerUserId")) or None,
        "channelId": str(target.get("channelId") or "").strip() or None,
        "channelName": str(target.get("name") or target.get("channelId") or "").strip() or None,
        "requestedModel": requested_model or None,
        "provider": "openai.responses",
        "upstreamUrl": str(upstream_url or target.get("upstreamUrl") or "").strip() or None,
        "proxyPath": proxy_path,
        "requestStream": bool(isinstance(body, dict) and body.get("stream")),
    }


def _enforce_openai_proxy_limits(*, target: dict[str, Any]) -> None:
    owner_user_id = _usage_int(target.get("ownerUserId")) or None
    if not isinstance(owner_user_id, int) or owner_user_id <= 0:
        return
    rate_limit = _user_api_rate_limit_per_minute()
    if rate_limit > 0:
        _enforce_fixed_window_limit(
            key=f"user:responses:{owner_user_id}",
            limit=rate_limit,
            window_ms=USER_RATE_LIMIT_WINDOW_MS,
            detail="Developer API rate limit exceeded",
        )
    monthly_quota = _developer_monthly_token_quota()
    if not isinstance(monthly_quota, int) or monthly_quota <= 0:
        return
    usage_store = _get_usage_store_or_500()
    try:
        total_tokens = usage_store.monthly_tokens(owner_user_id, _month_start_ms())
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Usage accounting unavailable") from exc
    if total_tokens >= monthly_quota:
        raise HTTPException(
            status_code=429,
            detail=f"Monthly token quota exceeded ({monthly_quota})",
        )


def _record_openai_proxy_usage(event: dict[str, Any], payload: Any = None) -> None:
    usage_store: Optional[UsageLedgerStore] = getattr(app.state, "usage_store", None)
    if usage_store is None:
        return
    try:
        snapshot = _normalize_recorded_openai_usage(payload) if payload is not None else {}
        recorded = dict(event)
        for key, value in snapshot.items():
            if value in (None, "", 0):
                continue
            recorded[key] = value
        if not recorded.get("model") and recorded.get("requestedModel"):
            recorded["model"] = recorded.get("requestedModel")
        usage_store.record(recorded)
    except Exception:
        log.exception("Failed to record OpenAI proxy usage")


def _openai_responses_child_url(upstream_url: str, child_path: str) -> str:
    base = str(upstream_url or "").strip()
    child = str(child_path or "").strip().strip("/")
    if not child:
        return base
    try:
        parsed = urllib.parse.urlparse(base)
    except Exception:
        return ""
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.query or parsed.fragment:
        return ""
    path = parsed.path.rstrip("/")
    if not path:
        return ""
    return urllib.parse.urlunparse((parsed.scheme, parsed.netloc, f"{path}/{child}", "", "", ""))


def _resolve_request_openai_proxy_target(request: Request) -> tuple[SessionManager, dict[str, Any]]:
    manager = _get_manager_or_500()
    scoped_session_id = getattr(request.state, "openai_scoped_session_id", None)
    if not scoped_session_id or not manager.model_access_allowed(scoped_session_id):
        raise HTTPException(status_code=403, detail="Session unavailable")
    try:
        target = manager.resolve_openai_proxy_target_for_session(str(scoped_session_id or ""))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e)) from e
    return manager, target


def _catalog_scope(sid: str, target: dict[str, Any]) -> Optional[str]:
    # Codex caches by provider URL and credential. The Pod's own credential stays
    # constant when the user switches channels or rotates the upstream key.
    if target.get("baseUrl") not in ZERO_ZERO_CODEX_CATALOG_BASE_URLS or not target.get("apiKey"):
        return None
    master = os.getenv("ARGUS_OPENAI_TOKEN") or os.getenv("ARGUS_TOKEN")
    if not master:
        return None
    identity = [sid, target.get("ownerUserId"), target.get("channelId"), target["baseUrl"], target["apiKey"]]
    message = b"argus/catalog/v1\0" + json.dumps(identity, separators=(",", ":")).encode()
    return hmac.digest(master.encode(), message, "sha256").hex()[:32]


def _current_catalog_scope(sid: str) -> Optional[str]:
    manager = getattr(app.state, "manager", None)
    if manager is None:
        return None
    try:
        return _catalog_scope(sid, manager.resolve_openai_proxy_target_for_session(sid))
    except (ValueError, RuntimeError):
        return None


@app.head("/openai/v1/models")
def openai_codex_catalog_capability(request: Request) -> Response:
    """Check the current channel without calling a provider or returning its credentials."""
    _openai_proxy_require_token(request)
    _, target = _resolve_request_openai_proxy_target(request)
    scope = _catalog_scope(request.state.openai_scoped_session_id, target)
    headers = {"Cache-Control": "private, no-store"}
    if scope:
        headers["X-Argus-Catalog"] = scope
    return Response(status_code=204, headers=headers)


@app.get("/openai/v1/models")
def openai_codex_models_proxy(request: Request) -> Response:
    _openai_proxy_require_token(request)
    query = request.query_params
    client_version = query.get("client_version", "")
    scope = query.get("argus_catalog")
    if (
        len(query.multi_items()) != (2 if scope is not None else 1)
        or not re.fullmatch(r"[A-Za-z0-9._+-]{1,80}", client_version)
        or (scope is not None and not re.fullmatch(r"[a-f0-9]{32}", scope))
    ):
        raise HTTPException(status_code=400, detail="Expected one valid client_version")

    _, target = _resolve_request_openai_proxy_target(request)
    # Older runtimes send only client_version. A scoped request must never
    # populate an earlier provider's cache with another provider's catalog.
    if scope is not None and scope != _catalog_scope(request.state.openai_scoped_session_id, target):
        raise HTTPException(status_code=403, detail="Model channel changed. Reconnect Codex.")
    base_url = target.get("baseUrl")
    if base_url not in ZERO_ZERO_CODEX_CATALOG_BASE_URLS:
        raise HTTPException(status_code=404, detail="No Codex catalog for this channel")
    api_key = _normalize_channel_api_key(target.get("apiKey"))
    if not api_key:
        raise HTTPException(status_code=503, detail="Model catalog upstream is not configured")

    # Keep catalog requests on the session's 0-0 channel and credential.
    # The native endpoint retains Codex metadata, including custom model settings.
    catalog_limit = 8 * 1024 * 1024
    try:
        with requests.get(
            f"{base_url}/codex/models",
            params={"client_version": client_version},
            headers={"Authorization": f"Bearer {api_key}", "Accept": "application/json"},
            allow_redirects=False,
            stream=True,
            timeout=(3, 10),
        ) as upstream:
            if upstream.status_code != 200:
                raise HTTPException(status_code=502, detail="Model catalog upstream is unavailable")
            content = bytearray()
            for chunk in upstream.iter_content(chunk_size=65536):
                if len(content) + len(chunk) > catalog_limit:
                    raise HTTPException(status_code=502, detail="Model catalog upstream response is too large")
                content.extend(chunk)
        payload = json.loads(content)
    except (requests.RequestException, ValueError, RecursionError) as e:
        raise HTTPException(status_code=502, detail="Model catalog upstream response is invalid") from e
    if not isinstance(payload, dict) or not isinstance(payload.get("models"), list):
        raise HTTPException(status_code=502, detail="Model catalog upstream did not return a Codex catalog")
    return Response(
        content=bytes(content), media_type="application/json", headers={"Cache-Control": "private, no-store"}
    )


def _forward_openai_responses_request(request: Request, body: Any, *, child_path: str = "") -> Response:
    _openai_proxy_require_token(request)

    if request.url.query:
        raise HTTPException(status_code=403, detail="Query strings are not allowed on this endpoint")

    manager, target = _resolve_request_openai_proxy_target(request)
    scoped_session_id = getattr(request.state, "openai_scoped_session_id", None)
    _enforce_openai_proxy_limits(target=target)

    upstream_url = str(target.get("upstreamUrl") or "").strip()
    openai_api_key = _normalize_channel_api_key(target.get("apiKey"))
    if not upstream_url or not openai_api_key:
        raise HTTPException(status_code=503, detail="OpenAI proxy target is not configured")
    forwarded_upstream_url = _openai_responses_child_url(upstream_url, child_path)
    if not forwarded_upstream_url:
        raise HTTPException(status_code=503, detail="OpenAI proxy target URL is invalid")
    proxy_path = "/responses" + (f"/{child_path.strip('/')}" if child_path.strip("/") else "")

    hop_by_hop = {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
        "host",
        "content-length",
        "authorization",
    }
    forward_headers: dict[str, str] = {}
    for k, v in request.headers.items():
        lk = k.lower()
        if lk in hop_by_hop:
            continue
        if v is None:
            continue
        forward_headers[k] = v

    forward_headers["Authorization"] = f"Bearer {openai_api_key}"
    usage_context = _build_openai_proxy_usage_context(
        manager,
        session_id=str(scoped_session_id or ""),
        target=target,
        body=body,
        upstream_url=forwarded_upstream_url,
        proxy_path=proxy_path,
    )

    try:
        post = requests.post if target.get("channelId") in CHANNEL_IDS_BUILTIN else _post_custom_channel
        upstream = post(
            forwarded_upstream_url,
            json=body,
            headers=forward_headers,
            stream=True,
            timeout=(10, 600),
        )
    except requests.RequestException as e:
        usage_context["status"] = "request_error"
        usage_context["error"] = str(e)
        _record_openai_proxy_usage(usage_context)
        raise HTTPException(status_code=502, detail=f"OpenAI upstream request failed: {e}") from e

    content_type = upstream.headers.get("content-type") or "application/octet-stream"

    def iter_bytes():
        capture = ResponsesStreamUsageCapture()
        usage_status = "ok" if upstream.status_code < 400 else f"http_{upstream.status_code}"
        usage_error = None if upstream.status_code < 400 else f"upstream returned HTTP {upstream.status_code}"
        try:
            for chunk in upstream.iter_content(chunk_size=65536):
                if chunk:
                    capture.feed(chunk)
                    yield chunk
        except Exception as e:
            usage_status = "stream_error"
            usage_error = str(e)
            raise
        finally:
            capture.finish()
            event = dict(usage_context)
            event["status"] = usage_status
            if usage_error:
                event["error"] = usage_error
            _record_openai_proxy_usage(event, capture.snapshot())
            upstream.close()

    if "text/event-stream" in content_type.lower():
        return StreamingResponse(iter_bytes(), status_code=upstream.status_code, media_type=content_type)

    content = upstream.content
    payload: Any = None
    try:
        if content:
            payload = upstream.json()
    except Exception:
        payload = None
    upstream.close()
    usage_event = dict(usage_context)
    usage_event["status"] = "ok" if upstream.status_code < 400 else f"http_{upstream.status_code}"
    if upstream.status_code >= 400 and payload is None:
        usage_event["error"] = f"upstream returned HTTP {upstream.status_code}"
    _record_openai_proxy_usage(usage_event, payload)
    return Response(content=content, status_code=upstream.status_code, media_type=content_type)


@app.post("/openai/v1/responses")
def openai_responses_proxy(request: Request, body: Any = Body(...)):
    return _forward_openai_responses_request(request, body)


@app.post("/openai/v1/responses/compact")
def openai_responses_compact_proxy(request: Request, body: Any = Body(...)):
    return _forward_openai_responses_request(request, body, child_path="compact")


def _b64url_no_pad(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


_OPENAI_PROXY_DERIVED_TOKEN_PREFIX = "argus-openai-v1"


def _openai_proxy_derive_session_token(master: str, session_id: str) -> str:
    sid = str(session_id or "").strip()
    if not sid:
        raise ValueError("session_id must not be empty")
    mac = hmac.new(master.encode("utf-8"), sid.encode("utf-8"), hashlib.sha256).digest()
    sig = _b64url_no_pad(mac)[:32]
    return f"{_OPENAI_PROXY_DERIVED_TOKEN_PREFIX}.{sid}.{sig}"


def _openai_proxy_verify_derived_session_token(master: str, token: str) -> Optional[str]:
    t = str(token or "").strip()
    if not t:
        return None
    parts = t.split(".", 2)
    if len(parts) != 3:
        return None
    prefix, sid, sig = parts
    if prefix != _OPENAI_PROXY_DERIVED_TOKEN_PREFIX:
        return None
    if not sid or not sig:
        return None
    expected = _openai_proxy_derive_session_token(master, sid)
    if hmac.compare_digest(expected, t):
        return sid
    return None


def _openai_proxy_require_token(request: Request):
    # OpenAI API key proxy auth is scoped per runtime session.
    #
    # - The gateway reads a master secret from ARGUS_OPENAI_TOKEN (fallback: ARGUS_TOKEN).
    # - Each runtime container receives a derived per-session token as ARGUS_OPENAI_TOKEN.
    # - Requests authenticated with the derived token are accepted.
    # - The raw master token is NOT accepted directly.
    master = os.getenv("ARGUS_OPENAI_TOKEN") or os.getenv("ARGUS_TOKEN") or None
    request.state.openai_scoped_session_id = None
    if master is None:
        raise HTTPException(status_code=503, detail="OpenAI proxy is not configured")
    provided = _extract_token_http(request) or ""
    scoped = _openai_proxy_verify_derived_session_token(master, provided)
    if scoped:
        request.state.openai_scoped_session_id = scoped
        return
    raise HTTPException(status_code=401, detail="Unauthorized")


def _jsonrpc_error(*, request_id: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": request_id, "error": err}


def _fugue_cfg() -> FugueProvisionConfig:
    base_url = (os.getenv("ARGUS_FUGUE_BASE_URL") or os.getenv("FUGUE_BASE_URL") or "").strip().rstrip("/")
    token = (os.getenv("ARGUS_FUGUE_TOKEN") or os.getenv("FUGUE_TOKEN") or "").strip()
    project_id = (os.getenv("ARGUS_FUGUE_PROJECT_ID") or os.getenv("FUGUE_PROJECT_ID") or "").strip()
    tenant_id = (os.getenv("ARGUS_FUGUE_TENANT_ID") or os.getenv("FUGUE_TENANT_ID") or "").strip() or None
    image = (os.getenv("ARGUS_FUGUE_RUNTIME_IMAGE") or os.getenv("ARGUS_RUNTIME_IMAGE") or "").strip()
    runtime_image_mode = (os.getenv("ARGUS_FUGUE_RUNTIME_IMAGE_MODE") or "").strip().lower() or None
    runtime_app_id = (os.getenv("ARGUS_FUGUE_RUNTIME_APP_ID") or "").strip() or None
    runtime_app_name = (os.getenv("ARGUS_FUGUE_RUNTIME_APP_NAME") or "").strip() or None
    runtime_compose_service = (os.getenv("ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE") or "").strip() or None
    runtime_id = (os.getenv("ARGUS_FUGUE_RUNTIME_ID") or "").strip()
    gateway_internal_host = (
        os.getenv("ARGUS_GATEWAY_INTERNAL_HOST") or os.getenv("ARGUS_FUGUE_GATEWAY_INTERNAL_HOST") or ""
    ).strip()
    gateway_compose_service = (os.getenv("ARGUS_FUGUE_GATEWAY_COMPOSE_SERVICE") or "").strip() or None
    runtime_network_policy = (os.getenv("ARGUS_FUGUE_RUNTIME_NETWORK_POLICY") or "auto").strip().lower() or "auto"
    runtime_allow_public_egress = (
        os.getenv("ARGUS_FUGUE_RUNTIME_ALLOW_PUBLIC_EGRESS") or "true"
    ).strip().lower() not in ("0", "false", "no", "off")
    workspace_mount_path = (os.getenv("ARGUS_FUGUE_WORKSPACE_MOUNT_PATH") or "/workspace").strip() or "/workspace"
    workspace_storage_size = (os.getenv("ARGUS_FUGUE_WORKSPACE_STORAGE_SIZE") or "1Gi").strip() or "1Gi"
    app_name_prefix = (os.getenv("ARGUS_FUGUE_APP_NAME_PREFIX") or "argus-session").strip().lower() or "argus-session"
    connect_timeout_s = float(os.getenv("ARGUS_CONNECT_TIMEOUT_S", "30"))
    try:
        jsonl_line_limit_bytes = int(os.getenv("ARGUS_JSONL_LINE_LIMIT_BYTES", str(DEFAULT_JSONL_LINE_LIMIT_BYTES)))
    except Exception:
        jsonl_line_limit_bytes = DEFAULT_JSONL_LINE_LIMIT_BYTES
    try:
        service_port = int(os.getenv("ARGUS_FUGUE_SERVICE_PORT", "7777"))
    except Exception:
        service_port = 7777

    if not base_url:
        raise RuntimeError("ARGUS_FUGUE_BASE_URL is required in fugue provision mode")
    if not token:
        raise RuntimeError("ARGUS_FUGUE_TOKEN is required in fugue provision mode")
    if not project_id:
        raise RuntimeError("ARGUS_FUGUE_PROJECT_ID or FUGUE_PROJECT_ID is required in fugue provision mode")
    if not image and not runtime_app_id and not runtime_app_name and not runtime_compose_service:
        raise RuntimeError(
            "One of ARGUS_FUGUE_RUNTIME_IMAGE, ARGUS_RUNTIME_IMAGE, ARGUS_FUGUE_RUNTIME_APP_ID, "
            "ARGUS_FUGUE_RUNTIME_APP_NAME, or ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE is required in fugue provision mode"
        )
    if image:
        selectors = [
            name
            for name, value in (
                ("ARGUS_FUGUE_RUNTIME_APP_ID", runtime_app_id),
                ("ARGUS_FUGUE_RUNTIME_APP_NAME", runtime_app_name),
                ("ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE", runtime_compose_service),
            )
            if value
        ]
        if selectors:
            raise RuntimeError(
                "ARGUS_FUGUE_RUNTIME_IMAGE/ARGUS_RUNTIME_IMAGE cannot be set together with "
                f"{', '.join(selectors)}; production should use ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE=runtime"
            )
        if runtime_image_mode != "static":
            raise RuntimeError(
                "ARGUS_FUGUE_RUNTIME_IMAGE/ARGUS_RUNTIME_IMAGE requires ARGUS_FUGUE_RUNTIME_IMAGE_MODE=static; "
                "production should use ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE=runtime instead of pinning a digest"
            )
    elif runtime_image_mode:
        raise RuntimeError(
            "ARGUS_FUGUE_RUNTIME_IMAGE_MODE is only valid when ARGUS_FUGUE_RUNTIME_IMAGE/ARGUS_RUNTIME_IMAGE is set"
        )
    if not gateway_internal_host:
        if not gateway_compose_service:
            raise RuntimeError(
                "ARGUS_GATEWAY_INTERNAL_HOST or ARGUS_FUGUE_GATEWAY_COMPOSE_SERVICE is required in fugue provision mode"
            )
        gateway_internal_host = _fugue_compose_service_alias(project_id, gateway_compose_service)
    if service_port <= 0:
        raise RuntimeError("ARGUS_FUGUE_SERVICE_PORT must be > 0")
    if runtime_network_policy not in ("off", "auto", "required"):
        raise RuntimeError("ARGUS_FUGUE_RUNTIME_NETWORK_POLICY must be off, auto, or required")
    if not workspace_mount_path.startswith("/"):
        raise RuntimeError("ARGUS_FUGUE_WORKSPACE_MOUNT_PATH must be an absolute container path")
    return FugueProvisionConfig(
        base_url=base_url,
        token=token,
        project_id=project_id,
        tenant_id=tenant_id,
        image=image or None,
        runtime_image_mode=runtime_image_mode,
        runtime_app_id=runtime_app_id,
        runtime_app_name=runtime_app_name,
        runtime_compose_service=runtime_compose_service,
        gateway_compose_service=gateway_compose_service,
        runtime_network_policy=runtime_network_policy,
        runtime_allow_public_egress=runtime_allow_public_egress,
        runtime_id=runtime_id,
        gateway_internal_host=gateway_internal_host,
        workspace_mount_path=workspace_mount_path,
        connect_timeout_s=connect_timeout_s,
        jsonl_line_limit_bytes=jsonl_line_limit_bytes,
        workspace_storage_size=workspace_storage_size,
        service_port=service_port,
        app_name_prefix=app_name_prefix,
    )


def _session_app_name(prefix: str, session_id: str) -> str:
    sid = _normalize_runtime_session_id(session_id)
    if not sid:
        raise RuntimeError("Invalid session id")
    prefix_norm = re.sub(r"[^a-z0-9-]+", "-", (prefix or "").strip().lower()).strip("-") or "argus-session"
    return f"{prefix_norm}-{sid}"


def _fugue_slugify(value: str) -> str:
    text = (value or "").strip().lower()
    if not text:
        return ""
    text = re.sub(r"[^a-z0-9-]+", "-", text)
    text = re.sub(r"-+", "-", text).strip("-")
    return text


def _fugue_compose_service_alias(project_id: str, compose_service: str) -> str:
    base = _fugue_slugify(project_id.replace("_", "-"))
    suffix = _fugue_slugify(compose_service)
    if not suffix:
        return base[:63] if base else ""
    if not base:
        return suffix[:63]
    name = f"{base}-{suffix}"
    if len(name) <= 63:
        return name
    max_base_len = 63 - len(suffix) - 1
    if max_base_len <= 0:
        return name[:63]
    return f"{base[:max_base_len]}-{suffix}"


def _resolve_workspace_host_path_for_session(session_id: str) -> Optional[str]:
    sid = session_id.strip() if isinstance(session_id, str) else ""
    if not sid:
        return None
    manager: Optional[SessionManager] = getattr(app.state, "manager", None)
    if manager is None:
        return None
    try:
        return manager.get_workspace_host_path_for_session(sid)
    except Exception:
        return None


def _resolve_agent_model_for_session(session_id: str) -> str:
    sid = session_id.strip() if isinstance(session_id, str) else ""
    if not sid:
        return ARGUS_AGENT_MODEL_DEFAULT
    manager: Optional[SessionManager] = getattr(app.state, "manager", None)
    if manager is None:
        return ARGUS_AGENT_MODEL_DEFAULT
    try:
        return manager.get_effective_model_for_session(sid)
    except Exception:
        return ARGUS_AGENT_MODEL_DEFAULT


def _derive_default_workspace_host_path_for_session(
    session_id: str,
    *,
    home_host_path: Optional[str],
    workspace_base_host_path: Optional[str],
) -> Optional[str]:
    sid = _normalize_runtime_session_id(session_id)
    if not sid:
        return None
    # NOTE: `ARGUS_WORKSPACE_HOST_PATH` is treated as a *base directory* for per-session workspaces.
    if workspace_base_host_path:
        if not os.path.isabs(workspace_base_host_path):
            return None
        return str((Path(workspace_base_host_path) / f"sess-{sid}").resolve())
    if home_host_path:
        if not os.path.isabs(home_host_path):
            return None
        return str((Path(home_host_path) / "workspaces" / f"sess-{sid}").resolve())
    return None


async def _wait_for_tcp(host: str, port: int, timeout_s: float):
    deadline = asyncio.get_running_loop().time() + timeout_s
    last_err: Optional[Exception] = None
    while True:
        try:
            return await asyncio.open_connection(host, port)
        except Exception as e:  # noqa: BLE001
            last_err = e
            if asyncio.get_running_loop().time() >= deadline:
                raise last_err
            await asyncio.sleep(0.2)


async def _close_live_session(session_id: str) -> None:
    live: Optional[LiveRuntimeSession] = None
    try:
        async with app.state.sessions_lock:
            live = app.state.sessions.pop(session_id, None)
    except Exception:
        live = None
    if live is None:
        return
    try:
        live.closed = True
    except Exception:
        pass
    try:
        live.writer.close()
    except Exception:
        pass
    try:
        if live.pump_task is not None:
            live.pump_task.cancel()
    except Exception:
        pass


async def _session_provision_lock(session_id: str) -> asyncio.Lock:
    sid = session_id.strip() if isinstance(session_id, str) else ""
    if not sid:
        raise ValueError("session_id must not be empty")
    sessions_lock = getattr(app.state, "sessions_lock", None)
    if sessions_lock is None:
        sessions_lock = asyncio.Lock()
        app.state.sessions_lock = sessions_lock
    async with sessions_lock:
        session_provision_locks = getattr(app.state, "session_provision_locks", None)
        if not isinstance(session_provision_locks, dict):
            session_provision_locks = {}
            app.state.session_provision_locks = session_provision_locks
        provision_lock = session_provision_locks.get(sid)
        if provision_lock is None:
            provision_lock = asyncio.Lock()
            session_provision_locks[sid] = provision_lock
        return provision_lock


async def _with_session_provision_lock(
    session_id: str,
    fn: Callable[[], Awaitable[tuple[LiveRuntimeSession, bool]]],
) -> tuple[LiveRuntimeSession, bool]:
    # Serialize external runtime provisioning per session_id so concurrent
    # callers cannot create duplicate managed runtimes for the same session.
    provision_lock = await _session_provision_lock(session_id)
    manager: Optional[SessionManager] = getattr(app.state, "manager", None)
    if manager is not None and manager.session_deletion_pending(session_id):
        raise KeyError("Session is being deleted")
    async with provision_lock:
        if manager is not None and manager.session_deletion_pending(session_id):
            raise KeyError("Session is being deleted")
        return await fn()


async def _read_jsonl_line(
    reader: asyncio.StreamReader,
    buffer: bytearray,
    *,
    max_line_bytes: int,
    chunk_size: int = 4096,
) -> Optional[bytes]:
    while True:
        nl = buffer.find(b"\n")
        if nl != -1:
            line = bytes(buffer[:nl])
            del buffer[: nl + 1]
            return line
        if len(buffer) > max_line_bytes:
            raise ValueError(f"JSONL line exceeded {max_line_bytes} bytes without newline")
        chunk = await reader.read(chunk_size)
        if not chunk:
            if buffer:
                line = bytes(buffer)
                buffer.clear()
                return line
            return None
        buffer.extend(chunk)


async def _activate_live_session(live: LiveRuntimeSession) -> LiveRuntimeSession:
    session_id = live.session_id

    async def pump() -> None:
        buf = bytearray()
        try:
            while True:
                raw = await _read_jsonl_line(live.reader, buf, max_line_bytes=live.jsonl_line_limit_bytes)
                if raw is None:
                    log.info("Upstream TCP closed for session %s", session_id)
                    break
                text = raw.decode("utf-8", errors="replace").rstrip("\r")

                try:
                    msg: Any = json.loads(text)
                except Exception:
                    # Before initialization, retain a concrete OS diagnostic if
                    # the process subsequently exits. A normal JSON-RPC payload
                    # (including model text) is never used for this inference.
                    if live.initialized_result is None and re.search(
                        r"^(?:awk|cat|mkdir|mktemp|cp|mv|sh|/[^:]+|OSError)(?::|\[).*\b(?:No space left on device|Disk quota exceeded)\b",
                        text.strip(),
                    ):
                        live.startup_error = RuntimeStorageFullError()
                    live.non_json_lines_dropped += 1
                    preview = text.strip()
                    if len(preview) > 240:
                        preview = preview[:240] + "..."
                    if live.non_json_lines_dropped <= 3:
                        log.warning(
                            "Dropping non-JSON upstream line for session %s (%d): %s",
                            session_id,
                            live.non_json_lines_dropped,
                            preview,
                        )
                    elif live.non_json_lines_dropped == 4:
                        log.warning("Further non-JSON upstream lines will be suppressed for session %s", session_id)
                    continue

                if not isinstance(msg, dict):
                    live.non_json_lines_dropped += 1
                    preview = text.strip()
                    if len(preview) > 240:
                        preview = preview[:240] + "..."
                    if live.non_json_lines_dropped <= 3:
                        log.warning(
                            "Dropping non-object upstream JSON for session %s (%d): %s",
                            session_id,
                            live.non_json_lines_dropped,
                            preview,
                        )
                    elif live.non_json_lines_dropped == 4:
                        log.warning("Further malformed upstream frames will be suppressed for session %s", session_id)
                    continue

                params = msg.get("params")
                activity_thread_id = None
                if isinstance(params, dict):
                    raw_activity_thread_id = params.get("threadId")
                    if isinstance(raw_activity_thread_id, str) and raw_activity_thread_id.strip():
                        activity_thread_id = raw_activity_thread_id.strip()

                if "id" in msg and "method" in msg:
                    rid = str(msg.get("id"))
                    if rid not in live.pending_server_requests:
                        live.pending_server_requests[rid] = text
                    params = msg.get("params")
                    thread_id: Optional[str] = None
                    if isinstance(params, dict):
                        tid = params.get("threadId")
                        if isinstance(tid, str) and tid.strip():
                            thread_id = tid.strip()
                    await live.deliver_server_request(text, thread_id=thread_id)
                    continue

                if "id" in msg and "method" not in msg:
                    rid = str(msg.get("id"))
                    should_resolve = False
                    client_turn_start_thread_id: Optional[str] = None
                    async with live.attach_lock:
                        if rid in live.pending_initialize_ids:
                            live.pending_initialize_ids.discard(rid)
                            if msg.get("error") is None and isinstance(msg.get("result"), dict):
                                live.initialized_result = msg["result"]
                                live.startup_error = None
                            else:
                                live.initialize_future = None
                                if msg.get("error") is None:
                                    msg = {
                                        "id": msg.get("id"),
                                        "error": {"code": -32603, "message": "Invalid initialize response"},
                                    }
                            should_resolve = True
                        client_turn_start_thread_id = live.pending_client_turn_starts.pop(rid, None)
                    if should_resolve:
                        await live.complete_initialize_handshake()
                        log.info(
                            "Runtime initialize reply session=%s upstream_request_id=%s outcome=%s",
                            session_id,
                            rid,
                            "success" if isinstance(msg.get("result"), dict) else "error",
                        )
                        await live.resolve_initialize_waiters(msg)
                    if client_turn_start_thread_id and msg.get("error") is not None:
                        await live.clear_turn_owner(client_turn_start_thread_id)
                    await live.resolve_internal_response(msg)
                    await live.deliver_response(msg)
                    continue

                if msg.get("method") == "serverRequest/resolved" and isinstance(params, dict):
                    rid = str(params.get("requestId"))
                    live.pending_server_requests.pop(rid, None)
                    live.approval_owners.pop(rid, None)
                if msg.get("method") == "turn/started" and activity_thread_id:
                    live.active_threads.add(activity_thread_id)
                if msg.get("method") == "turn/completed" and activity_thread_id:
                    live.active_threads.discard(activity_thread_id)
                    await live.clear_turn_owner(activity_thread_id)
                await live.broadcast(text)
        except asyncio.CancelledError:
            pass
        except Exception as e:
            log.exception("Pump failed for session %s: %s", session_id, str(e))
        finally:
            if live.startup_error is not None:
                _event_log(
                    "warning",
                    "gw.runtime.startup_failed",
                    session_id=session_id,
                    provider=live.provider,
                    error_class=_runtime_error_category(live.startup_error),
                )
            try:
                live.closed = True
                live.writer.close()
            except Exception:
                pass
            try:
                async with live.attach_lock:
                    for fut in live.pending_internal_requests.values():
                        if not fut.done():
                            fut.set_exception(live.startup_error or RuntimeError("Session closed"))
                    live.pending_internal_requests.clear()
            except Exception:
                pass
            try:
                async with app.state.sessions_lock:
                    current = app.state.sessions.get(session_id)
                    if current is live:
                        app.state.sessions.pop(session_id, None)
            except Exception:
                pass
            try:
                if live.startup_error is not None:
                    await live.broadcast(json.dumps(_runtime_failure_notification(session_id, live.startup_error)))
                await live.broadcast(json.dumps({"method": "argus/session_closed", "params": {"id": session_id}}))
            except Exception:
                pass
            try:
                reason = (
                    _runtime_provision_ws_close_reason(live.startup_error)
                    if live.startup_error
                    else "Upstream session closed"
                )
                await live.close_attached_websockets(code=1011, reason=reason)
            except Exception:
                pass

    live.pump_task = asyncio.create_task(pump())

    async with app.state.sessions_lock:
        app.state.sessions[session_id] = live

    log.info("Provisioned session %s -> %s:%s", session_id, live.upstream_host, live.upstream_port)
    return live


def _fugue_headers(cfg: FugueProvisionConfig) -> dict[str, str]:
    return {
        "Accept": "application/json",
        "Authorization": f"Bearer {cfg.token}",
    }


def _fugue_response_detail(payload: Any) -> Optional[str]:
    if isinstance(payload, dict):
        for key in ("error", "detail", "message"):
            value = payload.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


class FugueAPIStatusError(RuntimeError):
    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code


class FugueSessionDisabledError(RuntimeError):
    category = "runtime_disabled"


def _fugue_request_json_sync(
    cfg: FugueProvisionConfig,
    method: str,
    path: str,
    *,
    params: Optional[dict[str, Any]] = None,
    body: Optional[dict[str, Any]] = None,
    idempotency_key: Optional[str] = None,
    expected_statuses: tuple[int, ...] = (200,),
) -> Any:
    method_upper = str(method or "GET").strip().upper() or "GET"
    url = cfg.base_url + path
    kwargs: dict[str, Any] = {
        "headers": _fugue_headers(cfg),
        "params": params,
        "timeout": max(10.0, cfg.connect_timeout_s),
    }
    if idempotency_key:
        kwargs["headers"]["Idempotency-Key"] = idempotency_key
    if body is not None:
        kwargs["json"] = body
    max_attempts = 3 if method_upper == "GET" else 1
    for attempt in range(1, max_attempts + 1):
        try:
            response = requests.request(method_upper, url, **kwargs)
        except requests.RequestException as e:
            if attempt < max_attempts:
                time.sleep(0.25 * attempt)
                continue
            raise RuntimeError(f"Fugue API {method_upper} {path} request failed: {str(e)}") from e

        payload: Any = None
        try:
            if response.content:
                payload = response.json()
        except Exception:
            payload = None
        if response.status_code in expected_statuses:
            return payload
        if 500 <= response.status_code < 600 and attempt < max_attempts:
            time.sleep(0.25 * attempt)
            continue
        detail = _fugue_response_detail(payload)
        if response.status_code == 404 and not cfg.tenant_id and path == "/v1/apps/import-image":
            extra = "set ARGUS_FUGUE_TENANT_ID/FUGUE_TENANT_ID when using a multi-tenant Fugue bootstrap key"
            detail = f"{detail}; {extra}" if detail else extra
        suffix = f": {detail}" if detail else ""
        raise FugueAPIStatusError(
            response.status_code,
            f"Fugue API {method_upper} {path} failed with {response.status_code}{suffix}",
        )
    raise RuntimeError(f"Fugue API {method_upper} {path} failed after retries")


def _fugue_app_name(cfg: FugueProvisionConfig, session_id: str) -> str:
    return _session_app_name(cfg.app_name_prefix, session_id)


def _fugue_build_runtime_env(cfg: FugueProvisionConfig, session_id: str) -> dict[str, str]:
    env = {
        "APP_HOME": cfg.home_container_path,
        "APP_WORKSPACE": cfg.workspace_mount_path,
        "ARGUS_RUNTIME_LAYOUT": RUNTIME_LAYOUT,
        "ARGUS_SESSION_ID": session_id,
        "ARGUS_CODEX_MODEL": _resolve_agent_model_for_session(session_id),
    }
    for name in ("ARGUS_CODEX_LOG_MAX_ROWS", "ARGUS_CODEX_LOG_MAX_ESTIMATED_BYTES", "ARGUS_CODEX_LOG_MAX_VACUUM_PAGES"):
        if name in os.environ:
            env[name] = os.environ[name]
    master = os.getenv("ARGUS_OPENAI_TOKEN") or os.getenv("ARGUS_TOKEN")
    if master:
        env["ARGUS_OPENAI_TOKEN"] = _openai_proxy_derive_session_token(master, session_id)
        env["ARGUS_CODEX_OPENAI_PROXY_BASE_URL"] = f"http://{cfg.gateway_internal_host}:8080/openai/v1"
    return env


def _fugue_list_apps_sync(cfg: FugueProvisionConfig, *, include_usage: bool = False) -> list[dict[str, Any]]:
    payload = _fugue_request_json_sync(
        cfg,
        "GET",
        "/v1/apps",
        params={
            "project_id": cfg.project_id,
            "include_live_status": "false",
            "include_resource_usage": "true" if include_usage else "false",
            **({"tenant_id": cfg.tenant_id} if cfg.tenant_id else {}),
        },
        expected_statuses=(200,),
    )
    apps = payload.get("apps") if isinstance(payload, dict) else None
    if not isinstance(apps, list) or not all(
        isinstance(item, dict) and all(item.get(key) for key in ("id", "project_id", "name")) for item in apps
    ):
        raise RuntimeError("Invalid Fugue application inventory")
    return [item for item in apps if _fugue_app_status(item).get("phase") != "deleted"]


def _fugue_extract_session_id_from_app_name(prefix: str, app_name: Any) -> str:
    name = str(app_name or "").strip().lower()
    if not name:
        return ""
    prefix_norm = re.sub(r"[^a-z0-9-]+", "-", (prefix or "").strip().lower()).strip("-") or "argus-session"
    expected_prefix = f"{prefix_norm}-"
    if not name.startswith(expected_prefix):
        return ""
    remainder = name[len(expected_prefix) :]
    if len(remainder) < 12:
        return ""
    sid = _normalize_runtime_session_id(remainder[:12])
    if not sid:
        return ""
    suffix = remainder[12:]
    if suffix and not re.match(r"^-[a-z0-9-]+$", suffix):
        return ""
    return sid


def _fugue_session_app_sort_key(
    cfg: FugueProvisionConfig, session_id: str, app_data: dict[str, Any]
) -> tuple[int, int, str]:
    expected_name = _fugue_app_name(cfg, session_id)
    actual_name = str(app_data.get("name") or "").strip().lower()
    status = app_data.get("status") if isinstance(app_data.get("status"), dict) else {}
    phase = str(status.get("phase") or "").strip().lower()
    ready_rank = 1 if phase in ("deployed", "scaled", "migrated", "failed-over") else 0
    exact_rank = 1 if actual_name == expected_name else 0
    updated_rank = str(app_data.get("updated_at") or app_data.get("created_at") or "")
    return (ready_rank, exact_rank, updated_rank)


def _fugue_find_session_apps_sync(cfg: FugueProvisionConfig, session_id: str) -> list[dict[str, Any]]:
    sid = _normalize_runtime_session_id(session_id)
    if not sid:
        return []
    matches: list[dict[str, Any]] = []
    for app_data in _fugue_list_apps_sync(cfg):
        if str(app_data.get("project_id") or "").strip() != cfg.project_id:
            continue
        matched_sid = _fugue_extract_session_id_from_app_name(cfg.app_name_prefix, app_data.get("name"))
        if matched_sid != sid:
            continue
        matches.append(app_data)
    matches.sort(key=lambda item: _fugue_session_app_sort_key(cfg, sid, item), reverse=True)
    return matches


def _fugue_find_session_app_sync(cfg: FugueProvisionConfig, session_id: str) -> Optional[dict[str, Any]]:
    matches = _fugue_find_session_apps_sync(cfg, session_id)
    return matches[0] if matches else None


def _fugue_find_app_by_name_sync(cfg: FugueProvisionConfig, app_name: str) -> Optional[dict[str, Any]]:
    expected_name = (app_name or "").strip()
    if not expected_name:
        return None
    for app_data in _fugue_list_apps_sync(cfg):
        if str(app_data.get("project_id") or "").strip() != cfg.project_id:
            continue
        if str(app_data.get("name") or "").strip() != expected_name:
            continue
        return app_data
    return None


def _fugue_find_app_by_compose_service_sync(cfg: FugueProvisionConfig, compose_service: str) -> dict[str, Any]:
    expected_service = _fugue_slugify(compose_service)
    if not expected_service:
        raise RuntimeError("Fugue runtime compose service is empty")
    matches: list[dict[str, Any]] = []
    for app_data in _fugue_list_apps_sync(cfg):
        if str(app_data.get("project_id") or "").strip() != cfg.project_id:
            continue
        source = app_data.get("source") if isinstance(app_data.get("source"), dict) else {}
        if _fugue_slugify(str(source.get("compose_service") or "").strip()) != expected_service:
            continue
        matches.append(app_data)
    if not matches:
        raise RuntimeError(
            f"Fugue app with compose_service={expected_service!r} was not found in project {cfg.project_id}"
        )
    if len(matches) > 1:
        raise RuntimeError(
            f"Multiple Fugue apps in project {cfg.project_id} use compose_service={expected_service!r}; "
            "set ARGUS_FUGUE_RUNTIME_APP_ID or ARGUS_FUGUE_RUNTIME_APP_NAME explicitly"
        )
    return matches[0]


def _fugue_get_app_sync(cfg: FugueProvisionConfig, app_id: str) -> dict[str, Any]:
    payload = _fugue_request_json_sync(cfg, "GET", f"/v1/apps/{app_id}", expected_statuses=(200,))
    app_data = payload.get("app") if isinstance(payload, dict) else None
    if not isinstance(app_data, dict):
        raise RuntimeError(f"Invalid Fugue app payload for {app_id}")
    return app_data


def _fugue_get_operation_sync(cfg: FugueProvisionConfig, operation_id: str) -> dict[str, Any]:
    payload = _fugue_request_json_sync(cfg, "GET", f"/v1/operations/{operation_id}", expected_statuses=(200,))
    operation_data = payload.get("operation") if isinstance(payload, dict) else None
    if not isinstance(operation_data, dict):
        raise RuntimeError(f"Invalid Fugue operation payload for {operation_id}")
    return operation_data


def _fugue_operation_status(operation_data: Any) -> str:
    raw = operation_data.get("status") if isinstance(operation_data, dict) else None
    if isinstance(raw, str):
        return raw.strip().lower()
    if isinstance(raw, dict):
        for key in ("status", "state", "phase"):
            value = raw.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip().lower()
    return ""


def _fugue_operation_detail(operation_data: Any) -> str:
    if not isinstance(operation_data, dict):
        return ""
    for key in ("error_message", "errorMessage", "result_message", "resultMessage", "message", "detail"):
        value = operation_data.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    error = operation_data.get("error")
    if isinstance(error, dict):
        for key in ("message", "detail", "error"):
            value = error.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return ""


def _fugue_app_status(app_data: dict[str, Any]) -> dict[str, Any]:
    status = app_data.get("status") if isinstance(app_data.get("status"), dict) else {}
    return status if isinstance(status, dict) else {}


def _fugue_app_operation_id(app_data: dict[str, Any]) -> str:
    status = _fugue_app_status(app_data)
    return str(status.get("last_operation_id") or app_data.get("last_operation_id") or "").strip()


def _fugue_app_last_message(app_data: dict[str, Any]) -> str:
    status = _fugue_app_status(app_data)
    return str(status.get("last_message") or status.get("message") or "").strip()


def _fugue_runtime_image_from_app(app_data: dict[str, Any]) -> str:
    source = app_data.get("source") if isinstance(app_data.get("source"), dict) else {}
    spec = app_data.get("spec") if isinstance(app_data.get("spec"), dict) else {}
    for candidate in (
        spec.get("image"),
        source.get("resolved_image_ref"),
        source.get("image_ref"),
    ):
        value = str(candidate or "").strip()
        if value:
            return value
    app_name = str(app_data.get("name") or app_data.get("id") or "").strip() or "unknown"
    raise RuntimeError(f"Fugue app {app_name} does not expose a usable runtime image reference yet")


def _fugue_runtime_image_resolution_from_app(
    cfg: FugueProvisionConfig,
    app_data: dict[str, Any],
    *,
    source_label: str,
) -> FugueRuntimeImageResolution:
    if str(app_data.get("project_id") or "").strip() != cfg.project_id:
        raise RuntimeError(
            f"Configured Fugue runtime app {app_data.get('id') or app_data.get('name')!r} is not in project {cfg.project_id}"
        )
    status = _fugue_app_status(app_data)
    source = app_data.get("source") if isinstance(app_data.get("source"), dict) else {}
    registry_check_ref = str(source.get("resolved_image_ref") or source.get("image_ref") or "").strip() or None
    return FugueRuntimeImageResolution(
        image_ref=_fugue_runtime_image_from_app(app_data),
        source=source_label,
        registry_check_ref=registry_check_ref,
        runtime_app_id=str(app_data.get("id") or "").strip() or None,
        runtime_app_name=str(app_data.get("name") or "").strip() or None,
        runtime_operation_id=_fugue_app_operation_id(app_data) or None,
        runtime_last_message=_fugue_app_last_message(app_data) or None,
        runtime_phase=str(status.get("phase") or "").strip() or None,
    )


def _fugue_resolve_runtime_image_source_sync(cfg: FugueProvisionConfig) -> FugueRuntimeImageResolution:
    if cfg.image:
        return FugueRuntimeImageResolution(
            image_ref=cfg.image,
            source="static",
        )

    app_data: Optional[dict[str, Any]] = None
    source_label = ""
    if cfg.runtime_app_id:
        app_data = _fugue_get_app_sync(cfg, cfg.runtime_app_id)
        source_label = "runtime_app_id"
    elif cfg.runtime_app_name:
        app_data = _fugue_find_app_by_name_sync(cfg, cfg.runtime_app_name)
        if app_data is None:
            raise RuntimeError(
                f"Fugue runtime app named {cfg.runtime_app_name!r} was not found in project {cfg.project_id}"
            )
        found_app_id = str(app_data.get("id") or "").strip()
        if found_app_id:
            app_data = _fugue_get_app_sync(cfg, found_app_id)
        source_label = "runtime_app_name"
    elif cfg.runtime_compose_service:
        app_data = _fugue_find_app_by_compose_service_sync(cfg, cfg.runtime_compose_service)
        found_app_id = str(app_data.get("id") or "").strip()
        if found_app_id:
            app_data = _fugue_get_app_sync(cfg, found_app_id)
        source_label = "runtime_compose_service"

    if not isinstance(app_data, dict):
        raise RuntimeError("Fugue runtime image source is not configured")

    return _fugue_runtime_image_resolution_from_app(cfg, app_data, source_label=source_label)


def _fugue_runtime_network_policy_sync(cfg: FugueProvisionConfig) -> Optional[dict[str, Any]]:
    mode = (cfg.runtime_network_policy or "auto").strip().lower()
    if mode == "off":
        return None
    if not cfg.gateway_compose_service:
        if mode == "required":
            raise RuntimeError("ARGUS_FUGUE_RUNTIME_NETWORK_POLICY=required needs ARGUS_FUGUE_GATEWAY_COMPOSE_SERVICE")
        log.warning("Skipping Fugue runtime network_policy because ARGUS_FUGUE_GATEWAY_COMPOSE_SERVICE is unset")
        return None

    gateway_app = _fugue_find_app_by_compose_service_sync(cfg, cfg.gateway_compose_service)
    gateway_app_id = str(gateway_app.get("id") or "").strip()
    if not gateway_app_id:
        if mode == "required":
            raise RuntimeError("Fugue gateway app id is unavailable; cannot build required runtime network_policy")
        log.warning("Skipping Fugue runtime network_policy because the gateway app id is unavailable")
        return None

    egress: dict[str, Any] = {
        "mode": "restricted",
        "allow_dns": True,
        "allow_apps": [
            {
                "app_id": gateway_app_id,
                "ports": [8080],
            }
        ],
    }
    if cfg.runtime_allow_public_egress:
        egress["allow_public_internet"] = True
    return {
        "egress": egress,
        "ingress": {
            "mode": "restricted",
            "allow_apps": [
                {
                    "app_id": gateway_app_id,
                    "ports": [cfg.service_port],
                }
            ],
        },
    }


def _fugue_get_app_image_inventory_sync(cfg: FugueProvisionConfig, app_id: str) -> dict[str, Any]:
    payload = _fugue_request_json_sync(cfg, "GET", f"/v1/apps/{app_id}/images", expected_statuses=(200,))
    if not isinstance(payload, dict):
        raise RuntimeError(f"Invalid Fugue image inventory payload for {app_id}")
    return payload


def _image_ref_digest(image_ref: str) -> str:
    value = str(image_ref or "").strip()
    if "@sha256:" in value:
        return value.rsplit("@", 1)[-1].strip()
    return ""


def _image_refs_match(left: Any, right: Any) -> bool:
    left_s = str(left or "").strip()
    right_s = str(right or "").strip()
    if not left_s or not right_s:
        return False
    if left_s == right_s:
        return True
    left_digest = _image_ref_digest(left_s)
    right_digest = _image_ref_digest(right_s)
    if left_digest and right_digest and left_digest == right_digest:
        return True
    if left_digest and right_s == left_digest:
        return True
    if right_digest and left_s == right_digest:
        return True
    return False


def _fugue_inventory_image_available(inventory: dict[str, Any], image_ref: str) -> Optional[bool]:
    versions = inventory.get("versions") if isinstance(inventory, dict) else None
    if not isinstance(versions, list):
        return None
    target_digest = _image_ref_digest(image_ref)
    for version in versions:
        if not isinstance(version, dict):
            continue
        candidates = (
            version.get("image_ref"),
            version.get("runtime_image_ref"),
            version.get("digest"),
        )
        if not any(_image_refs_match(candidate, image_ref) for candidate in candidates):
            continue
        status = str(version.get("status") or "").strip().lower()
        if status == "available":
            return True
        if status == "missing":
            return False
        if target_digest and str(version.get("digest") or "").strip() == target_digest:
            return bool(version.get("current"))
    return None


def _is_fugue_internal_registry_image_ref(image_ref: str) -> bool:
    value = str(image_ref or "").strip().lower()
    return value.startswith("registry.fugue.internal/") or value.startswith("registry.fugue.internal:")


def _split_registry_image_ref(image_ref: str) -> tuple[str, str, str]:
    value = str(image_ref or "").strip()
    if not value:
        raise RuntimeError("image_ref is required")
    if "://" in value:
        raise RuntimeError("image_ref must not include a URL scheme")
    name_part = value
    reference = "latest"
    if "@" in value:
        name_part, reference = value.rsplit("@", 1)
    else:
        last_slash = value.rfind("/")
        last_colon = value.rfind(":")
        if last_colon > last_slash:
            name_part = value[:last_colon]
            reference = value[last_colon + 1 :]
    parts = [part for part in name_part.split("/") if part]
    if not parts:
        raise RuntimeError(f"Invalid image_ref: {image_ref}")
    first = parts[0]
    if "." in first or ":" in first or first == "localhost":
        registry = first
        repo_parts = parts[1:]
    else:
        registry = "registry-1.docker.io"
        repo_parts = parts
        if len(repo_parts) == 1:
            repo_parts = ["library", repo_parts[0]]
    if registry == "docker.io":
        registry = "registry-1.docker.io"
    repository = "/".join(repo_parts).strip()
    if not registry or not repository or not reference:
        raise RuntimeError(f"Invalid image_ref: {image_ref}")
    return registry, repository, reference


def _registry_manifest_schemes(registry: str) -> tuple[str, ...]:
    host = registry.split(":", 1)[0].strip().lower()
    private = (
        host == "localhost"
        or host.startswith("127.")
        or host.startswith("10.")
        or host.startswith("192.168.")
        or re.match(r"^172\.(1[6-9]|2[0-9]|3[0-1])\.", host) is not None
        or registry.endswith(":5000")
        or registry.endswith(":30500")
        or host.endswith(".internal")
    )
    return ("http", "https") if private else ("https", "http")


def _registry_manifest_exists_sync(image_ref: str, *, timeout_s: float) -> bool:
    registry, repository, reference = _split_registry_image_ref(image_ref)
    accept = ", ".join(
        (
            "application/vnd.oci.image.index.v1+json",
            "application/vnd.oci.image.manifest.v1+json",
            "application/vnd.docker.distribution.manifest.list.v2+json",
            "application/vnd.docker.distribution.manifest.v2+json",
        )
    )
    last_error = ""
    for scheme in _registry_manifest_schemes(registry):
        url = (
            f"{scheme}://{registry}/v2/"
            f"{urllib.parse.quote(repository, safe='/')}/manifests/{urllib.parse.quote(reference, safe=':')}"
        )
        try:
            response = requests.get(url, headers={"Accept": accept}, timeout=max(5.0, min(timeout_s, 15.0)))
        except requests.RequestException as e:
            last_error = str(e)
            continue
        if response.status_code == 200:
            return True
        body = ""
        try:
            body = response.text[:1024]
        except Exception:
            body = ""
        if response.status_code == 404 or _is_manifest_missing_error_text(body):
            return False
        if response.status_code in (401, 403):
            raise RuntimeError(f"registry manifest check for {image_ref} was not authorized")
        last_error = f"registry returned HTTP {response.status_code}"
    if last_error:
        raise RuntimeError(f"registry manifest check for {image_ref} failed: {last_error}")
    raise RuntimeError(f"registry manifest check for {image_ref} failed")


def _raise_runtime_image_missing(
    message: str,
    *,
    resolution: FugueRuntimeImageResolution,
) -> None:
    raise FugueRuntimeImageMissingError(
        message,
        image_ref=resolution.image_ref,
        runtime_app_id=resolution.runtime_app_id,
        operation_id=resolution.runtime_operation_id,
        last_message=resolution.runtime_last_message,
    )


def _fugue_preflight_runtime_image_sync(
    cfg: FugueProvisionConfig,
    resolution: Optional[FugueRuntimeImageResolution] = None,
) -> FugueRuntimeImageResolution:
    resolved = resolution or _fugue_resolve_runtime_image_source_sync(cfg)
    image_ref = str(resolved.image_ref or "").strip()
    if not image_ref:
        raise RuntimeError("Fugue runtime image source resolved to an empty image_ref")

    if resolved.runtime_app_id:
        runtime_phase = str(resolved.runtime_phase or "").strip().lower()
        runtime_app_ready = runtime_phase in ("deployed", "scaled", "migrated", "failed-over")
        try:
            inventory = _fugue_get_app_image_inventory_sync(cfg, resolved.runtime_app_id)
        except RuntimeError as e:
            detail = str(e)
            if " failed with 403" not in detail and " failed with 404" not in detail:
                raise
            if runtime_app_ready:
                log.warning(
                    "Fugue image inventory unavailable for deployed runtime app %s; using runtime image %s: %s",
                    resolved.runtime_app_id,
                    image_ref,
                    detail,
                )
                return resolved
            log.info(
                "Fugue image inventory unavailable for runtime app %s; falling back to registry manifest check: %s",
                resolved.runtime_app_id,
                detail,
            )
        else:
            available = _fugue_inventory_image_available(inventory, image_ref)
            if available is True:
                return resolved
            if inventory.get("registry_configured") is False and _is_fugue_internal_registry_image_ref(image_ref):
                _raise_runtime_image_missing(
                    f"Fugue managed registry is unavailable for runtime image: {image_ref}",
                    resolution=resolved,
                )
            if available is False:
                if runtime_app_ready:
                    log.warning(
                        "Fugue image inventory reports deployed runtime app %s image %s as missing; using deployed runtime image",
                        resolved.runtime_app_id,
                        image_ref,
                    )
                    return resolved
                log.info(
                    "Fugue image inventory reports runtime app %s image %s as missing; verifying registry manifest before failing",
                    resolved.runtime_app_id,
                    image_ref,
                )

    registry_refs = [image_ref]
    fallback_ref = str(resolved.registry_check_ref or "").strip()
    if fallback_ref and not _image_refs_match(fallback_ref, image_ref):
        registry_refs.append(fallback_ref)
    last_error: Optional[Exception] = None
    missing_seen = False
    for check_ref in registry_refs:
        try:
            if _registry_manifest_exists_sync(check_ref, timeout_s=cfg.connect_timeout_s):
                return resolved
        except Exception as e:
            if _is_manifest_missing_error_text(str(e)):
                _raise_runtime_image_missing(
                    f"configured runtime image digest is missing: {image_ref}",
                    resolution=resolved,
                )
            last_error = e
            log.info("Registry manifest check for %s failed; trying fallback if available: %s", check_ref, str(e))
            continue
        missing_seen = True
    if missing_seen:
        _raise_runtime_image_missing(
            f"configured runtime image digest is missing: {image_ref}",
            resolution=resolved,
        )
    if last_error is not None:
        raise last_error
    _raise_runtime_image_missing(
        f"configured runtime image digest is missing: {image_ref}",
        resolution=resolved,
    )


def _fugue_create_session_app_sync(cfg: FugueProvisionConfig, session_id: str) -> dict[str, Any]:
    image_resolution = _fugue_resolve_runtime_image_source_sync(cfg)
    # Only an explicitly configured static image uses the legacy importer.
    # A failed Sandbox request never authorizes a second runtime or a rebuild.
    static = image_resolution.source == "static"
    if static:
        image_resolution = _fugue_preflight_runtime_image_sync(cfg, image_resolution)
    elif not image_resolution.runtime_app_id:
        raise RuntimeError("Fugue sandbox requires a runtime template identity")
    request_body: dict[str, Any] = {
        "project_id": cfg.project_id,
        "name": _fugue_app_name(cfg, session_id),
        "service_port": cfg.service_port,
        "env": _fugue_build_runtime_env(cfg, session_id),
        "persistent_storage": {
            "storage_size": cfg.workspace_storage_size,
            "mounts": [
                {
                    "kind": "directory",
                    "path": cfg.workspace_mount_path,
                }
            ],
        },
    }
    # Omission keeps project placement and storage selection with Fugue.
    if cfg.runtime_id:
        request_body["runtime_id"] = cfg.runtime_id
    network_policy = _fugue_runtime_network_policy_sync(cfg)
    if network_policy is not None:
        request_body["network_policy"] = network_policy
    if cfg.tenant_id:
        request_body["tenant_id"] = cfg.tenant_id
    if static:
        request_body.update(image_ref=image_resolution.image_ref, replicas=1, network_mode="internal")
        payload = _fugue_request_json_sync(
            cfg, "POST", "/v1/apps/import-image", body=request_body, expected_statuses=(202,)
        )
        legacy = payload.get("app") if isinstance(payload, dict) else None
        if not isinstance(legacy, dict) or not legacy.get("id"):
            raise RuntimeError("Invalid Fugue import-image response")
        return legacy

    request_body.update(template_app_id=image_resolution.runtime_app_id, expected_image=image_resolution.image_ref)
    payload = _fugue_request_json_sync(
        cfg,
        "POST",
        "/v1/sandboxes",
        body=request_body,
        expected_statuses=(202,),
        idempotency_key="session-" + session_id,
    )
    sandbox = payload.get("sandbox") if isinstance(payload, dict) else None
    if (
        not isinstance(sandbox, dict)
        or not sandbox.get("id")
        or sandbox.get("workspace_id") != sandbox["id"]
        or sandbox.get("project_id") != cfg.project_id
        or (cfg.tenant_id and sandbox.get("tenant_id") != cfg.tenant_id)
        or sandbox.get("template_app_id") != image_resolution.runtime_app_id
        or sandbox.get("name") != request_body["name"]
        or not payload.get("operation_id")
    ):
        raise RuntimeError("Invalid Fugue sandbox binding")
    log.info(
        "Bound Fugue sandbox session=%s workspace=%s operation_id=%s",
        session_id,
        sandbox["workspace_id"],
        payload["operation_id"],
    )
    return sandbox


def _fugue_wait_for_app_ready_sync(
    cfg: FugueProvisionConfig,
    app_id: str,
    *,
    recovery_operation_id: Optional[str] = None,
) -> dict[str, Any]:
    deadline = time.monotonic() + max(60.0, cfg.connect_timeout_s * 6.0)
    # One finite allowance for confirmed node-side transfers, shared by
    # all claims of this deployment. No new operation or replica is issued.
    transfer_budget_s = 360.0
    last_phase = ""
    last_message = ""
    last_operation_id = ""
    last_operation_status = ""
    last_operation_detail = ""
    while True:
        waiting_for_image = False
        app_data = _fugue_get_app_sync(cfg, app_id)
        status = app_data.get("status") if isinstance(app_data.get("status"), dict) else {}
        phase = str(status.get("phase") or "").strip().lower()
        if phase == "disabled":
            raise FugueSessionDisabledError("Fugue session runtime is disabled")
        last_phase = phase or last_phase
        last_message = str(status.get("last_message") or "").strip() or last_message
        internal_service = app_data.get("internal_service")
        if (
            phase in ("deployed", "scaled", "migrated", "failed-over")
            and status.get("current_replicas", 1) == 1
            and isinstance(internal_service, dict)
        ):
            host = str(internal_service.get("host") or "").strip()
            port = internal_service.get("port")
            if host and isinstance(port, int) and port > 0:
                return app_data
        operation_id = str(status.get("last_operation_id") or app_data.get("last_operation_id") or "").strip()
        if operation_id:
            last_operation_id = operation_id
            # Workload-scoped credentials can read app status but may not read
            # /operations. Its embedded failure is authoritative only when it
            # belongs to the current operation, never an older failed release.
            failed = status.get("last_failed_operation")
            if (
                isinstance(failed, dict)
                and failed.get("id") == operation_id
                and (not recovery_operation_id or operation_id == recovery_operation_id)
                and _fugue_operation_detail(failed)
            ):
                detail = _fugue_operation_detail(failed)
                message = f"Fugue app {app_id} last operation {operation_id} failed: {detail}"
                if _is_manifest_missing_error_text(message):
                    raise FugueRuntimeImageMissingError(
                        message, runtime_app_id=app_id, operation_id=operation_id, last_message=detail
                    )
                raise RuntimeError(message)
            try:
                operation_data = _fugue_get_operation_sync(cfg, operation_id)
            except Exception as e:
                log.debug("Failed to inspect Fugue operation %s for app %s: %s", operation_id, app_id, str(e))
            else:
                operation_status = _fugue_operation_status(operation_data)
                waiting_for_image = (
                    operation_status == "pending"
                    and operation_data.get("wait_reason") == "image_replication"
                    and operation_data.get("id") == operation_id
                    and (not recovery_operation_id or operation_id == recovery_operation_id)
                )
                operation_detail = _fugue_operation_detail(operation_data)
                last_operation_status = operation_status or last_operation_status
                last_operation_detail = operation_detail or last_operation_detail
                if operation_status in ("failed", "error", "canceled", "cancelled", "deleted"):
                    if not recovery_operation_id or operation_id == recovery_operation_id:
                        detail = operation_detail or last_message
                        suffix = f": {detail}" if detail else ""
                        message = f"Fugue app {app_id} last operation {operation_id} entered status {operation_status}{suffix}"
                        if _is_manifest_missing_error_text(message):
                            raise FugueRuntimeImageMissingError(
                                message,
                                runtime_app_id=app_id,
                                operation_id=operation_id,
                                last_message=detail or last_message or None,
                            )
                        raise RuntimeError(message)
        if phase in ("failed", "deleted"):
            if recovery_operation_id:
                if last_operation_id != recovery_operation_id:
                    if time.monotonic() < deadline:
                        time.sleep(1.0)
                        continue
                elif last_operation_status not in ("failed", "error", "canceled", "cancelled", "deleted"):
                    if time.monotonic() < deadline:
                        time.sleep(1.0)
                        continue
            detail_parts: list[str] = []
            if last_message:
                detail_parts.append(last_message)
            if last_operation_id and last_operation_status:
                op_summary = f"operation {last_operation_id} {last_operation_status}"
                if last_operation_detail:
                    op_summary = f"{op_summary}: {last_operation_detail}"
                detail_parts.append(op_summary)
            detail = f" ({'; '.join(detail_parts)})" if detail_parts else ""
            message = f"Fugue app {app_id} entered phase {phase}{detail}"
            if _is_manifest_missing_error_text(message):
                raise FugueRuntimeImageMissingError(
                    message,
                    runtime_app_id=app_id,
                    operation_id=last_operation_id or None,
                    last_message=last_operation_detail or last_message or None,
                )
            raise RuntimeError(message)
        if time.monotonic() >= deadline:
            detail_parts: list[str] = []
            if last_message:
                detail_parts.append(f"message={last_message}")
            if last_operation_id and last_operation_status:
                detail_parts.append(f"operation={last_operation_id}:{last_operation_status}")
            if last_operation_detail:
                detail_parts.append(f"operationDetail={last_operation_detail}")
            detail = f" {' '.join(detail_parts)}" if detail_parts else ""
            phase_label = last_phase or "unknown"
            raise TimeoutError(
                f"Timed out waiting for Fugue app {app_id} to become ready (phase={phase_label}){detail}"
            )
        if waiting_for_image and transfer_budget_s > 0:
            pause = min(5.0, transfer_budget_s)
            transfer_budget_s -= pause
            deadline += pause
            time.sleep(pause)
        else:
            time.sleep(1.0)


def _fugue_find_or_create_session_app_sync(
    cfg: FugueProvisionConfig, session_id: str, allow_create: bool
) -> tuple[str, bool]:
    app_data = _fugue_find_session_app_sync(cfg, session_id)
    created = app_data is None
    if allow_create and not created:
        raise RuntimeError("Session identity already exists in Fugue")
    if app_data is None:
        if not allow_create:
            raise KeyError("Unknown session")
        app_data = _fugue_create_session_app_sync(cfg, session_id)
    app_id = str(app_data.get("id") or "").strip()
    if not app_id:
        raise RuntimeError(f"Fugue app id missing for session {session_id}")
    return app_id, created


def _fugue_internal_service_target(app_data: dict[str, Any]) -> tuple[str, int]:
    internal_service = app_data.get("internal_service")
    if not isinstance(internal_service, dict):
        raise RuntimeError("Fugue app is missing internal service metadata")
    host = str(internal_service.get("host") or "").strip()
    port = internal_service.get("port")
    if not host or not isinstance(port, int) or port <= 0:
        raise RuntimeError("Fugue app internal service metadata is incomplete")
    return host, port


def _fugue_session_record_from_app(session_id: str, app_data: dict[str, Any]) -> dict[str, Any]:
    status = app_data.get("status") if isinstance(app_data.get("status"), dict) else {}
    try:
        image_ref = _fugue_runtime_image_from_app(app_data)
    except Exception:
        image_ref = ""
    return {
        "sessionId": session_id,
        "provider": "fugue",
        "runtimeId": app_data.get("id"),
        "runtimeAppId": app_data.get("id"),
        "runtimeName": app_data.get("name"),
        "containerId": app_data.get("id"),
        "name": app_data.get("name"),
        "status": status.get("phase"),
        "runtimeLayout": RUNTIME_LAYOUT,
        "lastMessage": _fugue_app_last_message(app_data) or None,
        "imageRef": image_ref or None,
        "operationId": _fugue_app_operation_id(app_data) or None,
    }


def _fugue_list_argus_sessions_sync(*, include_usage: bool = False) -> list[dict[str, Any]]:
    cfg = _fugue_cfg()
    best_app_by_session_id: dict[str, dict[str, Any]] = {}
    out: list[dict[str, Any]] = []
    for app_data in _fugue_list_apps_sync(cfg, include_usage=include_usage):
        if str(app_data.get("project_id") or "").strip() != cfg.project_id:
            continue
        sid = _fugue_extract_session_id_from_app_name(cfg.app_name_prefix, app_data.get("name"))
        if not sid:
            continue
        current_best = best_app_by_session_id.get(sid)
        if current_best is None:
            best_app_by_session_id[sid] = app_data
            continue
        if _fugue_session_app_sort_key(cfg, sid, app_data) > _fugue_session_app_sort_key(cfg, sid, current_best):
            best_app_by_session_id[sid] = app_data
    for sid, app_data in best_app_by_session_id.items():
        row = _fugue_session_record_from_app(sid, app_data)
        usage = app_data.get("current_resource_usage")
        if include_usage and isinstance(usage, dict):
            # Keep measurements on the selected app. Capacity and ephemeral
            # storage are not the workspace's used bytes. Missing is not zero.
            row["resourceUsage"] = {
                key: value
                for key, value in (
                    ("diskBytes", usage.get("persistent_storage_used_bytes")),
                    ("cpuMillicores", usage.get("cpu_millicores")),
                    ("memoryBytes", usage.get("memory_bytes")),
                )
                if type(value) is int and value >= 0
            }
        out.append(row)
    out.sort(key=lambda item: str(item.get("name") or ""))
    return out


def _fugue_app_removed_sync(cfg: FugueProvisionConfig, app_id: str, operation_id: str) -> bool:
    try:
        app_data = _fugue_get_app_sync(cfg, app_id)
    except FugueAPIStatusError as e:
        if e.status_code == 404:
            return True
        raise
    if _fugue_app_status(app_data).get("phase") == "deleted":
        return True
    if operation_id:
        try:
            operation = _fugue_get_operation_sync(cfg, operation_id)
        except FugueAPIStatusError as e:
            # App read access can outlast access to the delete operation.
            if e.status_code not in (403, 404):
                raise
        else:
            if _fugue_operation_status(operation) in ("failed", "canceled", "cancelled"):
                detail = _fugue_operation_detail(operation) or _fugue_operation_status(operation)
                raise RuntimeError(f"Fugue app {app_id} delete operation {operation_id} failed: {detail}")
    return False


def _fugue_request_removal_sync(cfg: FugueProvisionConfig, session_id: str, app_id: str) -> str:
    """Request deletion of one confirmed app. An empty operation ID still requires verification."""
    matches = _fugue_find_session_apps_sync(cfg, session_id)
    if not matches:
        return ""
    if len(matches) != 1 or matches[0].get("id") != app_id:
        raise RuntimeError(f"Fugue runtime changed during deletion of session {session_id}")
    app_data = matches[0]
    phase = _fugue_app_status(app_data).get("phase")
    if phase in ("deleted", "deleting"):
        return _fugue_app_operation_id(app_data)
    try:
        payload = _fugue_request_json_sync(
            cfg, "DELETE", f"/v1/apps/{app_id}", params={"force": "true"}, expected_statuses=(202,),
        )
    except FugueAPIStatusError as e:
        if e.status_code == 404:
            return ""
        raise
    operation = payload.get("operation") if isinstance(payload, dict) else None
    return str(operation.get("id") or "").strip() if isinstance(operation, dict) else ""


async def _fugue_delete_session(session_id: str, app_id: str, *, executor: ThreadPoolExecutor) -> None:
    # Wait between checks without occupying a worker. Slow removals do not
    # prevent other confirmed requests from reaching Fugue.
    cfg = _fugue_cfg()
    loop = asyncio.get_running_loop()
    operation_id = await loop.run_in_executor(executor, _fugue_request_removal_sync, cfg, session_id, app_id)
    deadline = loop.time() + 30
    delay = 0.25
    while not await loop.run_in_executor(executor, _fugue_app_removed_sync, cfg, app_id, operation_id):
        if loop.time() >= deadline:
            raise RuntimeError(f"Fugue app {app_id} is still present after its delete request")
        await asyncio.sleep(delay)
        delay = min(1.0, delay * 2)


def _relative_workspace_path(root: Path, target: Path) -> Optional[str]:
    try:
        rel = target.resolve().relative_to(root.resolve()).as_posix()
    except Exception:
        return None
    rel = rel.strip()
    if not rel or rel == ".":
        return None
    return rel


def _fugue_workspace_path(cfg: FugueProvisionConfig, relative_path: str) -> str:
    rel = str(relative_path or "").replace("\\", "/").strip().lstrip("/")
    if not rel:
        return cfg.workspace_mount_path
    return f"{cfg.workspace_mount_path.rstrip('/')}/{rel}"


def _fugue_put_workspace_file_for_app_sync(
    cfg: FugueProvisionConfig,
    app_id: str,
    relative_path: str,
    data: bytes,
) -> None:
    if not app_id:
        raise RuntimeError("Fugue app id missing")
    try:
        content = data.decode("utf-8")
        encoding = "utf-8"
    except UnicodeDecodeError:
        content = base64.b64encode(data).decode("ascii")
        encoding = "base64"
    _fugue_request_json_sync(
        cfg,
        "PUT",
        f"/v1/apps/{app_id}/filesystem/file",
        params={"component": "app"},
        body={
            "path": _fugue_workspace_path(cfg, relative_path),
            "content": content,
            "encoding": encoding,
            "mkdir_parents": True,
        },
        expected_statuses=(200,),
    )


def _fugue_push_workspace_snapshot_sync(cfg: FugueProvisionConfig, session_id: str, root: Path) -> None:
    if not root.exists() or not root.is_dir():
        return
    app_data = _fugue_find_session_app_sync(cfg, session_id)
    if app_data is None:
        raise KeyError("Unknown session")
    app_id = str(app_data.get("id") or "").strip()
    for path_obj in sorted(root.rglob("*")):
        if not path_obj.is_file():
            continue
        rel = _relative_workspace_path(root, path_obj)
        if not rel:
            continue
        try:
            data = path_obj.read_bytes()
        except Exception:
            continue
        _fugue_put_workspace_file_for_app_sync(cfg, app_id, rel, data)


async def _ensure_live_fugue_session(
    session_id: str, *, allow_create: bool, refresh_catalog: bool = False
) -> tuple[LiveRuntimeSession, bool]:
    return await _with_session_provision_lock(
        session_id,
        lambda: _ensure_live_fugue_session_unlocked(
            session_id, allow_create=allow_create, refresh_catalog=refresh_catalog
        ),
    )


async def _ensure_live_fugue_session_unlocked(
    session_id: str, *, allow_create: bool, refresh_catalog: bool = False
) -> tuple[LiveRuntimeSession, bool]:
    async with app.state.sessions_lock:
        existing = app.state.sessions.get(session_id)
    if existing is not None:
        try:
            writer_closing = existing.writer.is_closing()
        except Exception:
            writer_closing = False
        if not existing.closed and not writer_closing:
            # Codex can keep its startup catalog even after config/read sees
            # the new URL. Only an explicit refresh may recycle an idle bridge
            # without a provider change. Paging and chatting keep reusing it.
            busy = existing.attached_wss or _has_runtime_work(existing)
            if refresh_catalog and (busy or not existing.handshake_done):
                raise HTTPException(423, "Workspace in use")
            if not refresh_catalog and (busy or existing.catalog_scope == _current_catalog_scope(session_id)):
                return existing, False
            # Re-read the provider settings on the next idle attach. Leave the
            # Pod, running turns, approvals and all persistent files alone.
            await _close_live_session(session_id)

    cfg = _fugue_cfg()
    workspace_root = _resolve_workspace_mirror_root_for_session(session_id)
    if workspace_root is None:
        raise RuntimeError("workspace root is not configured (ARGUS_HOME_HOST_PATH/ARGUS_WORKSPACE_HOST_PATH)")
    try:
        workspace_root.mkdir(parents=True, exist_ok=True)
    except Exception as e:
        log.warning(
            "Failed to create local workspace mirror for session %s at %s: %s", session_id, str(workspace_root), str(e)
        )

    try:
        manager = getattr(app.state, "manager", None)
        binding = manager.runtime_status_for_session(session_id) if manager and not allow_create else {}
        bound_id = binding.get("runtimeAppId")
        if bound_id:
            # A renamed or recreated app must never take over this workspace.
            app_id, created = bound_id, False
        else:
            find_or_create = asyncio.create_task(
                asyncio.to_thread(_fugue_find_or_create_session_app_sync, cfg, session_id, allow_create)
            )
            try:
                app_id, created = await asyncio.shield(find_or_create)
            except asyncio.CancelledError:
                # A canceled coroutine can leave an import request running in its thread.
                # Keep the session lock until that request finishes so deletion sees the app.
                (outcome,) = await asyncio.gather(find_or_create, return_exceptions=True)
                manager = getattr(app.state, "manager", None)
                if manager and not isinstance(outcome, BaseException):
                    await manager.bind_runtime(session_id, outcome[0])
                raise
        if manager is not None:
            await manager.bind_runtime(session_id, app_id)
        app_data = await asyncio.to_thread(_fugue_wait_for_app_ready_sync, cfg, app_id)
    except Exception as e:
        await _mark_session_runtime_failure_if_unrecoverable(session_id, e)
        log.warning(
            "Failed to ensure Fugue session app session=%s runtime_error_class=%s error=%s",
            session_id,
            _runtime_error_category(e),
            str(e),
        )
        raise
    image_ref = ""
    try:
        image_ref = _fugue_runtime_image_from_app(app_data)
    except Exception:
        image_ref = ""
    log.info(
        "Fugue session app ready session=%s runtime_app_id=%s operation_id=%s image_ref=%s created=%s",
        session_id,
        str(app_data.get("id") or "").strip(),
        _fugue_app_operation_id(app_data),
        image_ref,
        created,
    )
    if created:
        try:
            await asyncio.to_thread(_fugue_push_workspace_snapshot_sync, cfg, session_id, workspace_root)
        except KeyError:
            log.warning("New Fugue session app disappeared before workspace restore session=%s", session_id)
        except Exception as e:
            log.warning(
                "Failed to restore Fugue workspace for recreated session %s from %s: %s",
                session_id,
                str(workspace_root),
                str(e),
            )
            raise
    live = await _connect_fugue_runtime(cfg, session_id, app_data, image_ref=image_ref)

    return live, created


async def _connect_fugue_runtime(
    cfg: FugueProvisionConfig,
    session_id: str,
    app_data: dict[str, Any],
    *,
    image_ref: str = "",
) -> LiveRuntimeSession:
    host, port = _fugue_internal_service_target(app_data)
    reader, writer = await _wait_for_tcp(host, port, cfg.connect_timeout_s)

    live = LiveRuntimeSession(
        session_id=session_id,
        provider="fugue",
        catalog_scope=_current_catalog_scope(session_id),
        runtime_id=str(app_data.get("id") or ""),
        runtime_name=str(app_data.get("name") or _fugue_app_name(cfg, session_id)),
        workspace_runtime_path=cfg.workspace_mount_path,
        jsonl_line_limit_bytes=cfg.jsonl_line_limit_bytes,
        upstream_host=host,
        upstream_port=port,
        reader=reader,
        writer=writer,
        pump_task=None,
        attach_lock=asyncio.Lock(),
        attached_wss=set(),
        request_handler_ws=None,
        initialized_result=None,
        handshake_done=False,
        pending_initialize_ids=set(),
        initialize_waiters=[],
        pending_client_requests={},
        pending_internal_requests={},
        next_upstream_id=1_000_000_000,
        pending_server_requests={},
        outbox=deque(),
        pending_client_turn_starts={},
        turn_owners_by_thread={},
        metadata={
            "runtimeAppId": str(app_data.get("id") or "").strip(),
            "operationId": _fugue_app_operation_id(app_data),
            "imageRef": image_ref,
            "lastMessage": _fugue_app_last_message(app_data),
        },
    )
    return await _activate_live_session(live)


def _get_usage_store_or_500() -> UsageLedgerStore:
    usage_store: Optional[UsageLedgerStore] = getattr(app.state, "usage_store", None)
    if usage_store is None:
        raise HTTPException(status_code=500, detail="Usage store is not initialized")
    return usage_store


@app.websocket("/ws")
async def ws_proxy(ws: WebSocket):
    manager = app.state.manager
    principal = _telegram_ws_principal(ws)
    await ws.accept()
    if principal is None:
        await ws.close(code=1008, reason="Unauthorized")
        return
    if manager._draining:
        await ws.close(code=1012, reason="Gateway rolling deployment")
        return
    if any(
        k in ws.query_params
        for k in ("id", "provider", "hostId", "runtimeHostId", "placement", "workspacePath", "targetHostId")
    ):
        await ws.close(code=1008, reason="Only Fugue sessions are supported")
        return
    requested = ws.query_params.get("session")
    sid = uuid.uuid4().hex[:12] if requested is None else _normalize_runtime_session_id(requested)
    if not sid or (requested is not None and not _principal_can_access_session(principal, sid)):
        await ws.close(code=1008, reason="Unknown session")
        return
    try:
        _enforce_principal_rate_limit(principal=principal, scope="ws")
    except HTTPException:
        await ws.close(code=1008, reason="Developer API rate limit exceeded")
        return
    if manager.session_deletion_pending(sid):
        await ws.close(code=1008, reason="Unavailable session")
        return
    manager._active_work += 1
    try:
        if requested is None:
            await manager.reserve_session(sid, principal.user_id)
        try:
            await ws.send_json(
                {"method": "argus/runtime/status", "params": {"sessionId": sid, "phase": "provisioning"}}
            )
            live, created = await _ensure_live_fugue_session(sid, allow_create=requested is None)
        finally:
            # Resolve the provisional ownership before telling the client to
            # retry. Closing a socket can cancel its ASGI task immediately.
            if requested is None:
                await manager.release_reservation(sid)
        if manager._drain_finishing or manager.session_deletion_pending(sid):
            await ws.close(code=1012, reason="Session closing")
            return
        await live.attach(ws)
    except PermissionError as exc:
        await ws.close(code=1008, reason=str(exc))
        return
    except KeyError:
        await ws.close(code=1008, reason="Unknown session")
        return
    except WebSocketDisconnect:
        return
    except UpstreamSessionClosedError:
        await ws.close(code=1011, reason="Upstream session closed")
        return
    except Exception as exc:
        log.warning("Cannot open session %s: %s", sid, _runtime_error_category(exc))
        await _send_runtime_provision_failure(ws, sid, exc)
        return
    finally:
        manager._active_work -= 1

    try:
        await ws.send_json(
            {
                "method": "argus/session",
                "params": {
                    "id": sid,
                    "mode": "fugue",
                    "provider": "fugue",
                    "attached": requested is not None,
                    "created": created,
                },
            }
        )
        await live.flush_pending(ws)
        while True:
            text = await ws.receive_text()
            if manager.session_deletion_pending(sid):
                if ws.application_state == WebSocketState.CONNECTED:
                    await ws.close(code=1000, reason="Session is being deleted")
                return
            try:
                msg = json.loads(text)
            except ValueError:
                await ws.send_json(_jsonrpc_error(request_id=None, code=-32700, message="Invalid JSON"))
                continue
            if not isinstance(msg, dict):
                await ws.send_json(_jsonrpc_error(request_id=None, code=-32600, message="Expected one JSON-RPC object"))
                continue
            method = msg.get("method")
            if isinstance(method, str) and method.startswith("argus/"):
                if "id" in msg:
                    await ws.send_json(
                        _jsonrpc_error(request_id=msg["id"], code=-32601, message=f"Method not found: {method}")
                    )
                continue
            if manager._draining and method in ("turn/start", "thread/start", "turn/steer"):
                await ws.send_json(
                    _jsonrpc_error(request_id=msg.get("id"), code=-32000, message="Gateway rolling deployment")
                )
                continue
            if method == "initialize":
                if msg.get("id") is None:
                    continue
                async with live.attach_lock:
                    cached = live.initialized_result
                    if cached is None:
                        live.initialize_waiters.append((ws, msg["id"]))
                if cached is not None:
                    await ws.send_json({"id": msg["id"], "result": cached})
                else:
                    await live.begin_initialize(msg.get("params"))
                continue
            if method == "initialized":
                await live.complete_initialize_handshake()
                continue
            if "id" in msg and "method" not in msg:
                if "result" not in msg and "error" not in msg:
                    continue
                rid = str(msg["id"])
                if not live.accept_server_reply(ws, rid):
                    continue
            elif "id" in msg:
                # Defaults apply to new console threads. Keep resumed threads
                # and explicit client choices intact.
                if method == "thread/start" and principal.kind == "console_session" and manager._store.state.default_model:
                    params = msg.get("params")
                    if isinstance(params, dict) and not params.get("model"):
                        try:
                            models, _, _ = await _codex_catalog(manager, sid, live=live)
                        except CatalogUnavailable:
                            models = {}
                        except HTTPException as exc:
                            await ws.send_json(_jsonrpc_error(request_id=msg["id"], code=-32000, message=exc.detail))
                            continue
                        default = manager._store.state.default_model
                        if default in models:
                            params["model"] = default
                upstream_id = await live.reserve_upstream_id(ws, msg["id"])
                msg["id"] = upstream_id
                params = msg.get("params")
                if method == "turn/start" and isinstance(params, dict):
                    thread = params.get("threadId")
                    if isinstance(thread, str) and thread:
                        await live.set_turn_owner(thread_id=thread, ws=ws)
                        live.pending_client_turn_starts[str(upstream_id)] = thread
            await live.write_upstream(_jsonrpc_upstream_text(msg))
    except WebSocketDisconnect:
        pass
    except (UpstreamSessionClosedError, RuntimeStorageFullError):
        if ws.client_state == WebSocketState.CONNECTED:
            await ws.close(code=1011, reason="Upstream session closed")
    finally:
        await live.detach(ws)
