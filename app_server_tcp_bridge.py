#!/usr/bin/env python3

import json
import os
import re
import socket
import subprocess
import sys
import threading
import time


def parse_timeout_seconds(raw: str) -> float:
    match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)([smhd]?)", raw.strip())
    if not match:
        raise ValueError("timeout must be like 10s, 0.5s, 1m, or 1h")
    value = float(match.group(1))
    unit = match.group(2)
    if unit == "m":
        value *= 60
    elif unit == "h":
        value *= 3600
    elif unit == "d":
        value *= 86400
    return value


def read_first_frame(conn: socket.socket, timeout_s: float, max_bytes: int) -> bytes | None:
    """Wait for a complete JSONL request. Keep any bytes read past the newline."""
    deadline = time.monotonic() + timeout_s
    data = bytearray()
    while len(data) <= max_bytes:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        conn.settimeout(remaining)
        chunk = conn.recv(min(65536, max_bytes + 1 - len(data)))
        if not chunk:
            return None
        data.extend(chunk)
        if b"\n" in chunk:
            first, _, _ = data.partition(b"\n")
            if not first.lstrip().startswith(b"{") or not isinstance(json.loads(first), dict):
                return None
            return bytes(data)
    raise ValueError("first JSONL line exceeds limit")


def handle_connection(conn: socket.socket, runner_path: str, timeout_s: float, max_first_line_bytes: int) -> None:
    with conn:
        try:
            first = read_first_frame(conn, timeout_s, max_first_line_bytes)
        except (OSError, ValueError):
            return
        if first is None:
            return
        conn.settimeout(None)
        # Pass stdout directly to the gateway. Keep stderr in the Pod log.
        # A buffered stdin pipe makes write() complete even for large frames.
        with subprocess.Popen([runner_path], stdin=subprocess.PIPE, stdout=conn) as proc:

            def feed() -> None:
                assert proc.stdin is not None
                try:
                    with proc.stdin:
                        chunk = first
                        while chunk:
                            proc.stdin.write(chunk)
                            proc.stdin.flush()
                            chunk = conn.recv(65536)
                except OSError:
                    pass
                # A clean half-close can still have a final response pending.
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()

            worker = threading.Thread(target=feed, daemon=True)
            worker.start()
            proc.wait()
            try:
                conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            worker.join(timeout=1)


def main() -> int:
    host = os.getenv("ARGUS_APP_SERVER_TCP_HOST", "0.0.0.0")
    port = int(os.getenv("ARGUS_APP_SERVER_TCP_PORT", "7777"))
    runner_path = os.getenv("ARGUS_APP_SERVER_RUNNER", "/app/run_app_server.sh")
    timeout_s = parse_timeout_seconds(os.getenv("ARGUS_APP_SERVER_FIRST_LINE_TIMEOUT", "10s"))
    max_first_line_bytes = int(os.getenv("ARGUS_APP_SERVER_FIRST_LINE_MAX_BYTES", str(1024 * 1024)))

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((host, port))
        listener.listen(int(os.getenv("ARGUS_APP_SERVER_TCP_BACKLOG", "128")))
        print(f"argus bridge: listening on {host}:{port}", file=sys.stderr, flush=True)
        while True:
            conn, _addr = listener.accept()
            thread = threading.Thread(
                target=handle_connection,
                args=(conn, runner_path, timeout_s, max_first_line_bytes),
                daemon=True,
            )
            thread.start()


if __name__ == "__main__":
    raise SystemExit(main())
