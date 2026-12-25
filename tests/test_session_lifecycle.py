"""Gateway contract tests. No production network or credentials are needed."""

import asyncio
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from apps.api import app as gateway

SID = "b5c46712fefa"
APP_ID = "app_fixture"
OTHER = "aaaabbbbcccc"


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "ARGUS_FUGUE_HOME_PATH": str(self.path),
                    "ARGUS_AUTH_RATE_LIMIT_PER_MINUTE": "0",
                    "ARGUS_TOKEN": "gateway-fixture",
                    "OPENAI_API_KEY": "model-fixture",
                    "ARGUS_FUGUE_TOKEN": "fixture",
                    "ARGUS_FUGUE_PROJECT_ID": "fixture",
                    "ARGUS_FUGUE_BASE_URL": "http://fugue.invalid",
                    "ARGUS_FUGUE_GATEWAY_COMPOSE_SERVICE": "gateway",
                    "ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE": "runtime",
                },
                clear=True,
            )
        )
        self.network = self.enterContext(
            patch.object(
                gateway, "_fugue_request_json_sync", side_effect=AssertionError("Unexpected control-plane request")
            )
        )
        self.client = self.enterContext(TestClient(gateway.app))
        self.manager = gateway.app.state.manager
        self.enterContext(
            patch.object(
                gateway,
                "_fugue_list_argus_sessions_sync",
                return_value=[
                    {"sessionId": SID, "containerId": APP_ID, "status": "deployed"},
                    {"sessionId": OTHER, "containerId": "app_unknown", "status": "deployed"},
                ],
            )
        )

    def register(self, email="first@example.test"):
        response = self.client.post("/auth/register", json={"email": email, "password": "fixture-long-pass"})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("issuedDeveloperApiKey", response.json())
        return response.json()["user"]["userId"], {"Authorization": "Bearer " + response.json()["sessionToken"]}

    def register_and_bind(self):
        uid, headers = self.register()
        self.client.portal.call(self.manager.reserve_session, SID, uid)
        self.client.portal.call(self.manager.bind_runtime, SID, APP_ID)
        return uid, headers

    def test_public_readiness_has_no_internal_metadata(self):
        with patch.object(gateway, "_fugue_preflight_runtime_image_sync", return_value=object()):
            result = self.client.get("/readyz")
            self.assertEqual(result.json(), {"ok": True, "checks": {"fugueRuntimeImage": {"ok": True}}})
        with patch.object(gateway, "_fugue_preflight_runtime_image_sync", side_effect=RuntimeError("internal.example")):
            result = self.client.get("/readyz")
            self.assertEqual(result.status_code, 503)
            self.assertNotIn("internal.example", result.text)

    def test_limited_surface_and_no_background_agent(self):
        expected = {
            "/",
            "/healthz",
            "/readyz",
            "/sessions",
            "/sessions/{session_id}",
            "/ws",
            "/auth/me",
            "/auth/login",
            "/auth/logout",
            "/auth/register",
            "/auth/status",
            "/openai/v1/models",
            "/openai/v1/responses",
            "/openai/v1/responses/compact",
        }
        self.assertEqual({r.path for r in gateway.app.routes if getattr(r, "include_in_schema", True)}, expected)
        self.assertEqual(self.client.get("/sessions").status_code, 401)
        for path in ("/mcp", "/nodes", "/admin/overview", "/automation", "/host-agent/enroll-token", "/me/agents"):
            self.assertEqual(self.client.post(path).status_code, 404)
        self.network.assert_not_called()

    def test_owner_only_and_reconnect_is_not_provision(self):
        uid, owner = self.register_and_bind()
        _, stranger = self.register("second@example.test")
        self.assertEqual(self.client.get("/sessions", headers=owner).json()["sessions"][0]["sessionId"], SID)
        self.assertEqual(self.client.get("/sessions", headers=stranger).json()["sessions"], [])
        self.assertEqual(self.client.delete("/sessions/" + SID, headers=stranger).status_code, 404)
        for path, headers in [
            ("/ws?session=" + SID, stranger),
            ("/ws?session=" + OTHER, owner),
            ("/ws?provider=native", owner),
            ("/ws", {}),
        ]:
            with self.assertRaises(WebSocketDisconnect) as close:
                with self.client.websocket_connect(path, headers=headers) as sock:
                    sock.receive_json()
            self.assertEqual(close.exception.code, 1008)
        self.assertTrue(self.manager.model_access_allowed(SID))
        self.assertFalse(self.manager.model_access_allowed(OTHER))
        self.assertEqual(self.manager.resolve_openai_proxy_target_for_session(SID)["ownerUserId"], uid)
        self.assertEqual(self.client.post("/auth/logout", headers=owner).status_code, 200)
        self.assertEqual(self.client.get("/sessions", headers=owner).status_code, 401)
        self.network.assert_not_called()

    def test_http_delete_is_pinned_and_failure_can_be_retried(self):
        uid, headers = self.register_and_bind()
        url = "/sessions/" + SID + "?expectedContainerId=" + APP_ID

        async def join_jobs():
            await asyncio.gather(*list(self.manager._deletions.values()))

        with (
            patch.object(gateway, "_fugue_find_session_apps_sync", return_value=[{"id": "replacement"}]) as find,
            patch.object(
                gateway, "_try_archive_running_fugue_workspace", new_callable=AsyncMock, return_value=True
            ) as archive,
            patch.object(
                gateway, "_fugue_delete_session_sync", side_effect=[RuntimeError("provider unavailable"), True]
            ) as delete,
        ):
            self.assertEqual(self.client.delete(url, headers=headers).status_code, 409)
            find.return_value = [{"id": APP_ID}, {"id": "another"}]
            self.assertEqual(self.client.delete(url, headers=headers).status_code, 409)
            delete.assert_not_called()
            find.return_value = [{"id": APP_ID}]
            with self.assertLogs(gateway.log, level="ERROR"):
                self.assertEqual(self.client.delete(url, headers=headers).status_code, 202)
                self.client.portal.call(join_jobs)
            row = self.client.get("/sessions", headers=headers).json()["sessions"][0]
            self.assertEqual(row["status"], "delete_failed")
            self.assertEqual(self.manager.get_owner_user_id_for_session(SID), uid)
            self.assertEqual(self.client.delete(url, headers=headers).status_code, 202)
            self.client.portal.call(join_jobs)
            self.assertFalse(self.manager.model_access_allowed(SID))
            self.assertEqual(self.client.get("/sessions", headers=headers).json()["sessions"], [])
            self.assertEqual(archive.await_count, 2)
            self.assertEqual(delete.call_args.kwargs["expected_app_ids"], (APP_ID,))
            self.assertEqual(delete.call_args.kwargs["archived_app_id"], APP_ID)

    def test_only_explicit_deletion_runs_after_restart(self):
        self.register_and_bind()
        with (
            patch.object(self.manager, "_schedule_deletion"),
            patch.object(gateway, "_fugue_find_session_apps_sync", return_value=[{"id": APP_ID}]),
        ):
            self.client.portal.call(self.manager.queue_fugue_session_deletion, SID)
        with (
            patch.object(gateway, "_try_archive_running_fugue_workspace", return_value=True),
            patch.object(gateway, "_fugue_delete_session_sync", return_value=True) as delete,
        ):
            restarted = gateway.SessionManager(gateway.SessionStore(self.path / "gateway" / "state.db"))
            self.client.portal.call(restarted.start)
            self.client.portal.call(restarted.stop)
            self.assertEqual(delete.call_count, 1)
            self.assertEqual(delete.call_args.kwargs["expected_app_ids"], (APP_ID,))
            self.assertNotIn(SID, restarted._store.state.sessions)
        self.network.assert_not_called()

    def test_old_queues_remain_inert_and_unknown_fields_survive(self):
        uid, _ = self.register_and_bind()
        path = self.path / "gateway" / "state.db"
        with closing(sqlite3.connect(path)) as db, db:
            raw = json.loads(
                db.execute("select payload_json from automation_sessions where session_id=?", (SID,)).fetchone()[0]
            )
            raw.update(
                cronJobs=[{"expr": "* * * * *", "enabled": True}],
                systemEventQueues={"thread": [{"kind": "old"}]},
                heartbeatEnabled=True,
                mainThreadId="original",
            )
            raw["placement"]["workspacePath"] = "/data/old"
            db.execute("update automation_sessions set payload_json=? where session_id=?", (json.dumps(raw), SID))
            db.execute(
                "insert into automation_state_meta values(?,?,0)",
                ("pending_agent_runtime_cleanup_json", json.dumps({OTHER: 123})),
            )
        restarted = gateway.SessionManager(gateway.SessionStore(path))
        with (
            patch.object(gateway.requests, "post") as model,
            patch.object(gateway, "_ensure_live_fugue_session") as start,
        ):
            self.client.portal.call(restarted.start)
            self.assertTrue(restarted.session_deletion_pending(OTHER))
            self.assertEqual(restarted.get_owner_user_id_for_session(SID), uid)
            self.assertEqual(restarted.get_workspace_host_path_for_session(SID), "/data/old")

            async def set_problem():
                await restarted.mark_session_runtime_unrecoverable(
                    session_id=SID, error_class="missing", error_message="fixture"
                )

            self.client.portal.call(set_problem)
            self.client.portal.call(restarted.stop)
            model.assert_not_called()
            start.assert_not_called()
            self.network.assert_not_called()
        with closing(sqlite3.connect(path)) as db, db:
            restored = json.loads(
                db.execute("select payload_json from automation_sessions where session_id=?", (SID,)).fetchone()[0]
            )
        for key in ("cronJobs", "systemEventQueues", "heartbeatEnabled", "mainThreadId", "placement", "runtimeAppId"):
            self.assertEqual(raw[key], restored[key])

        async def stale_write():
            await self.manager.delete_session_references(session_id=SID)

        with self.assertRaisesRegex(RuntimeError, "another gateway"):
            self.client.portal.call(stale_write)
        self.assertIn(SID, self.manager._store.state.sessions)

    def test_runtime_configuration_contains_only_scoped_proxy_credentials(self):
        self.register_and_bind()
        env = gateway._fugue_build_runtime_env(gateway._fugue_cfg(), SID)
        self.assertEqual(
            gateway._openai_proxy_verify_derived_session_token("gateway-fixture", env["ARGUS_OPENAI_TOKEN"]), SID
        )
        self.assertFalse(
            {
                "ARGUS_NODE_WS_URL",
                "ARGUS_MCP_TOKEN",
                "ARGUS_CODEX_MCP_URL",
                "ARGUS_TOKEN",
                "OPENAI_API_KEY",
                "APP_SERVER_CMD",
            }
            & set(env)
        )
        self.assertNotIn("model-fixture", env.values())
        self.assertNotIn("gateway-fixture", env.values())

    def test_failed_preflight_releases_only_an_unused_reservation(self):
        uid, headers = self.register()
        with patch.object(gateway, "_ensure_live_fugue_session", side_effect=RuntimeError("preflight failed")):
            with self.client.websocket_connect("/ws", headers=headers) as sock:
                self.assertEqual(sock.receive_json()["method"], "argus/runtime/status")
                self.assertEqual(sock.receive_json()["method"], "argus/runtime/error")
        self.assertEqual(self.manager.list_session_ids_for_user(user_id=uid), [])
        self.client.portal.call(self.manager.reserve_session, SID, uid)
        self.assertFalse(self.manager.model_access_allowed(SID))
        self.client.portal.call(self.manager.bind_runtime, SID, APP_ID)
        self.client.portal.call(self.manager.release_reservation, SID)
        self.assertEqual(self.manager.list_session_ids_for_user(user_id=uid), [SID])
        self.assertTrue(self.manager.model_access_allowed(SID))
        with patch.dict(os.environ, {"ARGUS_USER_MAX_MANAGED_SESSIONS": "1"}):
            with self.assertRaises(PermissionError):
                self.client.portal.call(self.manager.reserve_session, OTHER, uid)

    def test_monthly_budget_is_enforced_on_the_owner(self):
        uid, _ = self.register_and_bind()
        gateway.app.state.usage_store.record({"ownerUserId": uid, "createdAtMs": gateway._now_ms(), "totalTokens": 157})
        gateway.app.state.usage_store.record(
            {"ownerUserId": uid + 1, "createdAtMs": gateway._now_ms(), "totalTokens": 5}
        )
        self.assertEqual(gateway.app.state.usage_store.monthly_tokens(uid, gateway._month_start_ms()), 157)
        with patch.dict(os.environ, {"ARGUS_USER_MONTHLY_TOKEN_QUOTA": "157"}):
            gateway._enforce_openai_proxy_limits(target={"ownerUserId": uid + 1})
            with self.assertRaises(gateway.HTTPException) as exc:
                gateway._enforce_openai_proxy_limits(target={"ownerUserId": uid})
            self.assertEqual(exc.exception.status_code, 429)
