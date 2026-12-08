import asyncio
import importlib.util
import os
import pathlib
import sys
import tempfile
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
        self.state = argus_app.PersistedGatewayAutomationState()

    async def load(self):
        return self.state

    async def update(self, fn):
        fn(self.state)
        return self.state


class GatewayProxyRouteTests(unittest.IsolatedAsyncioTestCase):
    async def test_agent_identity_only_reuses_access_checks_without_model_or_channel_lookup(self):
        request = mock.Mock(json=mock.AsyncMock(return_value={"chatKey": "22", "identityOnly": True}))
        automation = mock.Mock()
        automation.resolve_owner_user_id_for_private_chat_key.return_value = 44
        automation.is_user_banned.return_value = False
        automation.can_user_access_agent_id.return_value = True
        with (
            mock.patch.object(argus_app, "_http_require_token") as require_token,
            mock.patch.object(argus_app, "_get_automation_or_500", return_value=automation),
            mock.patch.object(argus_app, "_automation_model_payload") as model_payload,
        ):
            result = await argus_app.automation_agent_list(request)
            self.assertEqual(result, {"ok": True, "userId": 44})
            require_token.assert_called_once_with(request)
            automation.can_user_access_agent_id.assert_called_once_with(user_id=44, agent_id="u44-main")
            automation.list_channels_for_user.assert_not_called()
            automation.list_agents_for_user.assert_not_called()
            model_payload.assert_not_called()
            automation.can_user_access_agent_id.return_value = False
            with self.assertRaises(argus_app.HTTPException) as caught:
                await argus_app.automation_agent_list(request)
            self.assertEqual(caught.exception.status_code, 400)

    async def test_admin_ban_persists_and_blocks_existing_account_access(self):
        with tempfile.TemporaryDirectory() as directory:
            db_path = pathlib.Path(directory) / "automation.db"
            store = argus_app._SQLiteAutomationStateStore(db_path, legacy_state_path=None)
            await store.load()
            automation = argus_app.AutomationManager(
                state_store=store, home_host_path=None, workspace_host_path=None,
            )
            password = "test-account-password"
            admin = await automation.register_console_user(email="admin@example.test", password=password)
            user = await automation.register_console_user(email="member@example.test", password=password)
            _, admin_token = await automation.issue_console_session(user_id=admin.user_id)
            _, session_token = await automation.issue_console_session(user_id=user.user_id)
            _, key = await automation.issue_developer_api_key(user_id=user.user_id, name="Integration")
            _, link_token = await automation.issue_telegram_link_token(user_id=user.user_id)
            await automation.claim_telegram_link_token(token=link_token, telegram_user_id=12345)
            socket = mock.Mock(close=mock.AsyncMock())
            automation._user_websockets[user.user_id] = {socket}
            await automation.set_user_max_agents(user_id=user.user_id, max_agents=8)

            def request(token, **body):
                return mock.Mock(
                    headers={"authorization": f"Bearer {token}"},
                    query_params={},
                    json=mock.AsyncMock(return_value=body),
                )

            with (
                mock.patch.object(argus_app.app.state, "automation", automation, create=True),
                mock.patch.dict(os.environ, {"ARGUS_TOKEN": "test-admin-token"}),
            ):
                with self.assertRaises(argus_app.HTTPException) as self_ban:
                    await argus_app.admin_user_ban(admin.user_id, request(admin_token, banned=True))
                self.assertEqual(self_ban.exception.status_code, 400)
                with self.assertRaises(argus_app.HTTPException) as forbidden:
                    await argus_app.admin_user_ban(user.user_id, request(session_token, banned=True))
                self.assertEqual(forbidden.exception.status_code, 403)
                with self.assertRaises(argus_app.HTTPException) as malformed:
                    await argus_app.admin_user_ban(user.user_id, request(admin_token, banned="false"))
                self.assertEqual(malformed.exception.status_code, 400)
                with self.assertRaises(argus_app.HTTPException) as missing:
                    await argus_app.admin_user_ban(999, request(admin_token, banned=True))
                self.assertEqual(missing.exception.status_code, 404)

                result = await argus_app.admin_user_ban(user.user_id, request(admin_token, banned=True))
                self.assertTrue(result["banned"])
                socket.close.assert_awaited_once_with(code=1008, reason="Account banned")
                self.assertIsNone(argus_app._resolve_auth_principal_from_token(session_token))
                self.assertIsNone(argus_app._resolve_auth_principal_from_token(key))
                with self.assertRaisesRegex(PermissionError, "Account banned"):
                    automation.authenticate_console_user(email="member@example.test", password=password)
                with self.assertRaisesRegex(PermissionError, "Account banned"):
                    await automation.issue_console_session(user_id=user.user_id)
                with self.assertRaisesRegex(PermissionError, "Account banned"):
                    await automation.ensure_telegram_console_user(telegram_user_id=12345)
                with self.assertRaisesRegex(PermissionError, "Account banned"):
                    await automation.enqueue_user_input(
                        session_id="session", thread_id=None, target=None, text="test",
                        source_channel="telegram_bot", source_chat_key="-12", source_telegram_user_id=12345,
                    )
                access = await argus_app.automation_user_telegram_access(
                    request("test-admin-token", telegramUserId=12345),
                )
                self.assertTrue(access["banned"])
                self.assertEqual(automation.max_agents_override_for_user(user_id=user.user_id), 8)
                await automation.set_user_max_agents(user_id=user.user_id, max_agents=None)
                restored = await argus_app._SQLiteAutomationStateStore(db_path, legacy_state_path=None).load()
                self.assertTrue(restored.user_limits[str(user.user_id)].banned)

                result = await argus_app.admin_user_ban(user.user_id, request(admin_token, banned=False))
                self.assertFalse(result["banned"])
                self.assertFalse(automation.is_telegram_user_banned(12345))
                self.assertIsNotNone(argus_app._resolve_auth_principal_from_token(key))
                self.assertIsNone(argus_app._resolve_auth_principal_from_token(session_token))
                self.assertEqual(automation.authenticate_console_user(email="member@example.test", password=password).user_id, user.user_id)

    def make_request(self, path: str, method: str = "GET", *, query: bytes = b"", token: str = ""):
        return argus_app.Request(
            {
                "type": "http",
                "method": method,
                "path": path,
                "headers": [(b"host", b"testserver")] + ([(b"authorization", f"Bearer {token}".encode())] if token else []),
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
        automation = mock.Mock()
        automation.resolve_openai_proxy_target_for_session.return_value = {
            "baseUrl": "https://0-0.pro/v1", "apiKey": "fixture-channel-key",
        }
        upstream = mock.MagicMock(status_code=200)
        upstream.__enter__.return_value = upstream
        with (
            mock.patch.dict(argus_app.os.environ, {"ARGUS_OPENAI_TOKEN": master}),
            mock.patch.object(argus_app, "_get_automation_or_500", return_value=automation),
            mock.patch.object(argus_app.requests, "get", return_value=upstream) as get,
        ):
            upstream.iter_content.return_value = [metadata[:12], metadata[12:]]
            response = argus_app.openai_codex_models_proxy(request)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.body, metadata)
            self.assertEqual(response.headers["cache-control"], "private, no-store")
            automation.resolve_openai_proxy_target_for_session.assert_called_once_with("sess_123")
            get.assert_called_once_with(
                "https://0-0.pro/v1/codex/models",
                params={"client_version": "0.173.0"},
                headers={"Authorization": "Bearer fixture-channel-key", "Accept": "application/json"},
                allow_redirects=False, stream=True, timeout=(3, 10),
            )
            upstream.iter_content.return_value = [b'{"data":[{"id":"only-an-id"}]}']
            with self.assertRaises(argus_app.HTTPException) as caught:
                argus_app.openai_codex_models_proxy(request)
            self.assertEqual(caught.exception.status_code, 502)
            upstream.status_code = 302
            with self.assertRaises(argus_app.HTTPException) as caught:
                argus_app.openai_codex_models_proxy(request)
            self.assertEqual(caught.exception.status_code, 502)

    async def test_configure_native_live_session_sets_model_catalog_url(self):
        live = mock.Mock(metadata={}, workspace_runtime_path=None)
        placement = mock.Mock(workspace_path=None)
        with (
            mock.patch.dict(argus_app.os.environ, {"ARGUS_OPENAI_TOKEN": "fixture-master"}),
            mock.patch.object(argus_app, "_public_gateway_base_url", return_value="https://argus.example"),
            mock.patch.object(argus_app, "_resolve_agent_model_for_session", return_value="gpt-5.5"),
            mock.patch.object(argus_app, "_live_session_rpc", new=mock.AsyncMock()) as rpc,
        ):
            await argus_app._configure_native_live_session("sess_native", live, placement)
        rpc.assert_awaited_once()
        edits = rpc.await_args.args[2]["edits"]
        provider_edit = next(e for e in edits if e["keyPath"] == "model_providers.OpenAI")
        self.assertEqual(provider_edit["value"]["base_url"], "https://argus.example/openai/v1")
        self.assertEqual(provider_edit["value"]["model_catalog_url"], "https://argus.example/openai/v1/models")

    def test_codex_models_does_not_accept_unscoped_or_untrusted_requests(self):
        master = "fixture-master"
        token = argus_app._openai_proxy_derive_session_token(master, "sess_123")
        path = "/openai/v1/models"
        automation = mock.Mock()
        automation.resolve_openai_proxy_target_for_session.return_value = {
            "baseUrl": "https://other-channel.invalid/v1", "apiKey": "fixture-key",
        }
        with (
            mock.patch.dict(argus_app.os.environ, {"ARGUS_OPENAI_TOKEN": master}),
            mock.patch.object(argus_app, "_get_automation_or_500", return_value=automation),
            mock.patch.object(argus_app.requests, "get") as get,
        ):
            for auth, query, status in (
                (master, b"client_version=0.173.0", 401),
                (token, b"", 400),
                (token, b"client_version=0.173.0&client_version=0.171.0", 400),
                (token, b"client_version=0.173.0&url=other", 400),
                (token, b"client_version=0.173.0", 404),
            ):
                with self.subTest(query=query, status=status), self.assertRaises(argus_app.HTTPException) as caught:
                    argus_app.openai_codex_models_proxy(self.make_request(path, query=query, token=auth))
                self.assertEqual(caught.exception.status_code, status)
            get.assert_not_called()

    async def test_lane_watchdog_counts_recent_runtime_activity(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        session_id = "sess_watchdog"
        thread_id = "thread_watchdog"
        lane = manager.lane(session_id, thread_id)
        now_ms = argus_app._now_ms()
        lane.busy = True
        lane.busy_since_ms = now_ms - 2_000_000
        lane.last_progress_at_ms = now_ms - 2_000_000

        class LiveSession:
            last_upstream_activity_by_thread = {thread_id: now_ms - 1_000}

        previous_sessions = getattr(argus_app.app.state, "sessions", None)
        argus_app.app.state.sessions = {session_id: LiveSession()}
        try:
            with mock.patch.object(manager, "_unstick_session", new=mock.AsyncMock()) as unstick:
                await manager._lane_watchdog_tick()
                unstick.assert_not_awaited()
                self.assertEqual(lane.last_progress_at_ms, now_ms - 1_000)
        finally:
            if previous_sessions is None:
                try:
                    delattr(argus_app.app.state, "sessions")
                except Exception:
                    pass
            else:
                argus_app.app.state.sessions = previous_sessions
            await manager.stop()

    async def test_openai_compact_proxy_forwards_to_compact_child_path(self) -> None:
        request = self.make_request("/openai/v1/responses/compact", method="POST")
        upstream_payload = {"type": "response.completed", "response": {"id": "resp_1"}}
        upstream = mock.Mock()
        upstream.status_code = 200
        upstream.headers = {"content-type": "application/json"}
        upstream.content = b'{"ok":true}'
        upstream.json.return_value = upstream_payload
        upstream.close = mock.Mock()

        automation = mock.Mock()
        automation.resolve_openai_proxy_target_for_session.return_value = {
            "ownerUserId": None,
            "channelId": "gateway",
            "name": "gateway",
            "upstreamUrl": "https://upstream.invalid/v1/responses",
            "apiKey": "sk-test",
        }

        with (
            mock.patch.object(argus_app, "_openai_proxy_require_token", side_effect=lambda req: setattr(req.state, "openai_scoped_session_id", "sess_123")),
            mock.patch.object(argus_app, "_get_automation_or_500", return_value=automation),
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

    async def test_gateway_default_model_is_available(self) -> None:
        self.assertEqual(argus_app.ARGUS_AGENT_MODEL_DEFAULT, "gpt-5.5")
        self.assertEqual(
            argus_app.ARGUS_GATEWAY_AGENT_MODELS,
            (
                "gpt-5.2",
                "gpt-5.4",
                "gpt-5.5",
                "gpt-5.6-sol",
                "gpt-5.6-terra",
                "gpt-5.6-luna",
            ),
        )
        catalog = argus_app._static_model_catalog(
            models=argus_app.ARGUS_GATEWAY_AGENT_MODELS,
            source="static",
        )
        self.assertEqual(catalog["availableModels"], list(argus_app.ARGUS_GATEWAY_AGENT_MODELS))

    async def test_gateway_new_models_can_be_selected_without_changing_default(self) -> None:
        with tempfile.TemporaryDirectory() as workspace:
            store = InMemoryStateStore()
            store.state.user_channels["1"] = argus_app.PersistedUserChannelState(
                current_channel_id=argus_app.CHANNEL_ID_GATEWAY,
            )
            store.state.agents["u1-main"] = argus_app.PersistedAgentRuntime(
                agent_id="u1-main",
                session_id="aaaaaaaaaaaa",
                workspace_host_path=workspace,
                created_at_ms=1,
                owner_user_id=1,
                short_name="main",
                provisioning_state=argus_app.AGENT_PROVISIONING_STATE_PENDING,
            )
            manager = argus_app.AutomationManager(
                state_store=store,
                home_host_path=workspace,
                workspace_host_path=workspace,
            )
            try:
                with mock.patch.object(argus_app, "_require_user_agent_support", return_value=None):
                    for model in ("gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"):
                        updated, workspace_synced = await manager.set_user_agent_model(
                            user_id=1,
                            agent_id="u1-main",
                            model=model,
                        )
                        self.assertEqual(updated.model, model)
                        self.assertFalse(workspace_synced)
                        self.assertEqual(
                            pathlib.Path(workspace, ".codex", argus_app.ARGUS_AGENT_MODEL_FILE).read_text().strip(),
                            model,
                        )

                    with self.assertRaisesRegex(ValueError, "Invalid model for gateway channel"):
                        await manager.set_user_agent_model(
                            user_id=1,
                            agent_id="u1-main",
                            model="gpt-5.6-unknown",
                        )
            finally:
                await manager.stop()

    async def test_assemble_turn_input_includes_telegram_sender_identity(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        try:
            with (
                mock.patch.object(manager, "_read_project_context_block", new=mock.AsyncMock(return_value="")),
                mock.patch.object(manager, "_read_skills_prompt_block", new=mock.AsyncMock(return_value="")),
                mock.patch.object(manager, "_drain_system_events", new=mock.AsyncMock(return_value=[])),
            ):
                assembled = await manager._assemble_turn_input(
                    "sess_1",
                    "thread_1",
                    user_text="你知道我的 tg id 吗？",
                    heartbeat=False,
                    source_channel="telegram",
                    source_chat_key="-4633273294",
                    source_telegram_user_id=917527833,
                    source_username="@alice_dev",
                    source_first_name="Alice",
                    source_last_name="Ng",
                )
        finally:
            await manager.stop()

        self.assertIn("[SOURCE]", assembled)
        self.assertIn("channel: telegram", assembled)
        self.assertIn("chatKey: -4633273294", assembled)
        self.assertIn("telegramUserId: 917527833", assembled)
        self.assertIn("username: alice_dev", assembled)
        self.assertIn("firstName: Alice", assembled)
        self.assertIn("lastName: Ng", assembled)

    async def test_ownerless_openai_proxy_respects_disabled_gateway_default(self) -> None:
        store = InMemoryStateStore()
        store.state.gateway_openai_default_enabled = False
        store.state.gateway_openai_default_source = "env"
        manager = argus_app.AutomationManager(
            state_store=store,
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        try:
            with mock.patch.dict(argus_app.os.environ, {"OPENAI_API_KEY": "sk-test"}, clear=False):
                with self.assertRaisesRegex(RuntimeError, "disabled by default"):
                    manager.resolve_openai_proxy_target_for_session("sess_ownerless")
        finally:
            await manager.stop()

    async def test_agent_resolve_payload_can_skip_model_catalog(self) -> None:
        automation = mock.Mock()
        automation.is_user_banned.return_value = False
        automation.resolve_owner_user_id_for_private_chat_key.return_value = 1
        automation._store = mock.Mock(state=mock.Mock(chat_bindings={"1": "u1-main"}))
        automation.can_user_access_agent_id.return_value = True
        automation.resolve_agent_session_id.return_value = "sess_1"
        automation._get_agent.return_value = mock.Mock(owner_user_id=1, model="gpt-5.5")
        automation.list_channels_for_user.return_value = {
            "currentChannelId": "0-0.pro",
            "currentChannel": {"channelId": "0-0.pro", "name": "0-0.pro"},
        }
        automation._channel_adjusted_agent_model.return_value = "gpt-5.5"

        model_payload = mock.AsyncMock(side_effect=AssertionError("model catalog should not be fetched"))
        with mock.patch.object(argus_app, "_automation_model_payload", model_payload):
            payload = await argus_app._automation_agent_resolve_payload(
                automation,
                chat_key="1",
                include_models=False,
            )

        self.assertEqual(payload["model"], "gpt-5.5")
        self.assertEqual(payload["availableModels"], ["gpt-5.5"])
        self.assertEqual(payload["modelSource"], "fallback")
        self.assertEqual(payload["currentChannelId"], "0-0.pro")
        model_payload.assert_not_called()

    async def test_agent_resolve_payload_includes_model_catalog_when_requested(self) -> None:
        automation = mock.Mock()
        automation.is_user_banned.return_value = False
        automation.resolve_owner_user_id_for_private_chat_key.return_value = 1
        automation._store = mock.Mock(state=mock.Mock(chat_bindings={"1": "u1-main"}))
        automation.can_user_access_agent_id.return_value = True
        automation.resolve_agent_session_id.return_value = "sess_1"
        automation._get_agent.return_value = mock.Mock(owner_user_id=1, model="gpt-5.5")
        automation.list_channels_for_user.return_value = {
            "currentChannelId": "gateway",
            "currentChannel": {"channelId": "gateway", "name": "gateway"},
        }
        automation._channel_adjusted_agent_model.return_value = "gpt-5.5"

        model_payload = mock.AsyncMock(
            return_value={
                "availableModels": ["gpt-5.2", "gpt-5.5"],
                "models": [{"id": "gpt-5.2"}, {"id": "gpt-5.5"}],
                "source": "upstream",
                "error": None,
            }
        )
        with mock.patch.object(argus_app, "_automation_model_payload", model_payload):
            payload = await argus_app._automation_agent_resolve_payload(
                automation,
                chat_key="1",
                include_models=True,
            )

        model_payload.assert_awaited_once()
        self.assertEqual(payload["availableModels"], ["gpt-5.2", "gpt-5.5"])
        self.assertEqual(payload["modelSource"], "upstream")
        self.assertEqual(payload["currentChannelId"], "gateway")

    async def test_mcp_get_returns_streaming_response_instead_of_405(self) -> None:
        request = self.make_request("/mcp", method="GET")
        session = mock.Mock(protocol_version="2025-11-25")

        with (
            mock.patch.object(argus_app, "_mcp_require_token", return_value=None),
            mock.patch.object(argus_app, "_mcp_get_session", return_value=session),
        ):
            response = await argus_app.mcp_get(request)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.media_type, "text/event-stream")
        self.assertEqual(response.headers.get("MCP-Protocol-Version"), "2025-11-25")

    async def test_non_user_turn_skips_telegram_delivery_without_warning(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        events: list[tuple[str, str, dict[str, object]]] = []

        def fake_event_log(level: str, event: str, **fields):
            events.append((level, event, fields))

        with (
            mock.patch.object(argus_app, "_event_log", side_effect=fake_event_log),
            mock.patch.object(manager, "_resolve_telegram_target_for_source", return_value=None),
            mock.patch.object(manager, "_resolve_telegram_target_for_turn", return_value=None),
        ):
            await manager._deliver_turn_text(
                "sess_1",
                "thread_1",
                "cron result",
                turn_id="turn_1",
                turn_kind=argus_app.TURN_KIND_CRON,
                source_channel=None,
                source_chat_key=None,
            )

        self.assertEqual(len(events), 1)
        self.assertEqual(events[0][0], "info")
        self.assertEqual(events[0][2]["reason"], "non_user_turn")

        events.clear()

        with (
            mock.patch.object(argus_app, "_event_log", side_effect=fake_event_log),
            mock.patch.object(manager, "_resolve_telegram_target_for_source", return_value=None),
            mock.patch.object(manager, "_resolve_telegram_target_for_turn", return_value=None),
        ):
            await manager._deliver_turn_text(
                "sess_1",
                "thread_1",
                "user result",
                turn_id="turn_2",
                turn_kind=argus_app.TURN_KIND_USER,
                source_channel=None,
                source_chat_key=None,
            )

        self.assertEqual(len(events), 1)
        self.assertEqual(events[0][0], "info")
        self.assertEqual(events[0][2]["reason"], "missing_target")

    async def test_failed_turn_delivers_error_to_telegram_but_interrupted_stays_silent(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        try:
            key = ("sess_1", "thread_1", "turn_failed")
            entry = manager._get_turn_text_entry(key)
            entry.update(
                {
                    "sourceChannel": "telegram",
                    "sourceChatKey": "123",
                    "turnKind": argus_app.TURN_KIND_USER,
                }
            )
            with mock.patch.object(manager, "_deliver_turn_text", new=mock.AsyncMock()) as deliver:
                manager.on_upstream_notification(
                    "sess_1",
                    {
                        "method": "turn/completed",
                        "params": {
                            "threadId": "thread_1",
                            "turnId": "turn_failed",
                            "turn": {"status": "failed", "error": {"message": "upstream rate limit"}},
                        },
                    },
                )
                await asyncio.sleep(0)
                deliver.assert_awaited_once_with(
                    "sess_1",
                    "thread_1",
                    "upstream rate limit",
                    turn_id="turn_failed",
                    turn_kind=argus_app.TURN_KIND_USER,
                    source_channel="telegram",
                    source_chat_key="123",
                )

            key = ("sess_1", "thread_1", "turn_interrupted")
            entry = manager._get_turn_text_entry(key)
            entry.update(
                {
                    "sourceChannel": "telegram",
                    "sourceChatKey": "123",
                    "turnKind": argus_app.TURN_KIND_USER,
                }
            )
            with mock.patch.object(manager, "_deliver_turn_text", new=mock.AsyncMock()) as deliver:
                manager.on_upstream_notification(
                    "sess_1",
                    {
                        "method": "turn/completed",
                        "params": {
                            "threadId": "thread_1",
                            "turnId": "turn_interrupted",
                            "turn": {"status": "interrupted", "error": {"message": "cancelled"}},
                        },
                    },
                )
                await asyncio.sleep(0)
                deliver.assert_not_awaited()
        finally:
            await manager.stop()

    async def test_bot_owned_telegram_turn_skips_gateway_delivery(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        events: list[tuple[str, str, dict[str, object]]] = []

        def fake_event_log(level: str, event: str, **fields):
            events.append((level, event, fields))

        with (
            mock.patch.object(argus_app, "_event_log", side_effect=fake_event_log),
            mock.patch.object(manager, "_resolve_telegram_target_for_source") as resolve_source,
            mock.patch.object(manager, "_resolve_telegram_target_for_turn") as resolve_turn,
            mock.patch.object(argus_app, "_telegram_send_markdown_message_parts", new=mock.AsyncMock()) as send_text,
        ):
            await manager._deliver_turn_text(
                "sess_1",
                "thread_1",
                "final answer",
                turn_id="turn_1",
                turn_kind=argus_app.TURN_KIND_USER,
                source_channel=argus_app.TELEGRAM_BOT_OWNED_SOURCE_CHANNEL,
                source_chat_key="123",
            )

        resolve_source.assert_not_called()
        resolve_turn.assert_not_called()
        send_text.assert_not_awaited()
        self.assertTrue(argus_app._is_telegram_source_channel(argus_app.TELEGRAM_BOT_OWNED_SOURCE_CHANNEL))
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0][0], "info")
        self.assertEqual(events[0][1], "gw.tg.final_delivery.skip")
        self.assertEqual(events[0][2]["reason"], "bot_owned_delivery")

    def test_bot_owned_telegram_source_context_is_forwarded_to_bot(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        params: dict[str, object] = {}

        manager._inject_source_context_into_notification(
            params,
            source_channel=argus_app.TELEGRAM_BOT_OWNED_SOURCE_CHANNEL,
            source_chat_key="123",
        )

        self.assertEqual(params["sourceChannel"], argus_app.TELEGRAM_BOT_OWNED_SOURCE_CHANNEL)
        self.assertEqual(params["sourceChatKey"], "123")

    async def test_user_no_text_token_skips_telegram_delivery(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        target = {"chat_id": 123}
        events: list[tuple[str, str, dict[str, object]]] = []

        def fake_event_log(level: str, event: str, **fields):
            events.append((level, event, fields))

        with (
            mock.patch.object(argus_app, "_event_log", side_effect=fake_event_log),
            mock.patch.object(
                manager,
                "_resolve_telegram_target_for_source",
                return_value=("tg-token", target, "telegram:123"),
            ),
            mock.patch.object(manager, "_resolve_telegram_target_for_turn", return_value=None),
            mock.patch.object(argus_app, "_telegram_send_markdown_message_parts", new=mock.AsyncMock()) as send_text,
        ):
            await manager._deliver_turn_text(
                "sess_1",
                "thread_1",
                "`NO_TEXT`",
                turn_id="turn_1",
                turn_kind=argus_app.TURN_KIND_USER,
                source_channel="telegram",
                source_chat_key="telegram:123",
            )

        send_text.assert_not_awaited()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0][0], "info")
        self.assertEqual(events[0][1], "gw.tg.final_delivery.skip")
        self.assertEqual(events[0][2]["reason"], "user_no_text_token")

    async def test_user_no_text_token_does_not_skip_regular_content(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        target = {"chat_id": 123}

        with (
            mock.patch.object(
                manager,
                "_resolve_telegram_target_for_source",
                return_value=("tg-token", target, "telegram:123"),
            ),
            mock.patch.object(manager, "_resolve_telegram_target_for_turn", return_value=None),
            mock.patch.object(argus_app, "_telegram_send_markdown_message_parts", new=mock.AsyncMock(return_value=[{"ok": True}])) as send_text,
            mock.patch.object(argus_app, "_event_log"),
        ):
            await manager._deliver_turn_text(
                "sess_1",
                "thread_1",
                "Mentioning NO_TEXT in a normal sentence.",
                turn_id="turn_1",
                turn_kind=argus_app.TURN_KIND_USER,
                source_channel="telegram",
                source_chat_key="telegram:123",
            )

        send_text.assert_awaited_once()

    def test_telegram_draft_payload_skips_user_no_text_token(self) -> None:
        self.assertEqual(
            argus_app._telegram_prepare_draft_payload("NO").get("action"),
            "hold",
        )
        self.assertEqual(
            argus_app._telegram_prepare_draft_payload("`NO_TEXT`").get("action"),
            "skip",
        )
        self.assertEqual(
            argus_app._telegram_prepare_draft_payload("Use NO_TEXT only when needed.").get("action"),
            "send",
        )

    def test_user_no_text_notification_filter_holds_and_skips_token(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        manager._remember_turn_kind(
            session_id="sess_1",
            thread_id="thread_1",
            turn_id="turn_1",
            kind=argus_app.TURN_KIND_USER,
        )

        first = {
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "thread_1",
                "turnId": "turn_1",
                "itemId": "item_1",
                "delta": "NO",
            },
        }
        manager.on_upstream_notification("sess_1", first)
        self.assertFalse(manager._prepare_user_no_text_notification_for_broadcast("sess_1", first))

        second = {
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "thread_1",
                "turnId": "turn_1",
                "itemId": "item_1",
                "delta": "_TEXT",
            },
        }
        manager.on_upstream_notification("sess_1", second)
        self.assertFalse(manager._prepare_user_no_text_notification_for_broadcast("sess_1", second))

        completed = {
            "method": "item/completed",
            "params": {
                "threadId": "thread_1",
                "turnId": "turn_1",
                "item": {"id": "item_1", "type": "agentMessage", "text": "NO_TEXT"},
            },
        }
        manager.on_upstream_notification("sess_1", completed)
        self.assertFalse(manager._prepare_user_no_text_notification_for_broadcast("sess_1", completed))

    def test_user_no_text_notification_filter_replays_held_prefix_when_content_diverges(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        manager._remember_turn_kind(
            session_id="sess_1",
            thread_id="thread_1",
            turn_id="turn_1",
            kind=argus_app.TURN_KIND_USER,
        )

        first = {
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "thread_1",
                "turnId": "turn_1",
                "itemId": "item_1",
                "delta": "NO",
            },
        }
        manager.on_upstream_notification("sess_1", first)
        self.assertFalse(manager._prepare_user_no_text_notification_for_broadcast("sess_1", first))

        second = {
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "thread_1",
                "turnId": "turn_1",
                "itemId": "item_1",
                "delta": " WAY",
            },
        }
        manager.on_upstream_notification("sess_1", second)
        self.assertTrue(manager._prepare_user_no_text_notification_for_broadcast("sess_1", second))
        self.assertEqual(second["params"]["delta"], "NO WAY")

    async def test_telegram_media_delivery_uses_resolved_session_workspace(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp/incorrect-home",
            workspace_host_path="/tmp/incorrect-workspaces",
        )
        target = {"chat_id": 123}

        with tempfile.TemporaryDirectory() as tmp:
            workspace_root = pathlib.Path(tmp) / "sess-abc123"
            media_path = workspace_root / "downloads" / "pic.jpg"
            media_path.parent.mkdir(parents=True)
            media_path.write_bytes(b"\xff\xd8\xff\xd9")

            with (
                mock.patch.object(
                    manager,
                    "_resolve_telegram_target_for_source",
                    return_value=("tg-token", target, "telegram:123"),
                ),
                mock.patch.object(manager, "_resolve_telegram_target_for_turn", return_value=None),
                mock.patch.object(
                    argus_app,
                    "_resolve_workspace_host_path_for_session",
                    return_value=str(workspace_root),
                ),
                mock.patch.object(argus_app, "_telegram_send_photo_file", new=mock.AsyncMock()) as send_photo,
                mock.patch.object(argus_app, "_telegram_send_document_file", new=mock.AsyncMock()) as send_document,
                mock.patch.object(
                    argus_app,
                    "_pull_session_workspace_file_to_local",
                    new=mock.AsyncMock(),
                ) as pull_file,
                mock.patch.object(argus_app, "_event_log"),
            ):
                await manager._deliver_turn_text(
                    "abc123",
                    "thread_1",
                    "MEDIA: ./downloads/pic.jpg",
                    turn_id="turn_1",
                    turn_kind=argus_app.TURN_KIND_USER,
                    source_channel="telegram",
                    source_chat_key="telegram:123",
                )

            send_photo.assert_awaited_once()
            self.assertEqual(send_photo.await_args.kwargs["file_path"], media_path.resolve())
            send_document.assert_not_awaited()
            pull_file.assert_not_awaited()

    async def test_telegram_media_delivery_rejects_workspace_escape(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        target = {"chat_id": 123}

        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp)
            workspace_root = base / "workspace"
            workspace_root.mkdir()
            (base / "secret.txt").write_text("secret", encoding="utf-8")

            with (
                mock.patch.object(
                    manager,
                    "_resolve_telegram_target_for_source",
                    return_value=("tg-token", target, "telegram:123"),
                ),
                mock.patch.object(manager, "_resolve_telegram_target_for_turn", return_value=None),
                mock.patch.object(
                    argus_app,
                    "_resolve_workspace_host_path_for_session",
                    return_value=str(workspace_root),
                ),
                mock.patch.object(argus_app, "_telegram_send_photo_file", new=mock.AsyncMock()) as send_photo,
                mock.patch.object(argus_app, "_telegram_send_document_file", new=mock.AsyncMock()) as send_document,
                mock.patch.object(
                    argus_app,
                    "_pull_session_workspace_file_to_local",
                    new=mock.AsyncMock(),
                ) as pull_file,
                mock.patch.object(argus_app, "_event_log"),
            ):
                await manager._deliver_turn_text(
                    "abc123",
                    "thread_1",
                    "MEDIA: ./../secret.txt",
                    turn_id="turn_1",
                    turn_kind=argus_app.TURN_KIND_USER,
                    source_channel="telegram",
                    source_chat_key="telegram:123",
                )

            send_photo.assert_not_awaited()
            send_document.assert_not_awaited()
            pull_file.assert_not_awaited()

    async def test_telegram_media_delivery_keeps_pull_fallback_for_missing_local_file(self) -> None:
        manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path="/tmp",
            workspace_host_path="/tmp",
        )
        target = {"chat_id": 123}

        async def fake_pull_file(
            session_id: str,
            *,
            relative_path: str,
            dest_path: pathlib.Path,
            max_bytes: int,
        ) -> bool:
            self.assertEqual(session_id, "abc123")
            self.assertEqual(relative_path, "downloads/pic.jpg")
            self.assertEqual(max_bytes, argus_app.TELEGRAM_MAX_UPLOAD_BYTES)
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            dest_path.write_bytes(b"\xff\xd8\xff\xd9")
            return True

        with tempfile.TemporaryDirectory() as tmp:
            workspace_root = pathlib.Path(tmp) / "sess-abc123"

            with (
                mock.patch.object(
                    manager,
                    "_resolve_telegram_target_for_source",
                    return_value=("tg-token", target, "telegram:123"),
                ),
                mock.patch.object(manager, "_resolve_telegram_target_for_turn", return_value=None),
                mock.patch.object(
                    argus_app,
                    "_resolve_workspace_host_path_for_session",
                    return_value=str(workspace_root),
                ),
                mock.patch.object(argus_app, "_telegram_send_photo_file", new=mock.AsyncMock()) as send_photo,
                mock.patch.object(argus_app, "_telegram_send_document_file", new=mock.AsyncMock()) as send_document,
                mock.patch.object(
                    argus_app,
                    "_pull_session_workspace_file_to_local",
                    side_effect=fake_pull_file,
                ) as pull_file,
                mock.patch.object(argus_app, "_event_log"),
            ):
                await manager._deliver_turn_text(
                    "abc123",
                    "thread_1",
                    "MEDIA: ./downloads/pic.jpg",
                    turn_id="turn_1",
                    turn_kind=argus_app.TURN_KIND_USER,
                    source_channel="telegram",
                    source_chat_key="telegram:123",
                )

            pull_file.assert_awaited_once()
            send_photo.assert_awaited_once()
            self.assertEqual(
                send_photo.await_args.kwargs["file_path"],
                (workspace_root / "downloads" / "pic.jpg").resolve(),
            )
            send_document.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
