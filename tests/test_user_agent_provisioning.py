import asyncio
import importlib.util
import json
import os
import pathlib
import sys
import tempfile
import threading
import types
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

    async def update(self, fn, *, skip_unchanged=False):
        fn(self.state)
        return self.state


def make_request(query_string: str = ""):
    return argus_app.Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/me/agents/test/connection",
            "headers": [],
            "query_string": query_string.encode("utf-8"),
            "scheme": "http",
            "server": ("testserver", 80),
            "client": ("127.0.0.1", 12345),
            "root_path": "",
        }
    )


class UserAgentProvisioningTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.manager = argus_app.AutomationManager(
            state_store=InMemoryStateStore(),
            home_host_path=self.tmpdir.name,
            workspace_host_path=self.tmpdir.name,
        )

    async def asyncTearDown(self) -> None:
        await self.manager.stop()
        self.tmpdir.cleanup()

    async def test_user_agent_limit_override_blocks_create_until_reset(self) -> None:
        async def fake_ensure_live_session(session_id: str, *, allow_create: bool):
            self.assertTrue(allow_create)
            self.assertTrue(session_id)
            return types.SimpleNamespace(provider="fake"), True

        with (
            mock.patch.dict(os.environ, {"ARGUS_USER_MAX_AGENTS": "2", "ARGUS_USER_MAX_MANAGED_SESSIONS": "10"}),
            mock.patch.object(argus_app, "_require_user_agent_support", return_value=None),
            mock.patch.object(argus_app, "_ensure_live_session", side_effect=fake_ensure_live_session),
        ):
            await self.manager.set_user_max_agents(user_id=1, max_agents=1)
            limits = self.manager.developer_limits_for_user(user_id=1)
            self.assertEqual(limits["maxAgents"], 1)
            self.assertEqual(limits["defaultMaxAgents"], 2)
            self.assertEqual(limits["maxAgentsOverride"], 1)

            alpha, _ = await self.manager.create_user_agent(user_id=1, short_name="alpha")
            await self.manager.wait_for_user_agent_provisioning(agent_id=alpha.agent_id, timeout_ms=2000)
            with self.assertRaisesRegex(ValueError, r"Agent quota exceeded \(1\)"):
                await self.manager.create_user_agent(user_id=1, short_name="beta")

            await self.manager.set_user_max_agents(user_id=1, max_agents=None)
            limits = self.manager.developer_limits_for_user(user_id=1)
            self.assertEqual(limits["maxAgents"], 2)
            self.assertEqual(limits["defaultMaxAgents"], 2)
            self.assertIsNone(limits["maxAgentsOverride"])

            beta, _ = await self.manager.create_user_agent(user_id=1, short_name="beta")
            await self.manager.wait_for_user_agent_provisioning(agent_id=beta.agent_id, timeout_ms=2000)
            with self.assertRaisesRegex(ValueError, r"Agent quota exceeded \(2\)"):
                await self.manager.create_user_agent(user_id=1, short_name="gamma")

    async def test_user_agent_limits_round_trip_in_persisted_state(self) -> None:
        state = argus_app.PersistedGatewayAutomationState(
            user_limits={
                "1": argus_app.PersistedUserLimits(max_agents=7, updated_at_ms=1234),
            }
        )
        restored = argus_app.PersistedGatewayAutomationState.from_json(state.to_json())
        self.assertIn("1", restored.user_limits)
        self.assertEqual(restored.user_limits["1"].max_agents, 7)
        self.assertEqual(restored.user_limits["1"].updated_at_ms, 1234)

    async def test_create_user_agent_returns_pending_then_ready_and_is_idempotent(self) -> None:
        gate = asyncio.Event()

        async def fake_ensure_live_session(session_id: str, *, allow_create: bool):
            self.assertTrue(allow_create)
            self.assertTrue(session_id)
            await gate.wait()
            return types.SimpleNamespace(provider="fake"), True

        with (
            mock.patch.object(argus_app, "_require_user_agent_support", return_value=None),
            mock.patch.object(argus_app, "_ensure_live_session", side_effect=fake_ensure_live_session),
        ):
            created_agent, created = await self.manager.create_user_agent(user_id=1, short_name="alpha")
            self.assertTrue(created)
            self.assertEqual(created_agent.provisioning_state, argus_app.AGENT_PROVISIONING_STATE_PENDING)

            duplicate_agent, duplicate_created = await self.manager.create_user_agent(user_id=1, short_name="alpha")
            self.assertFalse(duplicate_created)
            self.assertEqual(duplicate_agent.agent_id, created_agent.agent_id)
            self.assertEqual(
                len(self.manager.list_agents_for_user(user_id=1)),
                1,
            )

            persisted_pending = self.manager._get_agent(created_agent.agent_id)
            self.assertIsNotNone(persisted_pending)
            self.assertEqual(
                persisted_pending.provisioning_state,
                argus_app.AGENT_PROVISIONING_STATE_PENDING,
            )

            gate.set()
            ready_agent = await self.manager.wait_for_user_agent_provisioning(
                agent_id=created_agent.agent_id,
                timeout_ms=2000,
            )

        self.assertIsNotNone(ready_agent)
        self.assertEqual(ready_agent.provisioning_state, argus_app.AGENT_PROVISIONING_STATE_READY)
        self.assertIsNone(ready_agent.provisioning_error)
        self.assertIsNotNone(ready_agent.last_ready_at_ms)

    async def test_failed_provisioning_can_be_retried(self) -> None:
        attempts = 0

        async def fake_ensure_live_session(session_id: str, *, allow_create: bool):
            nonlocal attempts
            self.assertTrue(allow_create)
            self.assertTrue(session_id)
            attempts += 1
            if attempts == 1:
                raise RuntimeError("filesystem temporary failure")
            return types.SimpleNamespace(provider="fake"), True

        with (
            mock.patch.object(argus_app, "_require_user_agent_support", return_value=None),
            mock.patch.object(argus_app, "_ensure_live_session", side_effect=fake_ensure_live_session),
            mock.patch.object(argus_app, "_provisioner_manages_runtime_sessions", return_value=False),
            mock.patch.object(self.manager, "_force_close_live_session", new=mock.AsyncMock()),
        ):
            agent, created = await self.manager.create_user_agent(user_id=1, short_name="retry-me")
            self.assertTrue(created)

            failed_agent = await self.manager.wait_for_user_agent_provisioning(
                agent_id=agent.agent_id,
                timeout_ms=2000,
            )
            self.assertIsNotNone(failed_agent)
            self.assertEqual(failed_agent.provisioning_state, argus_app.AGENT_PROVISIONING_STATE_FAILED)
            self.assertIn("filesystem temporary failure", failed_agent.provisioning_error or "")

            retried = await self.manager.retry_user_agent_provisioning(user_id=1, agent_id=agent.agent_id)
            self.assertEqual(retried.provisioning_state, argus_app.AGENT_PROVISIONING_STATE_PENDING)

            ready_agent = await self.manager.wait_for_user_agent_provisioning(
                agent_id=agent.agent_id,
                timeout_ms=2000,
            )

        self.assertIsNotNone(ready_agent)
        self.assertEqual(ready_agent.provisioning_state, argus_app.AGENT_PROVISIONING_STATE_READY)
        self.assertEqual(attempts, 2)

    async def test_missing_runtime_manifest_marks_session_unrecoverable_until_retry(self) -> None:
        attempts = 0

        async def fake_ensure_live_session(session_id: str, *, allow_create: bool):
            nonlocal attempts
            self.assertTrue(allow_create)
            attempts += 1
            if attempts == 1:
                raise argus_app.FugueRuntimeImageMissingError(
                    "configured runtime image digest is missing: registry.invalid/runtime@sha256:missing",
                    image_ref="registry.invalid/runtime@sha256:missing",
                    runtime_app_id="app_failed",
                    operation_id="op_failed",
                    last_message="MANIFEST_UNKNOWN: manifest unknown",
                )
            return types.SimpleNamespace(provider="fake"), True

        with (
            mock.patch.object(argus_app, "_require_user_agent_support", return_value=None),
            mock.patch.object(argus_app, "_ensure_live_session", side_effect=fake_ensure_live_session),
            mock.patch.object(argus_app, "_provisioner_manages_runtime_sessions", return_value=True),
            mock.patch.object(argus_app, "_remove_managed_runtime", new=mock.AsyncMock(return_value=True)),
            mock.patch.object(self.manager, "_force_close_live_session", new=mock.AsyncMock()),
        ):
            agent, created = await self.manager.create_user_agent(user_id=1, short_name="missing-image")
            self.assertTrue(created)

            failed_agent = await self.manager.wait_for_user_agent_provisioning(
                agent_id=agent.agent_id,
                timeout_ms=2000,
            )
            self.assertIsNotNone(failed_agent)
            self.assertEqual(failed_agent.provisioning_state, argus_app.AGENT_PROVISIONING_STATE_FAILED)
            self.assertTrue(self.manager.is_session_runtime_unrecoverable(agent.session_id))
            runtime_status = self.manager.runtime_status_for_session(agent.session_id)
            self.assertEqual(runtime_status["runtimeErrorClass"], "runtime_image_digest_missing")
            self.assertEqual(runtime_status["runtimeAppId"], "app_failed")
            self.assertEqual(runtime_status["imageRef"], "registry.invalid/runtime@sha256:missing")
            self.assertEqual(runtime_status["operationId"], "op_failed")

            retried = await self.manager.retry_user_agent_provisioning(user_id=1, agent_id=agent.agent_id)
            self.assertEqual(retried.provisioning_state, argus_app.AGENT_PROVISIONING_STATE_PENDING)
            self.assertFalse(self.manager.is_session_runtime_unrecoverable(agent.session_id))

            ready_agent = await self.manager.wait_for_user_agent_provisioning(
                agent_id=agent.agent_id,
                timeout_ms=2000,
            )

        self.assertIsNotNone(ready_agent)
        self.assertEqual(ready_agent.provisioning_state, argus_app.AGENT_PROVISIONING_STATE_READY)
        self.assertEqual(attempts, 2)

    async def test_connection_payload_returns_409_while_agent_is_pending(self) -> None:
        gate = asyncio.Event()

        async def fake_ensure_live_session(session_id: str, *, allow_create: bool):
            self.assertTrue(allow_create)
            self.assertTrue(session_id)
            await gate.wait()
            return types.SimpleNamespace(provider="fake"), True

        with (
            mock.patch.object(argus_app, "_require_user_agent_support", return_value=None),
            mock.patch.object(argus_app, "_ensure_live_session", side_effect=fake_ensure_live_session),
        ):
            agent, _ = await self.manager.create_user_agent(user_id=1, short_name="pending")
            response = await argus_app._self_agent_connection_payload(
                self.manager,
                request=make_request(),
                user_id=1,
                agent_id=agent.agent_id,
            )
            gate.set()
            await self.manager.wait_for_user_agent_provisioning(agent_id=agent.agent_id, timeout_ms=2000)

        self.assertIsInstance(response, argus_app.JSONResponse)
        self.assertEqual(response.status_code, 409)
        self.assertIn("provision", response.body.decode("utf-8").lower())

    async def test_connection_payload_waits_for_ready_agent(self) -> None:
        gate = asyncio.Event()

        async def fake_ensure_live_session(session_id: str, *, allow_create: bool):
            self.assertTrue(allow_create)
            self.assertTrue(session_id)
            await gate.wait()
            return types.SimpleNamespace(provider="fake"), True

        async def release_gate() -> None:
            await asyncio.sleep(0.05)
            gate.set()

        with (
            mock.patch.object(argus_app, "_require_user_agent_support", return_value=None),
            mock.patch.object(argus_app, "_ensure_live_session", side_effect=fake_ensure_live_session),
        ):
            agent, _ = await self.manager.create_user_agent(user_id=1, short_name="waitable")
            releaser = asyncio.create_task(release_gate())
            try:
                payload = await argus_app._self_agent_connection_payload(
                    self.manager,
                    request=make_request("wait=true&timeoutMs=1000"),
                    user_id=1,
                    agent_id=agent.agent_id,
                )
            finally:
                await releaser

        self.assertIsInstance(payload, dict)
        self.assertTrue(payload.get("ok"))
        self.assertEqual(payload.get("agentId"), agent.agent_id)
        self.assertEqual(payload.get("provider"), "fake")

    async def test_connection_payload_auto_retries_missing_runtime_image(self) -> None:
        agent_id = "u1-runtime-missing"
        session_id = "deadbeefcafe"
        now_ms = 1778906342029
        failed_agent = argus_app.PersistedAgentRuntime(
            agent_id=agent_id,
            session_id=session_id,
            workspace_host_path=self.tmpdir.name,
            created_at_ms=now_ms,
            owner_user_id=1,
            short_name="runtime-missing",
            allowed_user_ids=[],
            model=argus_app.ARGUS_AGENT_MODEL_DEFAULT,
            provisioning_state=argus_app.AGENT_PROVISIONING_STATE_FAILED,
            provisioning_error="configured runtime image digest is missing: registry.invalid/runtime@sha256:missing",
            provisioning_updated_at_ms=now_ms,
            retry_count=1,
        )
        retrying_agent = argus_app.replace(
            failed_agent,
            provisioning_state=argus_app.AGENT_PROVISIONING_STATE_PENDING,
            provisioning_error=None,
            provisioning_updated_at_ms=now_ms + 1,
            retry_count=1,
        )

        async def seed_state() -> None:
            await self.manager._store.update(
                lambda st: (
                    st.agents.__setitem__(agent_id, failed_agent),
                    st.sessions.__setitem__(
                        session_id,
                        argus_app.PersistedSessionAutomation(
                            owner_user_id=1,
                            runtime_unrecoverable=True,
                            runtime_error_class="runtime_image_digest_missing",
                            runtime_error_message=failed_agent.provisioning_error,
                            runtime_app_id="app_template",
                            runtime_image_ref="registry.invalid/runtime@sha256:missing",
                        ),
                    ),
                )
            )

        await seed_state()

        with mock.patch.object(
            self.manager,
            "retry_user_agent_provisioning",
            new=mock.AsyncMock(return_value=retrying_agent),
        ) as retry_mock:
            response = await argus_app._self_agent_connection_payload(
                self.manager,
                request=make_request(),
                user_id=1,
                agent_id=agent_id,
            )

        self.assertIsInstance(response, argus_app.JSONResponse)
        self.assertEqual(response.status_code, 409)
        self.assertIn("provision", response.body.decode("utf-8").lower())
        retry_mock.assert_awaited_once_with(user_id=1, agent_id=agent_id)

    async def test_connection_payload_auto_retries_missing_runtime_image_from_agent_error(self) -> None:
        agent_id = "u1-runtime-missing-agent-error"
        session_id = "feedfacecafe"
        now_ms = 1778906342029
        failed_agent = argus_app.PersistedAgentRuntime(
            agent_id=agent_id,
            session_id=session_id,
            workspace_host_path=self.tmpdir.name,
            created_at_ms=now_ms,
            owner_user_id=1,
            short_name="runtime-missing-agent-error",
            allowed_user_ids=[],
            model=argus_app.ARGUS_AGENT_MODEL_DEFAULT,
            provisioning_state=argus_app.AGENT_PROVISIONING_STATE_FAILED,
            provisioning_error="configured runtime image digest is missing: registry.invalid/runtime@sha256:missing",
            provisioning_updated_at_ms=now_ms,
            retry_count=1,
        )
        retrying_agent = argus_app.replace(
            failed_agent,
            provisioning_state=argus_app.AGENT_PROVISIONING_STATE_PENDING,
            provisioning_error=None,
            provisioning_updated_at_ms=now_ms + 1,
            retry_count=1,
        )

        await self.manager._store.update(
            lambda st: (
                st.agents.__setitem__(agent_id, failed_agent),
                st.sessions.__setitem__(session_id, argus_app.PersistedSessionAutomation(owner_user_id=1)),
            )
        )

        with mock.patch.object(
            self.manager,
            "retry_user_agent_provisioning",
            new=mock.AsyncMock(return_value=retrying_agent),
        ) as retry_mock:
            response = await argus_app._self_agent_connection_payload(
                self.manager,
                request=make_request(),
                user_id=1,
                agent_id=agent_id,
            )

        self.assertIsInstance(response, argus_app.JSONResponse)
        self.assertEqual(response.status_code, 409)
        self.assertIn("provision", response.body.decode("utf-8").lower())
        retry_mock.assert_awaited_once_with(user_id=1, agent_id=agent_id)

    async def test_admin_user_summary_filters_ready_agents_without_live_managed_sessions(self) -> None:
        now_ms = 1778906342029
        stale_session_id = "aaaaaaaaaaaa"
        live_session_id = "bbbbbbbbbbbb"
        pending_session_id = "cccccccccccc"

        def ready_agent(agent_id: str, session_id: str, short_name: str) -> argus_app.PersistedAgentRuntime:
            return argus_app.PersistedAgentRuntime(
                agent_id=agent_id,
                session_id=session_id,
                workspace_host_path=str(pathlib.Path(self.tmpdir.name) / short_name),
                created_at_ms=now_ms,
                owner_user_id=1,
                short_name=short_name,
                allowed_user_ids=[],
                model=argus_app.ARGUS_AGENT_MODEL_DEFAULT,
                provisioning_state=argus_app.AGENT_PROVISIONING_STATE_READY,
                provisioning_updated_at_ms=now_ms,
                last_ready_at_ms=now_ms,
            )

        await self.manager._store.update(
            lambda st: (
                st.agents.__setitem__("u1-main", ready_agent("u1-main", stale_session_id, "main")),
                st.agents.__setitem__("u1-live", ready_agent("u1-live", live_session_id, "live")),
                st.agents.__setitem__(
                    "u1-pending",
                    argus_app.PersistedAgentRuntime(
                        agent_id="u1-pending",
                        session_id=pending_session_id,
                        workspace_host_path=str(pathlib.Path(self.tmpdir.name) / "pending"),
                        created_at_ms=now_ms,
                        owner_user_id=1,
                        short_name="pending",
                        allowed_user_ids=[],
                        model=argus_app.ARGUS_AGENT_MODEL_DEFAULT,
                        provisioning_state=argus_app.AGENT_PROVISIONING_STATE_PENDING,
                        provisioning_updated_at_ms=now_ms,
                    ),
                ),
                st.chat_bindings.__setitem__("1", "u1-main"),
            )
        )

        raw_agents = self.manager.list_agents_for_user(user_id=1)
        filtered_agents = argus_app._admin_filter_agents_by_live_session_ids(raw_agents, {live_session_id})
        summary = argus_app._admin_user_summary_payload(
            self.manager,
            usage_store=object(),
            user_id=1,
            agents=filtered_agents,
            usage_24h={},
            usage_total={},
        )

        self.assertEqual([item["agentId"] for item in filtered_agents], ["u1-live", "u1-pending"])
        self.assertEqual(summary["agentCount"], 2)
        self.assertEqual(summary["sessionCount"], 2)
        self.assertIsNone(summary["defaultAgentId"])
        self.assertEqual(summary["currentAgentId"], "u1-live")
        self.assertEqual(summary["currentSessionId"], live_session_id)

    async def test_admin_user_summary_counts_live_generic_owned_sessions(self) -> None:
        now_ms = 1778906342029
        agent_session_id = "bbbbbbbbbbbb"
        generic_session_id = "dddddddddddd"

        await self.manager._store.update(
            lambda st: (
                st.agents.__setitem__(
                    "u1-main",
                    argus_app.PersistedAgentRuntime(
                        agent_id="u1-main",
                        session_id=agent_session_id,
                        workspace_host_path=str(pathlib.Path(self.tmpdir.name) / "main"),
                        created_at_ms=now_ms,
                        owner_user_id=1,
                        short_name="main",
                        allowed_user_ids=[],
                        model=argus_app.ARGUS_AGENT_MODEL_DEFAULT,
                        provisioning_state=argus_app.AGENT_PROVISIONING_STATE_READY,
                        provisioning_updated_at_ms=now_ms,
                        last_ready_at_ms=now_ms,
                    ),
                ),
                st.sessions.__setitem__(
                    generic_session_id,
                    argus_app.PersistedSessionAutomation(owner_user_id=1),
                ),
                st.chat_bindings.__setitem__("1", "u1-main"),
            )
        )

        raw_agents = self.manager.list_agents_for_user(user_id=1)
        filtered_agents = argus_app._admin_filter_agents_by_live_session_ids(
            raw_agents,
            {agent_session_id, generic_session_id},
        )
        summary = argus_app._admin_user_summary_payload(
            self.manager,
            usage_store=object(),
            user_id=1,
            agents=filtered_agents,
            live_session_ids={agent_session_id, generic_session_id},
            usage_24h={},
            usage_total={},
        )

        self.assertEqual(summary["agentCount"], 1)
        self.assertEqual(summary["defaultAgentId"], "u1-main")
        self.assertEqual(summary["sessionCount"], 2)

    async def test_connection_payload_caps_wait_timeout(self) -> None:
        gate = asyncio.Event()

        async def fake_ensure_live_session(session_id: str, *, allow_create: bool):
            self.assertTrue(allow_create)
            self.assertTrue(session_id)
            await gate.wait()
            return types.SimpleNamespace(provider="fake"), True

        with (
            mock.patch.object(argus_app, "_require_user_agent_support", return_value=None),
            mock.patch.object(argus_app, "_ensure_live_session", side_effect=fake_ensure_live_session),
            mock.patch.object(argus_app, "PUBLIC_AGENT_CONNECTION_WAIT_MAX_MS", 25),
            mock.patch.object(
                self.manager,
                "wait_for_user_agent_provisioning",
                new=mock.AsyncMock(side_effect=self.manager.wait_for_user_agent_provisioning),
            ) as wait_for_provisioning,
        ):
            agent, _ = await self.manager.create_user_agent(user_id=1, short_name="capped")
            response = await argus_app._self_agent_connection_payload(
                self.manager,
                request=make_request("wait=true&timeoutMs=120000"),
                user_id=1,
                agent_id=agent.agent_id,
            )
            gate.set()
            await self.manager.wait_for_user_agent_provisioning(agent_id=agent.agent_id, timeout_ms=2000)

        self.assertIsInstance(response, argus_app.JSONResponse)
        self.assertEqual(response.status_code, 409)
        wait_for_provisioning.assert_any_await(agent_id=agent.agent_id, timeout_ms=25)

    async def test_delete_user_agent_returns_before_cleanup_finishes(self) -> None:
        provision_gate = asyncio.Event()
        cleanup_gate = asyncio.Event()

        async def fake_ensure_live_session(session_id: str, *, allow_create: bool):
            self.assertTrue(allow_create)
            self.assertTrue(session_id)
            await provision_gate.wait()
            return types.SimpleNamespace(provider="fake"), True

        async def fake_remove_managed_runtime(session_id: str):
            await cleanup_gate.wait()
            return True

        with (
            mock.patch.object(argus_app, "_require_user_agent_support", return_value=None),
            mock.patch.object(argus_app, "_ensure_live_session", side_effect=fake_ensure_live_session),
            mock.patch.object(argus_app, "_runtime_provisioner_for_mode", return_value=types.SimpleNamespace(
                manages_runtime_sessions=True, remove_runtime=fake_remove_managed_runtime,
            )),
            mock.patch.object(self.manager, "_force_close_live_session", new=mock.AsyncMock()),
        ):
            agent, _ = await self.manager.create_user_agent(user_id=1, short_name="delete-pending")
            result = await asyncio.wait_for(
                self.manager.delete_user_agent(
                    user_id=1,
                    chat_key="user:1:private",
                    agent_id=agent.agent_id,
                ),
                timeout=0.5,
            )
            self.assertTrue(result.get("cleanupScheduled"))
            self.assertIsNone(self.manager._get_agent(agent.agent_id))
            self.assertTrue(self.manager._agent_cleanup_tasks)
            provision_gate.set()
            cleanup_gate.set()
            await asyncio.wait_for(asyncio.gather(*self.manager._agent_cleanup_tasks.values()), timeout=1.0)

    async def test_agent_runtime_cleanup_resumes_from_sqlite_after_failure(self) -> None:
        sid = "3416ab8781ab"
        aid = "u1-example"
        state_path = pathlib.Path(self.tmpdir.name) / "state.db"
        first_store = argus_app._SQLiteAutomationStateStore(state_path)
        await first_store.load()
        self.manager._store = first_store

        def add_agent(st):
            st.agents[aid] = argus_app.PersistedAgentRuntime(
                agent_id=aid, session_id=sid, workspace_host_path="", created_at_ms=1, owner_user_id=1,
            )
            st.sessions[sid] = argus_app.PersistedSessionAutomation(placement=argus_app.SessionPlacement(kind="fugue"))

        await first_store.update(add_agent)
        remove_runtime = mock.AsyncMock(side_effect=[RuntimeError("temporary failure"), True])
        provisioner = types.SimpleNamespace(manages_runtime_sessions=True, remove_runtime=remove_runtime)
        with (
            mock.patch.object(argus_app, "_require_user_agent_support"),
            mock.patch.object(argus_app, "_provision_mode", return_value="docker"),
            mock.patch.object(argus_app, "_runtime_provisioner_for_mode", return_value=provisioner) as provider,
            mock.patch.object(self.manager, "_force_close_live_session", new=mock.AsyncMock()),
        ):
            await self.manager.delete_user_agent(user_id=1, chat_key="user:1:private", agent_id=aid)
            with self.assertRaisesRegex(RuntimeError, "temporary failure"):
                await self.manager._agent_cleanup_tasks[sid]
            restored_store = argus_app._SQLiteAutomationStateStore(state_path)
            await restored_store.load()
            self.manager._store = restored_store
            self.assertNotIn(aid, restored_store.state.agents)
            self.assertNotIn(sid, restored_store.state.sessions)
            self.assertEqual(restored_store.state.pending_agent_runtime_cleanup, {sid: "fugue"})
            retry_loop = asyncio.create_task(self.manager._retry_agent_runtime_cleanup())
            try:
                await asyncio.sleep(0)
                await self.manager._agent_cleanup_tasks[sid]
            finally:
                retry_loop.cancel()
                await asyncio.gather(retry_loop, return_exceptions=True)
            await restored_store.load()
            self.assertEqual(restored_store.state.pending_agent_runtime_cleanup, {})
            provider.assert_has_calls([mock.call("fugue"), mock.call("fugue")])
            self.assertEqual(remove_runtime.await_count, 2)

    async def test_deleting_an_agent_keeps_a_shared_session_and_workspace(self) -> None:
        sid = "3416ab8781ab"
        workspace = pathlib.Path(self.tmpdir.name) / "shared"
        workspace.mkdir()
        state = self.manager._store.state
        for uid in (1, 2):
            aid = f"u{uid}-example"
            state.agents[aid] = argus_app.PersistedAgentRuntime(
                agent_id=aid, session_id=sid, workspace_host_path=str(workspace), created_at_ms=1, owner_user_id=uid,
            )
        state.sessions[sid] = argus_app.PersistedSessionAutomation()

        with mock.patch.object(argus_app, "_require_user_agent_support"):
            result = await self.manager.delete_user_agent(user_id=1, chat_key="user:1:private", agent_id="u1-example")
        self.assertFalse(result["cleanupScheduled"])
        self.assertIn(sid, state.sessions)
        self.assertIn("u2-example", state.agents)
        self.assertEqual(state.pending_agent_runtime_cleanup, {})
        self.assertTrue(workspace.is_dir())

    async def test_session_delete_accepts_once_and_waits_for_fugue_before_removing_references(self) -> None:
        sid = "3416ab8781ab"
        aid = "u1-main"
        st = self.manager._store.state
        st.sessions[sid] = argus_app.PersistedSessionAutomation(owner_user_id=1, placement=argus_app.SessionPlacement(kind="fugue"))
        st.agents[aid] = argus_app.PersistedAgentRuntime(
            agent_id=aid, session_id=sid, owner_user_id=1, workspace_host_path="", created_at_ms=1,
        )
        st.chat_bindings["1"] = aid
        release = threading.Event()
        started = threading.Event()

        async def archive(session_id, app_id, *, on_progress):
            on_progress(128)
            return True

        def slow_delete(session_id, force, *, wait_for_removal, expected_app_ids, archived_app_id):
            self.assertEqual(archived_app_id, "app_original")
            self.assertEqual(session_id, sid)
            self.assertTrue(force and wait_for_removal)
            self.assertEqual(expected_app_ids, ("app_original",))
            started.set()
            return release.wait(3)

        with (
            mock.patch.object(argus_app.app.state, "automation", self.manager, create=True),
            mock.patch.object(argus_app, "_http_require_token") as admin_auth,
            mock.patch.object(argus_app, "_http_require_auth"),
            mock.patch.object(argus_app, "_principal_can_access_session", return_value=True) as permitted,
            mock.patch.object(argus_app, "_active_runtime_provider_modes", return_value={"fugue"}),
            mock.patch.object(argus_app, "_fugue_cfg"),
            mock.patch.object(argus_app, "_fugue_find_session_apps_sync", return_value=[{"id": "app_original"}]) as discovery,
            mock.patch.object(argus_app, "_fugue_list_argus_sessions_sync", return_value=[]),
            mock.patch.object(argus_app, "_try_archive_running_fugue_workspace", side_effect=archive),
            mock.patch.object(argus_app, "_fugue_delete_session_sync", side_effect=slow_delete) as remove,
        ):
            try:
                result = await asyncio.wait_for(argus_app.admin_delete_session(sid, make_request()), timeout=0.5)
                self.assertEqual(result.status_code, 202)
                self.assertEqual(json.loads(result.body), {"ok": True, "status": "deleting", "sessionId": sid})
                self.assertTrue(await asyncio.to_thread(started.wait, 1))
                repeated = await asyncio.wait_for(argus_app.delete_session(sid, make_request()), timeout=0.5)
                self.assertEqual(repeated.status_code, 202)
                admin_auth.assert_called_once()
                permitted.assert_called_once()
                discovery.assert_called_once()
                remove.assert_called_once()
                self.assertTrue(self.manager._has_drain_work())
                self.assertEqual(st.chat_bindings["1"], aid)
                rows = await argus_app._list_managed_sessions_for_user(1)
                self.assertEqual([(row["agentId"], row["status"]) for row in rows], [(aid, "deleting")])
                self.assertEqual(rows[0]["archivedFileCount"], 128)
                self.assertEqual(await argus_app._list_managed_sessions_for_user(2), [])
                with self.assertRaisesRegex(KeyError, "being deleted"):
                    await asyncio.wait_for(argus_app._with_session_provision_lock(sid, mock.AsyncMock()), timeout=0.5)
            finally:
                release.set()
            await self.manager._agent_cleanup_tasks[sid]
            self.assertNotIn(sid, st.sessions)
            self.assertNotIn(aid, st.agents)
            self.assertNotIn("1", st.chat_bindings)
            self.assertNotIn(sid, self.manager._archive_file_counts)
            self.assertEqual(await argus_app._list_managed_sessions(), [])
            summary = argus_app._admin_user_summary_payload(
                self.manager, usage_store=object(), user_id=1, usage_24h={}, usage_total={},
            )
            self.assertFalse(summary["initialized"])
            self.assertEqual((summary["agentCount"], summary["sessionCount"]), (0, 0))
            for key in ("defaultAgentId", "currentAgentId", "currentSessionId", "currentModel"):
                self.assertIsNone(summary[key], key)

    async def test_session_delete_resumes_after_restart_and_preserves_ownership_on_failure(self) -> None:
        sid = "3416ab8781ab"
        state_path = pathlib.Path(self.tmpdir.name) / "state.db"
        first = argus_app._SQLiteAutomationStateStore(state_path)
        await first.load()
        self.manager._store = first
        first.state.sessions[sid] = argus_app.PersistedSessionAutomation(owner_user_id=1, placement=argus_app.SessionPlacement(kind="fugue"))
        with (
            mock.patch.object(argus_app.app.state, "automation", self.manager, create=True),
            mock.patch.object(argus_app, "_active_runtime_provider_modes", return_value={"fugue"}),
            mock.patch.object(argus_app, "_fugue_cfg"),
            mock.patch.object(argus_app, "_fugue_find_session_apps_sync", return_value=[{"id": "app_original"}]),
            mock.patch.object(argus_app, "_fugue_list_argus_sessions_sync", return_value=[{"sessionId": sid, "status": "deployed"}]),
            mock.patch.object(argus_app, "_try_archive_running_fugue_workspace", return_value=False),
            mock.patch.object(argus_app, "_fugue_delete_session_sync", side_effect=[RuntimeError("storage busy"), True]) as remove,
        ):
            with mock.patch.object(self.manager, "_schedule_user_agent_cleanup"):
                await self.manager.queue_fugue_session_deletion(sid)
            restored = argus_app._SQLiteAutomationStateStore(state_path)
            await restored.load()
            self.manager._store = restored
            self.assertEqual(restored.state.sessions[sid].deletion_app_ids, ("app_original",))
            retry_loop = asyncio.create_task(self.manager._retry_agent_runtime_cleanup())
            try:
                await asyncio.sleep(0)
                with self.assertLogs(argus_app.log, level="ERROR"):
                    await self.manager._agent_cleanup_tasks[sid]
            finally:
                retry_loop.cancel()
                await asyncio.gather(retry_loop, return_exceptions=True)
            await restored.load()
            self.assertFalse(self.manager.session_deletion_pending(sid))
            self.assertEqual(restored.state.sessions[sid].owner_user_id, 1)
            self.assertEqual((await argus_app._list_managed_sessions())[0]["status"], "delete_failed")
            self.manager._schedule_user_agent_cleanup(sid)
            self.assertNotIn(sid, self.manager._agent_cleanup_tasks)
            await self.manager.queue_fugue_session_deletion(sid)
            await self.manager._agent_cleanup_tasks[sid]
            self.assertEqual(remove.call_count, 2)
            await restored.load()
            self.assertNotIn(sid, restored.state.sessions)

    async def test_delete_with_stale_container_id_does_not_schedule_replacement(self) -> None:
        sid = "3416ab8781ab"
        with (
            mock.patch.object(argus_app.app.state, "automation", self.manager, create=True),
            mock.patch.object(argus_app, "_http_require_token"),
            mock.patch.object(argus_app, "_provision_mode", return_value="fugue"),
            mock.patch.object(argus_app, "_fugue_cfg"),
            mock.patch.object(argus_app, "_fugue_find_session_apps_sync", return_value=[{"id": "app_new"}]),
        ):
            with self.assertRaises(argus_app.HTTPException) as raised:
                await argus_app.admin_delete_session(sid, make_request("expectedContainerId=app_old"))
            self.assertEqual(raised.exception.status_code, 409)
            self.assertFalse(self.manager._agent_cleanup_tasks)
            self.assertNotIn(sid, self.manager._store.state.sessions)

    async def test_session_delete_owner_and_missing_checks_precede_cleanup(self) -> None:
        sid = "3416ab8781ab"
        with (
            mock.patch.object(argus_app.app.state, "automation", self.manager, create=True),
            mock.patch.object(argus_app, "_http_require_auth"),
            mock.patch.object(argus_app, "_principal_can_access_session", side_effect=[False, True]),
            mock.patch.object(argus_app, "_provision_mode", return_value="fugue"),
            mock.patch.object(argus_app, "_fugue_cfg"),
            mock.patch.object(argus_app, "_fugue_find_session_apps_sync", return_value=[]) as discovery,
            mock.patch.object(argus_app, "_fugue_delete_session_sync") as remove,
        ):
            for _ in range(2):
                with self.assertRaises(argus_app.HTTPException) as raised:
                    await argus_app.delete_session(sid, make_request())
                self.assertEqual(raised.exception.status_code, 404)
            discovery.assert_called_once()
            remove.assert_not_called()
            self.assertFalse(self.manager._agent_cleanup_tasks)

    async def test_delete_session_references_removes_main_agent_and_private_binding(self) -> None:
        async def fake_ensure_live_session(session_id: str, *, allow_create: bool):
            self.assertTrue(allow_create)
            self.assertTrue(session_id)
            return types.SimpleNamespace(provider="fake"), True

        with (
            mock.patch.object(argus_app, "_require_user_agent_support", return_value=None),
            mock.patch.object(argus_app, "_ensure_live_session", side_effect=fake_ensure_live_session),
            mock.patch.object(self.manager, "_force_close_live_session", new=mock.AsyncMock()),
        ):
            agent, _ = await self.manager.ensure_user_main_agent(user_id=1)
            await self.manager.bind_private_user_to_agent(user_id=1, chat_key="1", agent_id=agent.agent_id)
            await self.manager.wait_for_user_agent_provisioning(agent_id=agent.agent_id, timeout_ms=2000)

            result = await self.manager.delete_session_references(session_id=agent.session_id)

        self.assertEqual(result.get("deletedAgentIds"), [agent.agent_id])
        self.assertEqual(self.manager.list_agents_for_user(user_id=1), [])
        self.assertEqual(self.manager.resolve_agent_for_chat_key("1"), "")
        self.assertNotIn(agent.session_id, self.manager._store.state.sessions)


if __name__ == "__main__":
    unittest.main()
