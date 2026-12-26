import os
import pathlib
import socket
import subprocess
import tempfile
import time
import tomllib
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]
PROXY = "http://gateway.example.test/v1"
RUN_APP_SERVER = ROOT / "run_app_server.sh"


def free_tcp_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class AppServerTcpBridgeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        tmp = pathlib.Path(self.tmpdir.name)
        self.home = tmp / "home"
        self.workspace = tmp / "workspace"
        self.runner = tmp / "runner.sh"
        self.runner.write_text(
            f"#!/usr/bin/env sh\ntouch {tmp}/started\necho diagnostic >&2\nexec cat\n", encoding="utf-8"
        )
        self.runner.chmod(0o755)
        self.port = free_tcp_port()
        env = {
            "PATH": os.environ["PATH"],
            "ARGUS_CODEX_OPENAI_PROXY_BASE_URL": PROXY,
            "APP_HOME": str(self.home),
            "APP_WORKSPACE": str(self.workspace),
            "ARGUS_APP_SERVER_RUNNER": str(self.runner),
            "ARGUS_APP_SERVER_TCP_HOST": "127.0.0.1",
            "ARGUS_APP_SERVER_TCP_PORT": str(self.port),
            "ARGUS_APP_SERVER_FIRST_LINE_TIMEOUT": "0.2s",
        }
        self.proc = subprocess.Popen(
            ["sh", str(RUN_APP_SERVER), "--listen"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            text=False,
        )
        self._wait_for_bridge()

    def tearDown(self) -> None:
        self.proc.terminate()
        try:
            self.proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=2)
        self.tmpdir.cleanup()

    def _wait_for_bridge(self) -> None:
        deadline = time.monotonic() + 3
        last_error = None
        while time.monotonic() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.1):
                    return
            except OSError as exc:
                last_error = exc
                time.sleep(0.05)
        raise AssertionError(f"bridge did not start: {last_error}")

    def test_managed_ssh_can_read_the_provider_before_the_first_gateway_message(self) -> None:
        data = tomllib.loads((self.workspace / ".codex" / "config.toml").read_text())
        provider = data["model_providers"][data["model_provider"]]
        self.assertFalse(provider["requires_openai_auth"])
        self.assertEqual(provider["base_url"], PROXY)
        self.assertEqual(provider["env_key"], "ARGUS_OPENAI_TOKEN")
        self.assertFalse((self.workspace / ".codex" / "auth.json").exists())
        self.assertFalse((self.runner.parent / "started").exists())

    def test_empty_probe_does_not_start_runner(self) -> None:
        with socket.create_connection(("127.0.0.1", self.port), timeout=1):
            pass
        time.sleep(0.3)

        self.assertFalse((self.runner.parent / "started").exists())

    def test_non_json_first_line_does_not_start_runner(self) -> None:
        with socket.create_connection(("127.0.0.1", self.port), timeout=1) as sock:
            sock.sendall(b"GET / HTTP/1.1\r\n\r\n")
            sock.shutdown(socket.SHUT_WR)
            try:
                self.assertEqual(sock.recv(1024), b"")
            except ConnectionResetError:
                pass
        time.sleep(0.1)

        self.assertFalse((self.runner.parent / "started").exists())

    def test_partial_and_long_frames_are_not_truncated(self):
        payload = b'{"id":"request","params":{"content":"' + b"x" * 300000 + b'"}}\n' + b'{"next":true}\n'
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as sock:
            sock.sendall(payload[:4])
            sock.sendall(payload[4:])
            sock.shutdown(socket.SHUT_WR)
            with sock.makefile("rb") as reader:
                self.assertEqual(reader.read(), payload)

    def test_invalid_json_does_not_start_codex(self):
        with socket.create_connection(("127.0.0.1", self.port), timeout=2) as sock:
            sock.sendall(b"{not valid}\n")
            self.assertEqual(sock.recv(32), b"")
        self.assertFalse((self.runner.parent / "started").exists())

    def test_jsonl_connection_replays_first_line_and_remaining_input(self) -> None:
        payload = b'{"id":1,"method":"initialize"}\n{"method":"initialized"}\n'
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as sock:
            sock.sendall(payload)
            sock.shutdown(socket.SHUT_WR)
            chunks = []
            while True:
                data = sock.recv(1024)
                if not data:
                    break
                chunks.append(data)

        self.assertEqual(b"".join(chunks), payload)
        self.assertTrue((self.runner.parent / "started").exists())
        self.assertFalse((self.workspace / "AGENTS.md").exists())


if __name__ == "__main__":
    unittest.main()
