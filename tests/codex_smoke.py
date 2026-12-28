"""Run the real bridge, a real Codex CLI and the HTTP/WebSocket gateway with fake external edges."""

import contextlib
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import uvicorn
from websockets.sync.client import connect

from apps.api import app as g

P = Path(__file__).resolve().parents[1]
received = []


class Model(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        assert url.path == "/v1/codex/models"
        assert parse_qs(url.query) == {"client_version": [self.server.client_version]}
        assert self.headers["Authorization"] == "Bearer " + self.server.catalog_key
        body = json.dumps({"models": [self.server.catalog_model]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-length"])))
        assert self.headers["Authorization"] == "Bearer fixture-only"
        # Switching model families may trigger streamed history compaction.
        compact = data["input"][-1].get("type") == "compaction_trigger"
        if not compact:
            received.append(data)
            if getattr(self.server, "hold", False):
                self.server.started.set()
                self.server.release.wait(15)
                return
        item = {
            "type": "message",
            "role": "assistant",
            "id": "msg_01",
            "content": [{"type": "output_text", "text": "mock model says hello", "annotations": []}],
            "status": "completed",
        }
        output = []

        def event(t, **kwargs):
            output.append(
                "event: " + t + "\ndata: " + json.dumps(dict(type=t, sequence_number=len(output), **kwargs)) + "\n\n"
            )

        event("response.created", response={"id": "resp_01", "status": "in_progress"})
        if compact:
            item = {"type": "compaction", "encrypted_content": "fixture"}
        else:
            event("response.output_item.added", output_index=0, item={**item, "status": "in_progress", "content": []})
            event(
                "response.output_text.delta",
                item_id="msg_01",
                output_index=0,
                content_index=0,
                delta="mock model says hello",
            )
        event("response.output_item.done", output_index=0, item=item)
        event(
            "response.completed",
            response={
                "id": "resp_01",
                "output": [item],
                "status": "completed",
                "usage": {"input_tokens": 5, "output_tokens": 4, "total_tokens": 9},
            },
        )
        body = "".join(output).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait(port):
    for _ in range(100):
        try:
            with socket.create_connection(("127.0.0.1", port), 0.2):
                return
        except OSError:
            time.sleep(0.05)
    raise TimeoutError("bridge/gateway did not start")


def rpc(ws, rid, method, params):
    ws.send_json({"id": rid, "method": method, "params": params})
    for _ in range(160):
        msg = ws.receive_json()
        if msg.get("id") == rid:
            assert "error" not in msg, (method, msg["error"])
            print("OK", method, flush=True)
            return msg["result"]
    raise RuntimeError("no response for " + method)


@contextmanager
def runtime(runtime_port, user_home, workspace, baseurl, token):
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(user_home),
        "APP_HOME": str(user_home),
        "APP_WORKSPACE": str(workspace),
        "ARGUS_APP_SERVER_RUNNER": str(P / "run_app_server.sh"),
        "ARGUS_APP_SERVER_TCP_HOST": "127.0.0.1",
        "ARGUS_APP_SERVER_TCP_PORT": str(runtime_port),
        "ARGUS_OPENAI_TOKEN": token,
        "ARGUS_CODEX_OPENAI_PROXY_BASE_URL": baseurl,
        "ARGUS_CODEX_MODEL": "gpt-5.5",
        "NO_PROXY": "127.0.0.1,localhost",
        "RUST_LOG": "error",
    }
    proc = subprocess.Popen([sys.executable, "app_server_tcp_bridge.py"], env=env, start_new_session=True)
    try:
        wait(runtime_port)
        yield
    finally:
        import signal

        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=10)


def init(ws):
    assert ws.receive_json()["method"] == "argus/runtime/status"
    hello = ws.receive_json()
    assert hello["method"] == "argus/session", hello
    rpc(ws, 1, "initialize", {"clientInfo": {"name": "fixture", "title": "Test", "version": "1.0.0"}})
    ws.send_json({"method": "initialized"})
    return hello["params"]["id"]


class Client:
    def __init__(self, port, url, token):
        self.connection = connect(
            f"ws://127.0.0.1:{port}" + url,
            additional_headers={"Authorization": "Bearer " + token},
            proxy=None,
            open_timeout=5,
        )

    def send_json(self, msg):
        self.s.send(json.dumps(msg))

    def receive_json(self):
        return json.loads(self.s.recv(timeout=20))

    def __enter__(self):
        self.s = self.connection.__enter__()
        return self

    def __exit__(self, *exc):
        return self.connection.__exit__(*exc)


@contextmanager
def gw(port):
    server = uvicorn.Server(
        uvicorn.Config(
            g.app, host="127.0.0.1", port=port, access_log=False, log_level="warning", ws="websockets-sansio"
        )
    )
    worker = threading.Thread(target=server.run, daemon=True)
    worker.start()
    wait(port)
    try:
        yield
    finally:
        server.should_exit = True
        worker.join(6)
        assert not worker.is_alive()


def check_catalog(model, base, gport, sid, token, home):
    """Use a real Codex catalog entry, changing only the fixture identifier."""
    import httpx

    env = {"HOME": str(home), "PATH": os.environ["PATH"]}
    bundled = json.loads(subprocess.check_output(["codex", "debug", "models", "--bundled"], env=env))
    model.client_version = subprocess.check_output(["codex", "--version"], text=True, env=env).split()[-1]
    entry = next(m for m in bundled["models"] if m["slug"] == "gpt-6.3-astra")
    upstream = f"http://127.0.0.1:{model.server_port}/v1"
    headers = {"Authorization": "Bearer " + token}

    def visible_models():
        with Client(gport, "/ws?session=" + sid, token) as ws:
            assert init(ws) == sid
            return [m["id"] for m in rpc(ws, 2, "model/list", {})["data"]]

    with patch.object(g, "ZERO_ZERO_CODEX_CATALOG_BASE_URLS", {upstream}):
        for channel in ("one", "two"):
            model.catalog_key = "fixture-credential-" + channel
            model.catalog_model = {**entry, "slug": "fixture-" + channel}
            result = httpx.put(
                base + "/admin/settings/gateway-api-access",
                headers=headers,
                json={"enabled": True, "apiKey": model.catalog_key, "baseUrl": upstream},
            )
            result.raise_for_status()
            assert visible_models() == ["fixture-" + channel]
    models = visible_models()
    assert "gpt-6.3-astra" in models and "fixture-two" not in models
    print("OK discovery, key rotation and bundled fallback in a single workspace")


def check_forwarded_photo(gport, workspace, bot):
    # A private forward has a fresh delivery time and an older origin.
    # Simulate a catalog outage, without replacing the gateway, WS or Codex.
    script = """
        import {chat, handler} from "./index.mjs";
        const [base,workspace,headers] = process.argv.slice(1);
        const sent = [];
        const handle = handler({
          gateway: async body => {
            const r = await fetch(base+"/internal/telegram", {method:"POST",
              headers:{...JSON.parse(headers),"Content-Type":"application/json"},body:JSON.stringify(body)});
            if (!r.ok) throw Object.assign(new Error("gateway"), {status:r.status});
            return r.json();
          },
          wsUrl:base.replace("http:", "ws:")+"/ws",
          turn:(url,r,text,remember,options) => chat(url,r,text,remember,{...options,workspace}),
          download:async () => Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
          send:(_, text) => sent.push(text),
        });
        await handle({update_id:14,message:{from:{id:12345},chat:{id:12345,type:"private"},date:Math.floor(Date.now()/1000),
          forward_origin:{type:"user",date:1,sender_user:{id:88}},photo:[{file_id:"photo",width:1,height:1}],caption:"这个图片有什么？"}});
        if (sent.length!==1 || sent[0]!=="mock model says hello") throw Error("Message not delivered");
    """
    manager = g.app.state.manager
    original = manager._rpc

    async def empty_listing(live, method, params):
        if method == "model/list":
            return {"data": []}
        return await original(live, method, params)

    before = len(received)
    with patch.object(manager, "_rpc", side_effect=empty_listing):
        subprocess.run(
            ["node", "--input-type=module", "-e", script, f"http://127.0.0.1:{gport}", str(workspace), json.dumps(bot)],
            cwd=P / "apps/telegram-bot", timeout=30, check=True,
        )
    assert len(received) == before + 1
    last = [item for item in received[-1]["input"] if item.get("role") == "user"][-1]
    assert any(part["type"] == "input_image" for part in last["content"])
    assert "这个图片有什么？" in json.dumps(last, ensure_ascii=False)
    print("OK forwarded photo, caption and one reply with empty model list")


def check_telegram_media_and_interrupt(model, send, gport, workspace):
    # Exercise the real app-server's fs and localImage inputs. Only the
    # Telegram download and model provider are simulated.
    cmd = """
        import {chat} from "./index.mjs";
        const [ticket, url, workspace, mode] = process.argv.slice(1);
        const controller = new AbortController();
        const options = { workspace, signal: controller.signal, verify: async () => true };
        if (mode === "media") {
          options.messages = [
            {photo: [{width: 1, height: 1, file_id: "photo"}]},
            {document: {file_id: "file", file_name: "notes.txt"}},
            {document: {file_id: "large", file_name: "large.bin"}},
          ];
          options.download = async file => file.file_id === "photo"
            ? Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")
            : file.file_id === "large" ? Buffer.alloc(10 * 1024 ** 2, 42) : Buffer.from("fixture text");
        }
        if (mode === "interrupt") process.stdin.once("data", () => controller.abort());
        try { console.log(await chat(url, JSON.parse(ticket), mode, undefined, options)); }
        catch (e) { if (e.message !== "interrupted") throw e; console.log("interrupted"); }
    """
    for n, mode in enumerate(("media", "interrupt", "resume"), 11):
        args = ["node", "--input-type=module", "-e", cmd, json.dumps(send("chat", n)),
                f"ws://127.0.0.1:{gport}/ws", str(workspace), mode]
        model.hold = mode == "interrupt"
        model.started, model.release = threading.Event(), threading.Event()
        with subprocess.Popen(
            args, cwd=P / "apps/telegram-bot", stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
        ) as proc:
            try:
                if model.hold:
                    assert model.started.wait(12)
                result, _ = proc.communicate("stop" if model.hold else None, timeout=20)
                assert proc.returncode == 0
                assert result.strip() == ("interrupted" if model.hold else "mock model says hello")
            finally:
                model.release.set()
                if proc.poll() is None:
                    proc.kill()
        if mode == "media":
            parts = [part for item in received[-1]["input"] if item.get("role") == "user" for part in item["content"]]
            assert any(part["type"] == "input_image" for part in parts)
            note = next(workspace.glob("telegram-*/2-notes.txt"))
            assert note.read_bytes() == b"fixture text"
            assert (note.parent / "3-large.bin").stat().st_size == 10 * 1024**2
            assert str(note) in json.dumps(parts)
        print("OK Telegram", mode, flush=True)


def run():
    with_telegram = os.environ.get("ARGUS_TEST_TELEGRAM") == "1"
    import httpx

    received.clear()
    model = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    gport = port()
    rport = port()
    with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
        root = Path(tmp)
        workspace = root / "workspace"
        workspace.mkdir()
        home = root / "home"
        base = f"http://127.0.0.1:{gport}"
        cfg = {
            "ARGUS_TOKEN": "gateway-only",
            "OPENAI_API_KEY": "fixture-only",
            "ARGUS_FUGUE_HOME_PATH": str(root / "gateway"),
            "ARGUS_FUGUE_BASE_URL": "http://127.0.0.1:1",
            "ARGUS_FUGUE_PROJECT_ID": "project_test",
            "ARGUS_FUGUE_TOKEN": "fixture",
            "ARGUS_FUGUE_GATEWAY_COMPOSE_SERVICE": "gateway",
            "ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE": "runtime",
            "ARGUS_OPENAI_RESPONSES_UPSTREAM_URL": f"http://127.0.0.1:{model.server_port}/v1/responses",
            "NO_PROXY": "127.0.0.1,localhost",
            "PATH": os.environ["PATH"],
        }
        stack.enter_context(patch.dict(os.environ, cfg, clear=True))
        apps = []

        def create(cfg, sid):
            app = {
                "name": "argus-session-" + sid,
                "project_id": "project_test",
                "id": "app_sample",
                "status": {"phase": "deployed"},
                "internal_service": {"host": "127.0.0.1", "port": rport},
            }
            apps.append(app)
            env = g._fugue_build_runtime_env(cfg, sid)
            stack.enter_context(runtime(rport, home, workspace, base + "/openai/v1", env["ARGUS_OPENAI_TOKEN"]))
            return app

        stack.enter_context(patch.object(g, "_fugue_create_session_app_sync", side_effect=create))
        stack.enter_context(patch.object(g, "_fugue_list_apps_sync", return_value=apps))
        stack.enter_context(patch.object(g, "_fugue_get_app_sync", side_effect=lambda cfg, id: apps[0]))
        user_input = "Verify original wording.\nSecond line."
        default = g._fugue_cfg()
        assert default.workspace_storage_size == "1Gi" and not default.runtime_id
        with gw(gport):
            token = httpx.post(
                base + "/auth/register", json={"email": "fixture@example.test", "password": "fixture-local"}
            ).json()["sessionToken"]
            with Client(gport, "/ws", token) as ws:
                sid = init(ws)
                ws.send_json({"method": "argus/input/enqueue", "id": 9, "params": {}})
                while True:
                    reply = ws.receive_json()
                    if reply.get("id") == 9:
                        assert reply["error"]["code"] == -32601
                        break
                thread = rpc(
                    ws, 2, "thread/start", {"cwd": str(workspace), "approvalPolicy": "never", "sandbox": "read-only"}
                )["thread"]["id"]
                assert not received
                rpc(ws, 3, "turn/start", {"threadId": thread, "input": [{"type": "text", "text": user_input}]})
                for _ in range(160):
                    msg = ws.receive_json()
                    if msg.get("method") == "error":
                        print("codex error", msg["params"].get("error"), flush=True)
                    if msg.get("method") == "turn/completed":
                        assert msg["params"]["turn"]["status"] == "completed", msg["params"]["turn"]["status"]
                        break
                else:
                    raise AssertionError("turn timed out")
                assert len(received) == 1, len(received)
                texts = [
                    part.get("text")
                    for item in received[0]["input"]
                    if item.get("role") == "user"
                    for part in item.get("content", [])
                    if part.get("type") == "input_text"
                ]
                assert texts[-1] == user_input, texts[-1][:80]
                assert all("# Project Context" not in t and "TURN_KIND:" not in t for t in texts)
                assert not (workspace / "AGENTS.md").exists()
                print("OK 1 user turn -> exactly one request, no prompt rewrite")
        with gw(gport):
            with Client(gport, "/ws?session=" + sid, token) as ws:
                assert init(ws) == sid
                assert len(apps) == 1
                assert any(t["id"] == thread for t in rpc(ws, 2, "thread/list", {})["data"])
                rpc(ws, 3, "thread/resume", {"threadId": thread})
                turns = rpc(ws, 4, "thread/read", {"threadId": thread, "includeTurns": True})["thread"]["turns"]
                assert "mock model says hello" in json.dumps(turns)
                assert len(received) == 1
                assert (
                    g.app.state.usage_store.monthly_tokens(g.app.state.manager.get_owner_user_id_for_session(sid), 0)
                    == 9
                )
                print("OK fresh app-server read the original thread with no new model request")
            if with_telegram:
                import hmac, hashlib

                headers = {"Authorization": "Bearer " + token}
                issue = httpx.post(base + "/me/telegram-link", headers=headers).json()
                bot = {
                    "Authorization": "Bearer "
                    + hmac.new(b"gateway-only", b"argus-telegram-v1", hashlib.sha256).hexdigest()
                }

                def send(action, n, **kwargs):
                    out = httpx.post(
                        base + "/internal/telegram",
                        headers=bot,
                        json=dict(action=action, telegramUserId=12345, updateId=n, **kwargs),
                    )
                    out.raise_for_status()
                    return out.json()

                assert send("link", 1, code=issue["command"].split()[1])["linked"]
                assert send("select", 2, sessionId=sid)["sessionId"] == sid
                def choose(menu, key, value, update):
                    choice = next(item["choice"] for item in menu[key] if item["id"] == value)
                    return send("select_model", update, sessionId=sid, choice=choice)

                # Refresh picks up new runtime configuration without creating
                # another Fugue app. Paging and selection reuse the new bridge.
                original = g.app.state.sessions[sid]
                menu = send("models", 3, sessionId=sid, refresh=True)
                fresh = g.app.state.sessions[sid]
                assert original.closed and fresh is not original and len(apps) == 1
                menu = choose(menu, "models", "gpt-6.3-astra", 4)
                assert g.app.state.sessions[sid] is fresh
                menu = choose(menu, "efforts", "persistent", 5)
                assert len(received) == 1
                for n, expected in [(6, "persistent"), (8, "high"), (10, "high")]:
                    if n == 8:
                        menu = choose(menu, "efforts", "high", 7)
                    if n == 10:
                        menu = send("select_model", 9, sessionId=sid, choice=menu["defaultChoice"])
                    ticket = send("chat", n)
                    assert bool(ticket.get("threadId")) == (n != 6)
                    assert ticket["effort"] == expected, ticket["effort"]
                    assert ticket["model"] == ("gpt-5.5" if n == 10 else "gpt-6.3-astra"), ticket["model"]
                    cmd = """import {chat} from './index.mjs';
                    const input=JSON.parse(process.argv[1]);
                    let thread=input.threadId;
                    const response=await chat(process.argv[2],input,"private TG test",async id=>{thread=id;});
                    console.log(JSON.stringify({response,thread}))"""
                    obj = json.loads(
                        subprocess.check_output(
                            [
                                "node",
                                "--input-type=module",
                                "-e",
                                cmd,
                                json.dumps(ticket),
                                f"ws://127.0.0.1:{gport}/ws",
                            ],
                            cwd=P / "apps/telegram-bot",
                            text=True,
                            timeout=35,
                        )
                    )
                    assert obj["response"] == "mock model says hello", obj
                    assert received[-1]["model"] == ticket["model"], received[-1]["model"]
                    # Codex 0.180 pins the initial wire effort for cache reuse.
                    # Later changes arrive as configuration_update input items.
                    levels = [received[-1]["reasoning"]["effort"]] + [
                        x["reasoning"]["effort"] for x in received[-1]["input"] if x.get("type") == "configuration_update"
                    ]
                    assert levels[-1] == ("disabled" if expected == "persistent" else expected), levels
                    if n == 6:
                        first = obj["thread"]
                        assert send("remember", n, sessionId=sid, threadId=first)["ok"]
                    else:
                        assert obj["thread"] == first
                    assert send("verify", n, sessionId=sid, threadId=obj["thread"])["ok"]
                    assert send("chat", n)["duplicate"] and len(received) == n // 2 - 1
                print("Telegram native Persistent, resume, effort switch and default reset with real Codex succeeded")
                check_telegram_media_and_interrupt(model, send, gport, workspace)
                check_forwarded_photo(gport, workspace, bot)
                # A global model is only a default, and is evaluated against
                # the actual workspace catalog before starting a web thread.
                policy = {"order": ["gpt-6.3-astra"], "defaultModel": "gpt-6.3-astra"}
                endpoint = base + "/admin/settings/models"
                httpx.put(endpoint, headers=headers, json=policy).raise_for_status()
                assert send("chat", 15)["model"] == "gpt-6.3-astra"
                with Client(gport, "/ws?session=" + sid, token) as ws:
                    assert init(ws) == sid
                    for n, args in enumerate([{}, {"model": "gpt-5.5"}], 2):
                        started = rpc(ws, n, "thread/start", {"cwd": str(workspace), **args})
                        assert started["model"] == args.get("model", "gpt-6.3-astra")
                httpx.put(endpoint, headers=headers, json={"order": [], "defaultModel": None}).raise_for_status()
                print("OK platform model defaults and explicit override")
            before = len(received)
            check_catalog(model, base, gport, sid, token, home)
            assert len(received) == before and len(apps) == 1
    model.shutdown()
    model.server_close()


if __name__ == "__main__":
    run()
