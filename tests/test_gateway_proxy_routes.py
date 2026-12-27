import importlib.util
import pathlib
import sys
import unittest
from unittest import mock


ROOT = pathlib.Path(__file__).resolve().parents[1]
APP_PATH = ROOT / "apps/api/app.py"
SPEC = importlib.util.spec_from_file_location("argus_app", APP_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError(f"Unable to load module from {APP_PATH}")
argus_app = importlib.util.module_from_spec(SPEC)
sys.modules.setdefault("argus_app", argus_app)
SPEC.loader.exec_module(argus_app)


class InMemoryStateStore:
    def __init__(self) -> None:
        self.state = argus_app.SessionState()

    async def load(self):
        return self.state

    async def update(self, fn):
        fn(self.state)
        return self.state


class GatewayProxyRouteTests(unittest.IsolatedAsyncioTestCase):
    def make_request(self, path, method="GET", *, query=b"", token=""):
        return argus_app.Request(
            {
                "type": "http",
                "method": method,
                "path": path,
                "headers": [(b"host", b"testserver")]
                + ([(b"authorization", f"Bearer {token}".encode())] if token else []),
                "query_string": query,
                "scheme": "http",
                "server": ("testserver", 80),
                "client": ("127.0.0.1", 12345),
                "root_path": "",
            }
        )

    def test_codex_models_uses_session_channel_and_preserves_metadata(self):
        master = "fixture-master"
        token = argus_app._openai_proxy_derive_session_token(master, "sess_123")
        request = self.make_request("/openai/v1/models", query=b"client_version=0.173.0", token=token)
        metadata = b'{"models":[{"slug":"kimi-k3","context_window":12345}],"extra":"preserved"}'
        manager = mock.Mock()
        manager.model_access_allowed.return_value = True
        manager.resolve_openai_proxy_target_for_session.return_value = {
            "baseUrl": "https://0-0.pro/v1",
            "apiKey": "fixture-channel-key",
        }
        upstream = mock.MagicMock(status_code=200)
        upstream.__enter__.return_value = upstream
        with (
            mock.patch.dict(argus_app.os.environ, {"ARGUS_OPENAI_TOKEN": master}),
            mock.patch.object(argus_app, "_get_manager_or_500", return_value=manager),
            mock.patch.object(argus_app.requests, "get", return_value=upstream) as get,
        ):
            upstream.iter_content.return_value = [metadata[:12], metadata[12:]]
            response = argus_app.openai_codex_models_proxy(request)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.body, metadata)
            self.assertEqual(response.headers["cache-control"], "private, no-store")
            manager.resolve_openai_proxy_target_for_session.assert_called_once_with("sess_123")
            get.assert_called_once_with(
                "https://0-0.pro/v1/codex/models",
                params={"client_version": "0.173.0"},
                headers={"Authorization": "Bearer fixture-channel-key", "Accept": "application/json"},
                allow_redirects=False,
                stream=True,
                timeout=(3, 10),
            )
            scope = argus_app._catalog_scope("sess_123", manager.resolve_openai_proxy_target_for_session.return_value)
            scoped = self.make_request(
                "/openai/v1/models", query=f"argus_catalog={scope}&client_version=0.180.0".encode(), token=token
            )
            self.assertEqual(argus_app.openai_codex_models_proxy(scoped).body, metadata)
            self.assertEqual(get.call_args.kwargs["params"], {"client_version": "0.180.0"})
            upstream.iter_content.return_value = [b'{"data":[{"id":"only-an-id"}]}']
            with self.assertRaises(argus_app.HTTPException) as caught:
                argus_app.openai_codex_models_proxy(request)
            self.assertEqual(caught.exception.status_code, 502)
            upstream.status_code = 302
            with self.assertRaises(argus_app.HTTPException) as caught:
                argus_app.openai_codex_models_proxy(request)
            self.assertEqual(caught.exception.status_code, 502)

    def test_codex_models_does_not_accept_unscoped_or_untrusted_requests(self):
        master = "fixture-master"
        token = argus_app._openai_proxy_derive_session_token(master, "sess_123")
        path = "/openai/v1/models"
        manager = mock.Mock()
        manager.model_access_allowed.return_value = True
        manager.resolve_openai_proxy_target_for_session.return_value = {
            "baseUrl": "https://other-channel.invalid/v1",
            "apiKey": "fixture-key",
        }
        with (
            mock.patch.dict(argus_app.os.environ, {"ARGUS_OPENAI_TOKEN": master}),
            mock.patch.object(argus_app, "_get_manager_or_500", return_value=manager),
            mock.patch.object(argus_app.requests, "get") as get,
        ):
            for auth, query, status in (
                (master, b"client_version=0.173.0", 401),
                (token, b"", 400),
                (token, b"client_version=0.173.0&client_version=0.171.0", 400),
                (token, b"client_version=0.173.0&url=other", 400),
                (token, b"argus_catalog=bad&client_version=0.180.0", 400),
                (token, b"argus_catalog=" + b"a" * 32 + b"&argus_catalog=" + b"a" * 32 + b"&client_version=0.180.0", 400),
                (token, b"client_version=0.173.0", 404),
            ):
                with self.subTest(query=query, status=status), self.assertRaises(argus_app.HTTPException) as caught:
                    argus_app.openai_codex_models_proxy(self.make_request(path, query=query, token=auth))
                self.assertEqual(caught.exception.status_code, status)
            get.assert_not_called()

    def test_custom_channel_preserves_tls_identity_and_limits_network_scope(self):
        url = "https://models.example.com/v1/responses"
        with mock.patch.object(argus_app.socket, "getaddrinfo") as lookup, mock.patch.object(
            argus_app.requests.Session, "post"
        ) as post:
            lookup.return_value = [(None, None, None, None, ("127.0.0.1", 443))]
            with self.assertRaises(argus_app.requests.RequestException):
                argus_app._post_custom_channel(url, headers={})
            post.assert_not_called()
            lookup.return_value = [(None, None, None, None, ("1.1.1.1", 443))]
            argus_app._post_custom_channel(url, headers={})
            post.assert_called_once_with(
                "https://1.1.1.1:443/v1/responses", headers={"Host": "models.example.com"}, allow_redirects=False
            )

    async def test_openai_compact_proxy_forwards_to_compact_child_path(self) -> None:
        request = self.make_request("/openai/v1/responses/compact", method="POST")
        upstream_payload = {"type": "response.completed", "response": {"id": "resp_1"}}
        upstream = mock.Mock()
        upstream.status_code = 200
        upstream.headers = {"content-type": "application/json"}
        upstream.content = b'{"ok":true}'
        upstream.json.return_value = upstream_payload
        upstream.close = mock.Mock()

        manager = mock.Mock()
        manager.model_access_allowed.return_value = True
        manager.resolve_openai_proxy_target_for_session.return_value = {
            "ownerUserId": None,
            "channelId": "gateway",
            "name": "gateway",
            "upstreamUrl": "https://upstream.invalid/v1/responses",
            "apiKey": "sk-test",
        }

        with (
            mock.patch.object(
                argus_app,
                "_openai_proxy_require_token",
                side_effect=lambda req: setattr(req.state, "openai_scoped_session_id", "sess_123"),
            ),
            mock.patch.object(argus_app, "_get_manager_or_500", return_value=manager),
            mock.patch.object(argus_app.requests, "post", return_value=upstream) as post_mock,
        ):
            response = argus_app.openai_responses_compact_proxy(request, {"model": "gpt-5.5"})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.body, b'{"ok":true}')
        self.assertEqual(
            post_mock.call_args.args[0],
            "https://upstream.invalid/v1/responses/compact",
        )

    async def test_upstream_jsonrpc_normalizer_adds_protocol_version(self) -> None:
        raw = {"method": "initialize", "id": 1, "params": {}}

        encoded = argus_app._jsonrpc_upstream_text(raw)

        self.assertEqual(
            encoded,
            '{"method": "initialize", "id": 1, "params": {}, "jsonrpc": "2.0"}',
        )
        self.assertNotIn("jsonrpc", raw)

    async def test_upstream_jsonrpc_normalizer_preserves_existing_version(self) -> None:
        raw = {"jsonrpc": "2.0", "method": "initialize", "id": 1}

        normalized = argus_app._with_jsonrpc_version_for_upstream(raw)

        self.assertIs(normalized, raw)

    async def test_ownerless_openai_proxy_respects_disabled_gateway_default(self) -> None:
        store = InMemoryStateStore()
        store.state.gateway_openai_default_enabled = False
        store.state.gateway_openai_default_source = "env"
        manager = argus_app.SessionManager(
            state_store=store,
        )
        try:
            with mock.patch.dict(argus_app.os.environ, {"OPENAI_API_KEY": "sk-test"}, clear=False):
                with self.assertRaisesRegex(RuntimeError, "disabled by default"):
                    manager.resolve_openai_proxy_target_for_session("sess_ownerless")
        finally:
            await manager.stop()
