"""Gateway contract tests. No production network or credentials are needed."""

import asyncio
import json
import os
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from apps.api import app as gateway

SID = "b5c46712fefa"
APP_ID = "app_fixture"
OTHER = "aaaabbbbcccc"
list_fugue_sessions = gateway._fugue_list_argus_sessions_sync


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
            "/admin/users",
            "/admin/users/{user_id}/limits",
            "/admin/users/{user_id}/ban",
            "/admin/users/{user_id}/channels",
            "/admin/users/{user_id}/channels/{channel_id}",
            "/admin/users/{user_id}/channels/{channel_id}/key",
            "/admin/users/{user_id}/channels/{channel_id}/select",
            "/admin/users/{user_id}/channels/{channel_id}/access",
            "/admin/overview",
            "/admin/settings/gateway-api-access",
            "/admin/settings/telegram-bot-token",
            "/admin/settings/models",
            "/admin/sessions",
            "/admin/sessions/{session_id}",
            "/admin/usage",
            "/me/usage",
            "/me/developer-keys",
            "/me/developer-keys/{key_id}",
            "/me/telegram-link",
            "/me/zerozero/start",
            "/me/zerozero/complete",
            "/me/channels",
            "/me/channels/{channel_id}",
            "/me/channels/{channel_id}/select",
            "/me/channels/{channel_id}/key",
            "/internal/telegram",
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
        for path in (
            "/mcp",
            "/nodes",
            "/admin/users/1/agents",
            "/automation",
            "/host-agent/enroll-token",
            "/me/agents",
        ):
            self.assertEqual(self.client.post(path).status_code, 404)
        self.network.assert_not_called()

    def test_console_pages_and_authority(self):
        admin, auth = self.register_and_bind()
        uid, member = self.register("member@example.test")
        gateway.app.state.usage_store.record(
            {
                "ownerUserId": uid,
                "totalTokens": 28,
                "createdAtMs": gateway._now_ms(),
                "sessionId": "demo",
                "status": "ok",
            }
        )
        for path in [
            "/admin/overview",
            "/admin/sessions",
            "/admin/users",
            "/admin/usage",
            "/admin/settings/gateway-api-access",
            "/admin/settings/telegram-bot-token",
        ]:
            self.assertEqual(self.client.get(path).status_code, 401)
            self.assertEqual(self.client.get(path, headers=member).status_code, 403)
            r = self.client.get(path, headers=auth)
            self.assertEqual(r.status_code, 200, path)
            self.assertNotIn("passwordHash", r.text)
            self.assertNotIn("model-fixture", r.text)
        self.assertEqual(
            self.client.get("/admin/usage?user_id=" + str(uid), headers=auth).json()["summary"]["totalTokens"], 28
        )
        self.assertEqual(self.client.get("/me/usage", headers=auth).json()["summary"]["totalTokens"], 0)
        self.assertEqual(self.client.get("/me/usage", headers=member).json()["summary"]["totalTokens"], 28)
        self.assertEqual(self.client.get("/sessions", headers=member).json()["sessions"], [])
        self.assertEqual(
            self.client.delete("/admin/sessions/" + SID + "?expectedContainerId=" + APP_ID, headers=member).status_code,
            403,
        )
        self.assertEqual(self.client.delete("/admin/sessions/" + SID, headers=auth).status_code, 400)
        key = self.client.post("/me/developer-keys", headers=auth, json={"name": "work"}).json()["issuedKey"]
        self.assertNotIn(key["token"], self.client.get("/me/developer-keys", headers=auth).text)
        key_auth = {"Authorization": "Bearer " + key["token"]}
        self.assertEqual(self.client.get("/sessions", headers=key_auth).status_code, 200)
        for path in ["/admin/overview", "/me/developer-keys", "/me/telegram-link"]:
            self.assertEqual(self.client.get(path, headers=key_auth).status_code, 403)
        self.assertEqual(self.client.delete("/me/developer-keys/" + key["keyId"], headers=auth).status_code, 200)
        self.assertEqual(self.client.get("/sessions", headers=key_auth).status_code, 401)
        self.assertEqual(
            self.client.put(f"/admin/users/{admin}/ban", headers=auth, json={"banned": True}).status_code, 403
        )
        self.assertEqual(
            self.client.put(f"/admin/users/{uid}/ban", headers=auth, json={"banned": True}).status_code, 200
        )
        self.assertEqual(self.client.get("/auth/me", headers=member).status_code, 401)

    def test_admin_counts_match_visible_sessions_not_historical_bindings(self):
        uid, auth = self.register()
        member, _ = self.register("member@example.test")
        state = self.manager._store.state
        for i in range(13):
            sid = f"{i:012x}"
            state.agents[sid] = gateway.PersistedAgentRuntime(sid, sid, "/workspace", 1, owner_user_id=uid)
            if i < 5:
                state.sessions[sid] = gateway.SessionRecord(owner_user_id=uid)
        state.agents["active"] = gateway.PersistedAgentRuntime("active", SID, "/workspace", 1, owner_user_id=member)
        state.sessions[OTHER] = gateway.SessionRecord(owner_user_id=uid, runtime_app_id="app_replaced")
        rows = [
            {"sessionId": SID, "containerId": APP_ID, "status": "disabled"},
            {"sessionId": OTHER, "containerId": "app_new", "status": "deployed"},
        ]
        with patch.object(gateway, "_fugue_list_argus_sessions_sync", return_value=rows) as inventory:
            users = self.client.get("/admin/users", headers=auth).json()["users"]
            self.assertEqual({u["userId"]: u["sessionCount"] for u in users}, {uid: 0, member: 1})
            inventory.assert_called_once_with(include_usage=True)
            self.assertEqual(self.client.get("/admin/overview", headers=auth).json()["totals"]["sessionCount"], 1)
            inventory.return_value = []
            self.assertEqual(self.client.get("/admin/overview", headers=auth).json()["totals"]["sessionCount"], 0)
        self.assertEqual(len(state.agents), 14)

    def test_admin_resources_sum_only_visible_owned_sessions_and_preserve_missing_samples(self):
        uid, auth = self.register_and_bind()
        other, _ = self.register("other@example.test")
        empty, _ = self.register("empty@example.test")
        rows = []
        for i, owner in enumerate((uid, uid, uid, other, None, uid)):
            sid = f"{i:012x}"
            if owner:
                self.manager._store.state.sessions[sid] = gateway.SessionRecord(owner_user_id=owner)
            row = {"sessionId": sid, "resourceUsage": {"diskBytes": 10, "cpuMillicores": i, "memoryBytes": 7}}
            if i == 2:
                row["resourceUsage"] = {"diskBytes": 0}
            if i == 5:
                row["status"] = "deleting"
            rows.append(row)
        with patch.object(gateway, "_fugue_list_argus_sessions_sync", return_value=rows) as inventory:
            data = self.client.get("/admin/users", headers=auth).json()
            users = data["users"]
            self.assertEqual(data["sessionTotals"], {
                "sessionCount": 5,
                "resourceUsage": {"diskBytes": 40, "cpuMillicores": 8, "memoryBytes": 28},
                "resourceSamples": {"cpuMillicores": 4, "memoryBytes": 4},
            })
            inventory.assert_called_once_with(include_usage=True)
            self.assertNotIn("resourceUsage", self.client.get("/admin/users?includeResources=false", headers=auth).text)
            inventory.assert_called_with(include_usage=False)
        by_id = {u["userId"]: u for u in users}
        self.assertEqual(by_id[uid]["sessionCount"], 3)
        self.assertEqual(by_id[uid]["resourceUsage"], {"diskBytes": 20, "cpuMillicores": 1, "memoryBytes": 14})
        self.assertEqual(by_id[uid]["resourceSamples"], {"cpuMillicores": 2, "memoryBytes": 2})
        self.assertEqual(by_id[other]["resourceUsage"], {"diskBytes": 10, "cpuMillicores": 3, "memoryBytes": 7})
        self.assertEqual(by_id[empty]["resourceUsage"], {"diskBytes": 0, "cpuMillicores": 0, "memoryBytes": 0})

    def test_admin_resources_fetch_usage_only_for_the_selected_app(self):
        _, auth = self.register_and_bind()
        app = {"id": APP_ID, "name": "argus-session-" + SID, "project_id": "fixture", "status": {"phase": "deployed"}}
        usage = {"cpu_millicores": 0, "memory_bytes": 9876, "persistent_storage_used_bytes": 1234,
                 "persistent_storage_capacity_bytes": 9999, "ephemeral_storage_bytes": 5678}
        self.network.side_effect = None
        self.network.return_value = {"apps": [
            {**app, "name": app["name"] + "-old", "id": "old", "current_resource_usage": {"cpu_millicores": 500}},
            {**app, "current_resource_usage": usage},
            {**app, "name": "argus-session-" + OTHER, "id": "other", "current_resource_usage": {
                "cpu_millicores": False, "memory_bytes": -1, "persistent_storage_used_bytes": "unknown"}},
        ]}
        with patch.object(gateway, "_fugue_list_argus_sessions_sync", list_fugue_sessions):
            rows = self.client.get("/admin/sessions", headers=auth).json()["sessions"]
            self.network.assert_called_once()
            self.assertEqual(self.network.call_args.kwargs["params"]["include_resource_usage"], "true")
            self.assertEqual({r["containerId"]: r["resourceUsage"] for r in rows}, {
                APP_ID: {"cpuMillicores": 0, "memoryBytes": 9876, "diskBytes": 1234}, "other": {},
            })
            self.assertNotIn("resourceUsage", self.client.get("/sessions", headers=auth).text)
            self.assertEqual(self.network.call_args.kwargs["params"]["include_resource_usage"], "false")
            self.network.return_value = {"apps": [app]}
            row = self.client.get("/admin/sessions", headers=auth).json()["sessions"][0]
            self.assertNotIn("resourceUsage", row)
            self.assertEqual(row["containerId"], APP_ID)

    def test_admin_counts_keep_failed_deletions_and_exclude_pending_ones(self):
        uid, auth = self.register_and_bind()
        self.manager._store.state.sessions[SID] = gateway.SessionRecord(owner_user_id=uid, deletion_app_ids=(APP_ID,))
        self.manager._store.state.sessions[OTHER] = gateway.SessionRecord(
            owner_user_id=uid, deletion_app_ids=("app_unknown",), deletion_failed=True
        )
        self.assertEqual(self.client.get("/admin/users", headers=auth).json()["users"][0]["sessionCount"], 1)
        self.assertEqual(self.client.get("/admin/overview", headers=auth).json()["totals"]["sessionCount"], 1)

    def test_missing_inventory_never_looks_empty_or_grants_extra_capacity(self):
        uid, auth = self.register_and_bind()
        with (
            patch.object(gateway, "_fugue_list_argus_sessions_sync", side_effect=RuntimeError("offline")),
            patch.dict(os.environ, {"ARGUS_USER_MAX_MANAGED_SESSIONS": "1"}),
        ):
            self.assertIsNone(self.client.get("/admin/users", headers=auth).json()["users"][0]["sessionCount"])
            self.assertIsNone(self.client.get("/admin/overview", headers=auth).json()["totals"]["sessionCount"])
            with self.assertRaises(RuntimeError):
                self.client.portal.call(self.manager.reserve_session, OTHER, uid)
            self.assertNotIn(OTHER, self.manager._store.state.sessions)

    def test_stale_agent_does_not_consume_quota_but_concurrent_reservations_do(self):
        uid, _ = self.register()
        self.manager._store.state.agents["old"] = gateway.PersistedAgentRuntime(
            "old", "000000000001", "/workspace", 1, owner_user_id=uid
        )

        async def race():
            return await asyncio.gather(
                self.manager.reserve_session(SID, uid), self.manager.reserve_session(OTHER, uid), return_exceptions=True
            )

        with (
            patch.dict(os.environ, {"ARGUS_USER_MAX_MANAGED_SESSIONS": "1"}),
            patch.object(gateway, "_fugue_list_argus_sessions_sync", return_value=[]),
        ):
            results = self.client.portal.call(race)
            self.assertEqual(results.count(None), 1)
            self.assertEqual(sum(isinstance(r, PermissionError) for r in results), 1)
            self.assertEqual(len(self.manager._store.state.sessions), 1)
            self.assertIn("old", self.manager._store.state.agents)

    def test_admin_channel_scope_and_permissions(self):
        admin, auth = self.register_and_bind()
        uid, member = self.register("member@example.test")
        path = f"/admin/users/{uid}/channels"
        key = self.client.post("/me/developer-keys", headers=auth, json={"name": "dev"}).json()["issuedKey"]
        fields = {"name": "custom", "apiKey": "private-fixture-key", "baseUrl": "https://provider.example/v1"}
        for method, suffix in [
            ("GET", ""),
            ("POST", ""),
            ("PATCH", "/gateway"),
            ("POST", "/gateway/select"),
            ("DELETE", "/gateway"),
            ("DELETE", "/gateway/key"),
        ]:
            for headers, status in [({}, 401), (member, 403), ({"Authorization": "Bearer " + key["token"]}, 403)]:
                result = self.client.request(method, path + suffix, headers=headers, json=fields)
                self.assertEqual(result.status_code, status, result.text)
                self.assertNotIn(fields["apiKey"], result.text)
        self.assertEqual(self.client.get("/admin/users/0/channels", headers=auth).status_code, 404)
        for builtin in ["gateway", "0-0.pro"]:
            self.assertEqual(self.client.patch(path + "/" + builtin, headers=auth, json=fields).status_code, 400)
            self.assertEqual(self.client.delete(path + "/" + builtin, headers=auth).status_code, 400)
        self.assertEqual(self.client.delete(path + "/gateway/key", headers=auth).status_code, 400)
        created = self.client.post(path, headers=auth, json=fields)
        self.assertEqual(created.status_code, 200)
        self.assertEqual(created.json()["userId"], uid)
        self.assertNotIn(fields["apiKey"], created.text)
        self.assertNotIn(fields["baseUrl"], self.client.get("/me/channels", headers=auth).text)
        cid = created.json()["channels"][-1]["channelId"]
        self.assertEqual(self.client.delete(f"/admin/users/{admin}/channels/{cid}", headers=auth).status_code, 404)
        self.assertEqual(self.client.delete(path + "/custom", headers=auth).status_code, 404)
        self.assertIn(cid, self.client.get("/me/channels", headers=member).text)

    def test_admin_channel_changes_are_atomic_and_apply_to_existing_sessions(self):
        _, auth = self.register_and_bind()
        uid, member = self.register("member@example.test")
        self.client.portal.call(self.manager.reserve_session, OTHER, uid)
        self.client.portal.call(self.manager.bind_runtime, OTHER, "app_unknown")
        path = f"/admin/users/{uid}/channels"
        old = {"name": "work", "apiKey": "fixture-old-key", "baseUrl": "https://old.example/v1"}
        new = {"name": "office", "apiKey": "fixture-new-key", "baseUrl": "https://new.example/v1"}
        ch = self.client.post(path, headers=auth, json=old).json()["channels"][-1]
        endpoint = path + "/" + ch["channelId"]
        self.assertEqual(
            self.client.post(endpoint + "/select", headers=auth).json()["currentChannelId"], ch["channelId"]
        )
        target = self.manager.resolve_openai_proxy_target_for_session
        self.assertEqual(target(OTHER)["apiKey"], old["apiKey"])
        self.assertEqual(target(SID)["apiKey"], "model-fixture")
        for invalid in [
            {"baseUrl": new["baseUrl"]},
            {"apiKey": ""},
            {"apiKey": None},
            {"apiKey": ch["apiKeyMasked"]},
            {"apiKey": "bad\nvalue"},
            {"name": "gateway"},
            {"name": "Bad name", "apiKey": new["apiKey"]},
            {"userId": uid, **new},
            {**new, "baseUrl": "http://bad.example"},
            {**new, "baseUrl": "https://127.0.0.1/v1"},
            {**new, "baseUrl": "https://secret@bad.example"},
            {**new, "baseUrl": "https://bad.example?a=b"},
        ]:
            r = self.client.patch(endpoint, headers=auth, json=invalid)
            self.assertEqual(r.status_code, 400, r.text)
            self.assertNotIn(new["apiKey"], r.text)
            self.assertEqual(target(OTHER)["apiKey"], old["apiKey"])
            self.assertEqual(target(OTHER)["baseUrl"], old["baseUrl"])
        result = self.client.patch(endpoint, headers=auth, json={**new, "expectedBaseUrl": old["baseUrl"]})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertNotIn(new["apiKey"], result.text)
        self.assertEqual(result.json()["currentChannel"]["name"], "office")
        stale = self.client.patch(endpoint, headers=auth, json={"apiKey": "stale", "expectedBaseUrl": old["baseUrl"]})
        self.assertEqual(stale.status_code, 409)
        own_path = "/me/channels/" + ch["channelId"]
        stale_self = self.client.put(
            own_path + "/key", headers=member, json={"apiKey": "stale", "expectedBaseUrl": old["baseUrl"]}
        )
        self.assertEqual(stale_self.status_code, 409)
        self.client.portal.call(self.manager._store.load)
        self.assertEqual(target(OTHER)["upstreamUrl"], new["baseUrl"] + "/responses")
        self.assertEqual(target(OTHER)["apiKey"], new["apiKey"])
        self.assertEqual(self.client.get("/me/channels", headers=member).json()["currentChannel"]["name"], "office")
        self.assertEqual(self.client.patch(endpoint, headers=auth, json={"name": "renamed"}).status_code, 200)
        self.assertEqual(target(OTHER)["apiKey"], new["apiKey"])
        cleared = self.client.delete(endpoint + "/key", headers=auth)
        self.assertFalse(cleared.json()["channels"][-1]["hasApiKey"])
        self.assertNotEqual(cleared.json()["currentChannelId"], ch["channelId"])
        self.assertEqual(self.client.post(endpoint + "/select", headers=auth).status_code, 400)
        self.assertEqual(self.client.patch(endpoint, headers=auth, json={"apiKey": "replacement"}).status_code, 200)
        self.client.post(endpoint + "/select", headers=auth)
        self.assertEqual(target(OTHER)["apiKey"], "replacement")
        self.assertEqual(self.client.patch(own_path, headers=member, json={"name": "self"}).status_code, 200)
        self.assertEqual(
            self.client.put(
                own_path + "/key", headers=member, json={"apiKey": "own-key", "expectedBaseUrl": new["baseUrl"]}
            ).status_code,
            200,
        )
        self.assertEqual(target(OTHER)["apiKey"], "own-key")
        self.assertNotIn(ch["channelId"], self.client.delete(endpoint, headers=auth).text)
        self.assertEqual(target(OTHER)["channelId"], "gateway")
        self.network.assert_not_called()

    def test_session_limits_and_channels_persist(self):
        uid, auth = self.register_and_bind()
        self.assertEqual(
            self.client.patch(f"/admin/users/{uid}/limits", headers=auth, json={"maxSessions": 1}).status_code, 200
        )
        with self.assertRaises(PermissionError):
            self.client.portal.call(self.manager.reserve_session, OTHER, uid)
        route = "/admin/settings/gateway-api-access"
        r = self.client.put(
            route,
            headers=auth,
            json={"enabled": False, "apiKey": "secret-override-abcdefgh", "baseUrl": "https://models.example.com/v1"},
        )
        self.assertEqual(r.status_code, 200)
        self.assertNotIn("secret-override-abcdefgh", r.text)
        self.assertEqual(
            self.client.put(
                f"/admin/users/{uid}/channels/gateway/access", headers=auth, json={"accessMode": "allow"}
            ).status_code,
            200,
        )
        r = self.client.post(
            "/me/channels",
            headers=auth,
            json={"name": "fixture", "apiKey": "secret-custom-abcdefgh", "baseUrl": "https://example.com/v1"},
        )
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotIn("secret-custom-abcdefgh", r.text)
        cid = r.json()["channel"]["channelId"]
        self.assertEqual(self.client.post("/me/channels/" + cid + "/select", headers=auth).status_code, 200)
        self.client.portal.call(self.manager._store.load)
        self.assertFalse(self.client.get(route, headers=auth).json()["gatewayOpenaiDefaultEnabled"])
        self.assertEqual(self.manager._store.state.user_limits[str(uid)].max_agents, 1)
        self.assertEqual(self.manager.resolve_openai_proxy_target_for_session(SID)["apiKey"], "secret-custom-abcdefgh")
        self.assertEqual(self.client.delete("/me/channels/" + cid, headers=auth).status_code, 200)
        self.assertEqual(
            self.manager.resolve_openai_proxy_target_for_session(SID)["apiKey"], "secret-override-abcdefgh"
        )

    def test_zerozero_requires_matching_consent_page(self):
        uid, auth = self.register_and_bind()
        web = {**auth, "Origin": gateway.zerozero.ORIGIN}
        metadata = {"issuer": "https://0-0.pro", "authorization_endpoint": "https://0-0.pro/oauth/authorize"}
        with patch.object(gateway.zerozero, "_json", return_value=metadata) as discovery:
            for registration in ({}, {"argus_redirect_uri": "https://elsewhere.invalid"}):
                discovery.return_value = {**metadata, **registration}
                self.assertEqual(self.client.post("/me/zerozero/start", headers=web).status_code, 503)
                self.assertNotIn(uid, self.manager.zerozero_pending)
            discovery.return_value = {**metadata, "argus_redirect_uri": "https://argus.fugue.pro/api-keys"}
            self.assertEqual(self.client.post("/me/zerozero/start", headers=web).status_code, 200)
            discovery.assert_called_with("GET", "https://0-0.pro/.well-known/oauth-authorization-server")

    @patch.object(gateway.zerozero, "accepts_argus", new=lambda: True)
    def test_zerozero_pkce_provision_and_persistence(self):
        import base64
        import hashlib
        from urllib.parse import parse_qs, urlsplit
        from requests import Response

        uid, auth = self.register_and_bind()
        web = {**auth, "Origin": gateway.zerozero.ORIGIN}
        start = "/me/zerozero/start"
        finish = "/me/zerozero/complete"
        self.assertEqual(self.client.post(start, headers=auth).status_code, 403)
        self.assertEqual(
            self.client.post(
                start, headers={"Origin": gateway.zerozero.ORIGIN, "Authorization": "Bearer gateway-fixture"}
            ).status_code,
            403,
        )

        def begin():
            response = self.client.post(start, headers=web)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.headers["cache-control"], "no-store")
            url = urlsplit(response.json()["url"])
            self.assertEqual((url.scheme, url.netloc, url.path), ("https", "0-0.pro", "/oauth/authorize"))
            return {k: v[0] for k, v in parse_qs(url.query).items()}

        first = begin()
        q = begin()
        self.assertEqual(q["client_id"], "argus")
        self.assertEqual(q["redirect_uri"], "https://argus.fugue.pro/api-keys")
        self.assertEqual(q["installation_id"], first["installation_id"])
        self.assertNotEqual(q["state"], first["state"])
        body = {"state": q["state"], "code": "c" * 43}
        self.assertEqual(self.client.post(finish, headers=web, json={**body, "state": first["state"]}).status_code, 409)
        _, second = self.register("another@example.test")
        self.assertEqual(self.client.post(finish, headers={**web, **second}, json=body).status_code, 409)
        key = "sk-" + "k" * 43
        token = "ld_at_" + "a" * 43
        endpoints = gateway.zerozero.ENDPOINTS

        def respond(method, url, **kwargs):
            self.assertFalse(kwargs["allow_redirects"])
            response = Response()
            response.status_code = 200
            response._content_consumed = True
            if url == "https://0-0.pro/oauth/token":
                form = kwargs["data"]
                self.assertEqual(form["client_id"], "argus")
                self.assertEqual(form["redirect_uri"], q["redirect_uri"])
                self.assertEqual(form["code"], body["code"])
                challenge = (
                    base64.urlsafe_b64encode(hashlib.sha256(form["code_verifier"].encode()).digest())
                    .decode()
                    .rstrip("=")
                )
                self.assertEqual(q["code_challenge"], challenge)
                data = {"access_token": token, "token_type": "Bearer", "scope": q["scope"]}
            elif url == "https://0-0.pro/api/connections/provision":
                self.assertEqual(kwargs["headers"]["Authorization"], "Bearer " + token)
                data = {"provider": {"name": "0-0", "baseUrls": ["https://other.invalid", *endpoints], "apiKey": key}}
            else:
                self.assertEqual(method, "GET")
                self.assertEqual(kwargs["headers"]["Authorization"], "Bearer " + key)
                self.assertIn(url, [e + "/models" for e in endpoints])
                if url.startswith(endpoints[0]):
                    response.status_code = 302
                data = {"data": [{"id": "demo"}]}
            response._content = json.dumps(data).encode()
            return response

        with patch.object(gateway.zerozero.requests, "request", side_effect=respond) as calls:
            result = self.client.post(finish, headers=web, json=body)
            self.assertEqual(result.json(), {"connected": True})
            self.assertEqual(self.client.post(finish, headers=web, json=body).status_code, 409)
            self.assertEqual(calls.call_count, 4)
        state = self.manager._store.state.user_channels[str(uid)]
        self.assertTrue(gateway._secret_storage_is_sealed(state.builtin_api_keys["0-0.pro"]))
        self.assertNotIn(key, json.dumps(state.to_json()))
        self.client.portal.call(self.manager._store.load)
        target = self.manager.resolve_openai_proxy_target_for_session(SID)
        self.assertEqual(target["apiKey"], key)
        self.assertEqual(target["baseUrl"], endpoints[1])
        providers = self.client.get("/me/channels", headers=auth)
        self.assertNotIn(key, providers.text)
        self.assertNotIn(token, providers.text)
        self.assertTrue(providers.json()["currentChannel"]["oauthConnected"])
        self.assertFalse(providers.json()["currentChannel"]["canSetKey"])
        self.assertEqual(self.client.delete("/me/channels/0-0.pro/key", headers=auth).status_code, 200)
        self.assertEqual(self.manager.resolve_openai_proxy_target_for_session(SID)["apiKey"], "model-fixture")

    @patch.object(gateway.zerozero, "accepts_argus", new=lambda: True)
    def test_zerozero_expiry_denial_and_failure_keep_provider(self):
        uid, auth = self.register_and_bind()
        web = {**auth, "Origin": gateway.zerozero.ORIGIN}

        def begin():
            self.client.post("/me/zerozero/start", headers=web)
            return self.manager.zerozero_pending[uid][0].state

        def complete(state, **kwargs):
            return self.client.post("/me/zerozero/complete", headers=web, json={"state": state, **kwargs})

        state = begin()
        with patch.object(
            gateway.zerozero, "provision", side_effect=gateway.zerozero.ConnectionFailed("redact-me")
        ) as connect:
            self.assertEqual(complete(state, error="access_denied").json(), {"cancelled": True})
            self.assertEqual(complete(state, code="a" * 43).status_code, 409)
            state = begin()
            old = self.manager.zerozero_pending[uid]
            self.manager.zerozero_pending[uid] = (gateway.replace(old[0], expires=0), old[1])
            self.assertEqual(complete(state, code="a" * 43).status_code, 409)
            state = begin()
            self.client.post("/me/channels/gateway/select", headers=auth)
            self.assertEqual(complete(state, code="a" * 43).status_code, 409)
            connect.assert_not_called()
            res = complete(begin(), code="a" * 43)
            self.assertEqual(res.status_code, 502)
            self.assertNotIn("redact-me", res.text)
        self.assertEqual(self.manager.resolve_openai_proxy_target_for_session(SID)["apiKey"], "model-fixture")

    def test_telegram_provider_selection_keeps_keys_private_and_rechecks_owner(self):
        import hashlib, hmac

        uid, auth = self.register_and_bind()
        key = "custom-channel-fixture"
        channel = self.client.post(
            "/me/channels", headers=auth, json={"name": "Mine", "apiKey": key, "baseUrl": "https://example.org/v1"}
        ).json()["channel"]
        headers = {
            "Authorization": "Bearer " + hmac.new(b"gateway-fixture", b"argus-telegram-v1", hashlib.sha256).hexdigest()
        }

        def send(action, update, **kwargs):
            return self.client.post(
                "/internal/telegram",
                headers=headers,
                json=dict(action=action, updateId=update, telegramUserId=42, **kwargs),
            )

        self.assertEqual(send("providers", 1).status_code, 403)
        send("ready", 2, username="fixture_bot")
        code = self.client.post("/me/telegram-link", headers=auth).json()["command"].split()[1]
        self.assertEqual(send("link", 3, code=code).status_code, 200)
        menu = send("providers", 4)
        self.assertNotIn("apiKey", menu.text)
        self.assertNotIn(key, menu.text)
        self.assertNotIn("example.org", menu.text)
        choices = {p["id"]: p["choice"] for p in menu.json()["providers"]}
        wrong = hashlib.sha256(f"{uid + 1}:{channel['channelId']}".encode()).hexdigest()[:32]
        self.assertEqual(send("select_provider", 5, choice=wrong).status_code, 409)
        self.assertEqual(send("select_provider", 6, choice=choices["0-0.pro"]).status_code, 409)
        self.assertEqual(send("select_provider", 7, choice=choices[channel["channelId"]]).status_code, 200)
        self.assertEqual(send("select_provider", 7, choice=choices["gateway"]).json(), {"duplicate": True})
        self.assertEqual(self.manager.resolve_openai_proxy_target_for_session(SID)["apiKey"], key)

    def test_telegram_models_scoped_to_owner_workspace_and_current_provider(self):
        import hashlib, hmac

        uid, auth = self.register_and_bind()
        self.client.portal.call(self.manager.reserve_session, OTHER, uid)
        self.client.portal.call(self.manager.bind_runtime, OTHER, "app_unknown")
        token = hmac.new(b"gateway-fixture", b"argus-telegram-v1", hashlib.sha256).hexdigest()
        sequence = iter(range(1, 100))

        def send(action, *, status=200, **fields):
            result = self.client.post(
                "/internal/telegram",
                headers={"Authorization": "Bearer " + token},
                json=dict(action=action, updateId=next(sequence), telegramUserId=42, **fields),
            )
            self.assertEqual(result.status_code, status, result.text)
            self.assertNotIn("secret", result.text)
            return result.json()

        def card(model, levels):
            return dict(
                model=model,
                defaultReasoningEffort=levels[0],
                supportedReasoningEfforts=[{"reasoningEffort": level} for level in levels],
            )

        astra = card("vendor/" + "a" * 90, ["low", "persistent"])
        basic = card("basic", ["low", "high"])
        live = SimpleNamespace(catalog_scope=None)

        async def rpc(runtime, method, params):
            self.assertIs(runtime, live)
            if method == "config/read":
                return {"config": {"model": "basic", "model_reasoning_effort": "high", "key": "secret"}}
            self.assertEqual(method, "model/list")
            if params["cursor"]:
                return {"data": [astra]}
            return {"data": [basic, dict(astra, model="secret", hidden=True)], "nextCursor": "more"}

        attach = self.enterContext(patch.object(gateway, "_ensure_live_fugue_session", return_value=(live, False)))
        self.enterContext(patch.object(self.manager, "_ensure_initialized"))
        self.enterContext(patch.object(self.manager, "_rpc", side_effect=rpc))
        code = self.client.post("/me/telegram-link", headers=auth).json()["command"].split()[1]
        send("link", code=code)
        send("select", sessionId=SID)
        send("models", sessionId=OTHER, refresh=True, status=409)
        attach.assert_not_called()
        menu = send("models", sessionId=SID)
        attach.assert_awaited_once_with(SID, allow_create=False, refresh_catalog=False)
        menu = send("models", sessionId=SID, refresh=True)
        attach.assert_awaited_with(SID, allow_create=False, refresh_catalog=True)
        self.assertEqual([m["id"] for m in menu["models"]], ["basic", astra["model"]])
        self.assertEqual(menu["effort"], "high")
        self.assertNotIn("ticket", menu)
        self.assertNotIn("persistent", str(menu["efforts"]))
        self.assertTrue(menu["supportsPersistent"])
        send("select_model", sessionId=SID, choice="persistent", status=409)
        old_button = menu["efforts"][0]["choice"]
        picked = send("select_model", sessionId=SID, choice=menu["models"][1]["choice"])
        self.assertEqual(picked["effort"], "low")
        send("select_model", sessionId=SID, choice=old_button, status=409)
        selected = send("select_model", sessionId=SID, choice=picked["efforts"][1]["choice"])
        self.assertEqual(selected["effort"], "persistent")
        self.client.portal.call(self.manager._store.load)
        send("select", sessionId=OTHER)
        self.assertNotIn("model", send("chat"))
        send("select", sessionId=SID)
        send("new")
        self.assertEqual(send("chat")["effort"], "persistent")
        with patch.object(self.manager, "_rpc", return_value={"data": []}):
            fallback = send("chat")
            self.assertEqual((fallback["model"], fallback["effort"]), (astra["model"], "persistent"))
            self.assertTrue(fallback["ticket"])
            send("models", sessionId=SID, status=503)
            with patch.object(self.manager, "_current_channel_id_for_user_state", return_value="another"):
                self.assertNotIn("model", send("chat"))
        with patch.object(self.manager, "_current_channel_id_for_user_state", return_value="another"):
            send("select_model", sessionId=SID, choice=selected["defaultChoice"], status=409)
            self.assertEqual(send("chat")["model"], "basic")
        astra["supportedReasoningEfforts"].pop()
        send("chat", status=412)
        refreshed = send("models", sessionId=SID)
        self.assertFalse(refreshed["supportsPersistent"])
        send("select_model", sessionId=SID, choice=refreshed["defaultChoice"])
        self.assertEqual(send("chat")["effort"], "high")

    def test_admin_model_settings_persist_filter_and_respect_owner_selections(self):
        uid, admin = self.register_and_bind()
        _, member = self.register("second@example.test")
        path = "/admin/settings/models"
        settings = {"order": ["other", "astra", "basic"], "defaultModel": "astra"}
        self.assertEqual(self.client.put(path, headers=member, json=settings).status_code, 403)
        self.assertEqual(self.client.get(path + "?sessionId=" + SID, headers=member).status_code, 403)
        self.assertEqual(self.client.get(path + "?sessionId=" + OTHER, headers=admin).status_code, 404)
        for invalid in (["one", "one"], ["astra", ""], ["invalid name"], [None], [], ["basic"]):
            self.assertEqual(self.client.put(path, json={**settings, "order": invalid}, headers=admin).status_code, 400)
        self.assertEqual(self.client.put(path, headers=admin, json=settings).json(), settings)
        self.client.portal.call(self.manager._store.load)
        overview = self.client.get("/admin/overview", headers=admin).json()
        self.assertEqual(overview["modelSettings"], settings)
        self.assertEqual([r["id"] for r in overview["modelSources"]], [SID])
        items = [{"model": m, "supportedReasoningEfforts": [{"reasoningEffort": "high"}]}
                 for m in ("basic", "next", "astra", "last")]
        self.enterContext(patch.object(gateway, "_ensure_live_fugue_session", return_value=(SimpleNamespace(catalog_scope=None), False)))
        self.enterContext(patch.object(self.manager, "_ensure_initialized"))
        async def rpc(_, method, params):
            return {"data": items} if method == "model/list" else {"config": {"model": "basic"}}
        self.enterContext(patch.object(self.manager, "_rpc", side_effect=rpc))
        self.assertEqual(self.client.get(path + "?sessionId=" + SID, headers=admin).json(),
                         {"models": ["astra", "basic", "next", "last"]})
        link = gateway.TelegramLink(42, uid, SID)
        def models(link):
            return self.client.portal.call(gateway._telegram_models, self.manager, link, SID, {"action": "chat"})
        scope, _, result = models(link)
        self.assertEqual(result["model"], "astra")
        link.session_models[SID] = {"scope": scope, "model": "next", "effort": "high"}
        self.assertEqual(models(link)[2]["model"], "next")
        link.session_models.clear()
        items.pop(2)
        self.assertEqual(models(link)[2]["model"], "basic")
        self.assertEqual(self.client.put(path, headers=admin, json={"order": [], "defaultModel": None}).status_code, 200)

    def test_telegram_identity_replay_and_session_ticket(self):
        import hashlib, hmac

        uid, auth = self.register_and_bind()
        other, _ = self.register("second@example.test")
        self.client.portal.call(self.manager.reserve_session, OTHER, other)
        self.client.portal.call(self.manager.bind_runtime, OTHER, "app_unknown")
        endpoint = "/internal/telegram"
        self.assertEqual(self.client.post(endpoint, headers=auth, json={"action": "config"}).status_code, 401)
        headers = {
            "Authorization": "Bearer " + hmac.new(b"gateway-fixture", b"argus-telegram-v1", hashlib.sha256).hexdigest()
        }

        def send(action, update=3, tid=123, **args):
            return self.client.post(
                endpoint, headers=headers, json=dict(action=action, updateId=update, telegramUserId=tid, **args)
            )

        self.assertEqual(send("list", tid=uid).status_code, 403)
        self.assertEqual(send("ready", username="fixture_bot").status_code, 200)
        self.client.portal.call(self.manager._store.load)
        invitation = self.client.post("/me/telegram-link", headers=auth).json()
        self.assertEqual(invitation["username"], "fixture_bot")
        code = invitation["command"].split()[1]
        self.assertEqual(send("link", 1, code=code).status_code, 200)
        self.assertEqual(send("link", 2, tid=456, code=code).status_code, 409)
        self.assertNotIn(OTHER, send("list", 2).text)
        self.assertEqual(send("select", 3, sessionId=OTHER).status_code, 404)
        ticket = send("chat", 4).json()["ticket"]
        self.assertEqual(send("chat", 4).json(), {"duplicate": True})
        self.assertEqual(self.client.get("/sessions", headers={"Authorization": "Bearer " + ticket}).status_code, 401)
        for sid in (OTHER, SID):
            with self.assertRaises(WebSocketDisconnect):
                with self.client.websocket_connect(
                    "/ws?session=" + sid, headers={"Authorization": "Bearer " + ticket}
                ) as ws:
                    ws.receive_json()
        self.assertEqual(send("remember", 4, sessionId=SID, threadId="thread-id").status_code, 200)
        self.client.portal.call(self.manager._store.load)
        self.assertEqual(send("chat", 5).json()["threadId"], "thread-id")
        self.assertEqual(send("verify", 5, sessionId=SID, threadId="thread-id").status_code, 200)
        self.assertIsNone(send("new", 6).json()["threadId"])
        self.assertEqual(send("verify", 5, sessionId=SID, threadId="thread-id").status_code, 409)
        self.assertEqual(self.client.delete("/me/telegram-link", headers=auth).status_code, 200)
        self.assertEqual(send("list", 7).status_code, 403)
        self.network.assert_not_called()

    def test_legacy_telegram_selection_restores_one_owned_live_thread_only_once(self):
        import hashlib
        import hmac

        uid, _ = self.register_and_bind()
        self.client.portal.call(self.manager.reserve_session, OTHER, uid)
        self.client.portal.call(self.manager.bind_runtime, OTHER, "app_unknown")
        store = self.manager._store
        with closing(sqlite3.connect(store._path)) as db, db:
            db.execute(
                "CREATE TABLE automation_chat_bindings(chat_key TEXT PRIMARY KEY, agent_id TEXT, updated_at_ms BIGINT)"
            )
            agent = gateway.PersistedAgentRuntime("old", SID, "/workspace", 1, owner_user_id=uid)
            db.execute("INSERT INTO automation_agents VALUES(?,?,?)", ("old", json.dumps(agent.to_json()), 2))
            session = json.loads(
                db.execute("SELECT payload_json FROM automation_sessions WHERE session_id=?", (SID,)).fetchone()[0]
            )
            session.update(ownerUserId=None, mainThreadId="previous-main")
            db.execute("UPDATE automation_sessions SET payload_json=? WHERE session_id=?", (json.dumps(session), SID))
            for tid, owner, created, chat in [
                ("42", uid, 1, "42"),
                ("43", uid + 1, 1, "43"),
                ("44", uid, 3, "44"),
                ("45", uid, 1, "-123"),
            ]:
                db.execute("INSERT INTO automation_chat_bindings VALUES(?,?,?)", (tid, "old", 2))
                # The earlier minimal bot already answered /start without a selection.
                link = dict(
                    telegramUserId=int(tid),
                    consoleUserId=owner,
                    chatKey=chat,
                    createdAtMs=created,
                    selectedSessionId=None,
                    sessionThreads={},
                    recentUpdates=[9],
                )
                db.execute("INSERT INTO automation_telegram_console_links VALUES(?,?,?)", (tid, json.dumps(link), 4))
        self.client.portal.call(store.load)
        for tid in ("43", "44", "45"):
            self.assertIsNone(store.state.telegram_console_links[tid].legacy_selection)
        headers = {
            "Authorization": "Bearer " + hmac.new(b"gateway-fixture", b"argus-telegram-v1", hashlib.sha256).hexdigest()
        }

        def send(action, n, **fields):
            response = self.client.post(
                "/internal/telegram", headers=headers, json=dict(action=action, updateId=n, telegramUserId=42, **fields)
            )
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        self.assertTrue(send("list", 9)["duplicate"])
        result = send("list", 10)
        self.assertEqual(len(result["sessions"]), 2)
        self.assertEqual(result["sessionId"], SID)
        self.assertEqual(send("chat", 11)["threadId"], "previous-main")
        self.assertEqual(result["menuVersion"], 10)
        # A chat after opening the confirmation invalidates that menu.
        for sid, version in [(SID, 10), (OTHER, 11)]:
            conflict = self.client.post(
                "/internal/telegram",
                headers=headers,
                json=dict(
                    action="new", telegramUserId=42, updateId=12, expectedSessionId=sid, expectedUpdateId=version
                ),
            )
            self.assertEqual(conflict.status_code, 409)
        self.assertEqual(store.state.telegram_console_links["42"].threads[SID], "previous-main")
        version = send("list", 12)["menuVersion"]
        reset = send("new", 13, expectedSessionId=SID, expectedUpdateId=version)
        self.assertIsNone(reset["threadId"])
        self.assertEqual(len(reset["sessions"]), 2)
        self.assertTrue(send("new", 13, expectedSessionId=SID, expectedUpdateId=version)["duplicate"])
        self.client.portal.call(store.load)
        self.assertIsNone(send("chat", 16)["threadId"])
        self.assertEqual(send("select", 17, sessionId=OTHER)["sessionId"], OTHER)
        self.client.portal.call(store.load)
        self.assertEqual(send("list", 18)["sessionId"], OTHER)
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
                gateway, "_fugue_delete_session", side_effect=[RuntimeError("provider unavailable"), True]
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
            self.assertEqual(delete.call_count, 2)
            self.assertEqual(delete.call_args.args, (SID, APP_ID))

    def test_async_delete_commits_and_disconnects_before_fugue_and_replay_does_not_block(self):
        uid, owner = self.register_and_bind()
        _, stranger = self.register("unrelated@example.test")
        admin = {"Authorization": "Bearer gateway-fixture", "Prefer": "respond-async"}
        url = f"/admin/sessions/{SID}?expectedContainerId={APP_ID}"
        entered, release = threading.Event(), threading.Event()
        live = SimpleNamespace(runtime_id=APP_ID, close_attached_websockets=AsyncMock())
        gateway.app.state.sessions[SID] = live

        def provider_delete(cfg, sid, app_id):
            self.assertEqual((sid, app_id), (SID, APP_ID))
            self.assertNotIn(SID, gateway.app.state.sessions)
            self.assertTrue(self.manager.session_deletion_pending(SID))
            entered.set()
            if not release.wait(4):
                raise TimeoutError("provider test was not released")
            return True

        async def finish():
            release.set()
            await asyncio.gather(*list(self.manager._deletions.values()))

        with (
            patch.object(gateway, "_fugue_find_session_apps_sync") as lookup,
            patch.object(gateway, "_fugue_list_argus_sessions_sync") as listing,
            patch.object(gateway, "_connect_fugue_runtime") as connect,
            patch.object(gateway, "_resolve_workspace_mirror_root_for_session") as mirror,
            patch.object(gateway, "_fugue_request_removal_sync", side_effect=provider_delete) as delete,
            patch.object(gateway, "_fugue_app_removed_sync", return_value=True),
        ):
            self.assertEqual(self.client.delete(url + "-stale", headers=admin).status_code, 409)
            self.assertTrue(self.manager.model_access_allowed(SID))
            try:
                response = self.client.delete(url, headers=admin)
                self.assertEqual(response.status_code, 202)
                self.assertEqual(response.json()["status"], "deleting")
                self.assertTrue(entered.wait(2))
                live.close_attached_websockets.assert_awaited_once()
                disk = gateway.SessionStore(self.path / "gateway" / "state.db")
                state = self.client.portal.call(disk.load)
                self.assertEqual(state.sessions[SID].deletion_app_ids, (APP_ID,))
                self.assertFalse(self.manager.model_access_allowed(SID))
                with self.assertRaises(WebSocketDisconnect):
                    with self.client.websocket_connect(f"/ws?session={SID}", headers=owner) as ws:
                        ws.receive_json()
                self.assertEqual(self.client.delete(url, headers=admin).status_code, 202)
                self.assertEqual(self.client.delete(url + "-stale", headers=admin).status_code, 409)
                progress = "/sessions?deletionsOnly=true"
                self.assertEqual(self.client.get(progress, headers=stranger).json()["sessions"], [])
                row, = self.client.get(progress, headers=owner).json()["sessions"]
                self.assertEqual(row["status"], "deleting")
                self.assertNotIn("archivedFileCount", row)
                self.assertEqual(self.client.get("/admin" + progress, headers=admin).json()["sessions"][0]["ownerUserId"], uid)
                self.assertEqual(self.client.get("/admin" + progress, headers=stranger).status_code, 403)
                delete.assert_called_once()
                lookup.assert_not_called()
                listing.assert_not_called()
                connect.assert_not_called()
                mirror.assert_not_called()
            finally:
                self.client.portal.call(finish)
            self.assertEqual(delete.call_args.args[1:], (SID, APP_ID))
            self.assertEqual(self.client.get("/admin" + progress, headers=admin).json()["sessions"], [])

    def test_batch_waiting_for_fugue_does_not_block_commits_or_other_removals(self):
        uid, owner = self.register()
        ids = [f"{i:012x}" for i in range(1, 14)]
        for sid in ids:
            self.client.portal.call(self.manager.reserve_session, sid, uid)
            self.client.portal.call(self.manager.bind_runtime, sid, "app_" + sid)
        removed = threading.Event()
        submitted = threading.Event()
        requests = []

        def request(cfg, sid, app_id):
            requests.append((sid, app_id))
            if len(requests) == len(ids):
                submitted.set()
            return "operation"

        async def finish():
            removed.set()
            await asyncio.gather(*list(self.manager._deletions.values()))

        with (
            patch.object(gateway, "_fugue_request_removal_sync", side_effect=request),
            patch.object(gateway, "_fugue_app_removed_sync", side_effect=lambda *_: removed.is_set()),
        ):
            try:
                for sid in ids:
                    response = self.client.delete(
                        f"/sessions/{sid}?expectedContainerId=app_{sid}", headers={**owner, "Prefer": "respond-async"}
                    )
                    self.assertEqual(response.status_code, 202)
                self.assertTrue(submitted.wait(2))
                self.assertCountEqual(requests, [(s, "app_" + s) for s in ids])
                self.assertEqual(len(self.client.get("/sessions?deletionsOnly=true", headers=owner).json()["sessions"]), len(ids))
            finally:
                self.client.portal.call(finish)
            self.assertEqual(self.client.get("/sessions?deletionsOnly=true", headers=owner).json()["sessions"], [])

    def test_async_delete_does_not_trust_an_unbound_client_id_or_schedule_a_failed_commit(self):
        _, owner = self.register_and_bind()
        headers = {**owner, "Prefer": "respond-async"}
        admin = {"Authorization": "Bearer gateway-fixture", "Prefer": "respond-async"}
        with (
            patch.object(gateway, "_fugue_find_session_apps_sync", return_value=[{"id": "actual"}]) as lookup,
            patch.object(self.manager, "_schedule_deletion") as schedule,
        ):
            self.assertEqual(self.client.delete(f"/admin/sessions/{OTHER}?expectedContainerId=wrong", headers=admin).status_code, 409)
            lookup.assert_called_once()
            self.assertEqual(self.client.delete(f"/sessions/{SID}", headers=headers).status_code, 409)
            self.assertEqual(lookup.call_count, 2)
            with patch.object(self.manager._store, "_commit", side_effect=RuntimeError("not persisted")):
                with self.assertRaisesRegex(RuntimeError, "not persisted"):
                    self.client.delete(f"/sessions/{SID}?expectedContainerId={APP_ID}", headers=headers)
            schedule.assert_not_called()
            self.assertTrue(self.manager.model_access_allowed(SID))

    def test_cancellation_during_commit_still_schedules_the_persisted_deletion(self):
        self.register_and_bind()
        store = self.manager._store
        commit = store._commit

        async def interrupt():
            entered = asyncio.Event()
            release = threading.Event()
            loop = asyncio.get_running_loop()

            def held_commit(state):
                loop.call_soon_threadsafe(entered.set)
                if not release.wait(3):
                    raise RuntimeError("commit not released")
                return commit(state)

            with patch.object(store, "_commit", side_effect=held_commit), patch.object(self.manager, "_schedule_deletion") as schedule:
                task = asyncio.create_task(
                    self.manager.queue_fugue_session_deletion(SID, expected_container_id=APP_ID, prefer_async=True)
                )
                try:
                    await asyncio.wait_for(entered.wait(), timeout=2)
                    schedule.assert_not_called()
                    task.cancel()
                finally:
                    release.set()
                with self.assertRaises(asyncio.CancelledError):
                    await task
                self.assertTrue(store.state.sessions[SID].deleting)
                schedule.assert_called_once_with(SID)

        self.client.portal.call(interrupt)

    def test_deferred_cleanup_never_removes_a_replacement_or_hides_the_error(self):
        _, owner = self.register_and_bind()
        with (
            patch.object(gateway, "_fugue_get_app_sync", return_value={"id": "different"}),
            patch.object(gateway, "_fugue_find_session_apps_sync", return_value=[{"id": "different"}]),
            patch.object(gateway, "_fugue_list_argus_sessions_sync", return_value=[{"sessionId": SID, "containerId": "different"}]),
            self.assertLogs(gateway.log, level="ERROR"),
        ):
            response = self.client.delete(f"/sessions/{SID}?expectedContainerId={APP_ID}", headers={**owner, "Prefer": "respond-async"})
            self.assertEqual(response.status_code, 202)
            self.client.portal.call(self.manager.stop)
            for path in ["/sessions", "/sessions?deletionsOnly=true"]:
                row, = self.client.get(path, headers=owner).json()["sessions"]
                self.assertEqual((row["status"], row["containerId"]), ("delete_failed", APP_ID))
            self.network.assert_not_called()

    def test_replaced_live_connection_is_not_closed_or_deleted(self):
        _, owner = self.register_and_bind()
        live = SimpleNamespace(runtime_id="another-app", close_attached_websockets=AsyncMock())
        gateway.app.state.sessions[SID] = live
        try:
            with self.assertLogs(gateway.log, level="ERROR"):
                response = self.client.delete(
                    f"/sessions/{SID}?expectedContainerId={APP_ID}", headers={**owner, "Prefer": "respond-async"}
                )
                self.assertEqual(response.status_code, 202)
                self.client.portal.call(self.manager.stop)
            self.assertIs(gateway.app.state.sessions[SID], live)
            live.close_attached_websockets.assert_not_called()
            self.assertTrue(self.manager._store.state.sessions[SID].deletion_failed)
            self.network.assert_not_called()
        finally:
            gateway.app.state.sessions.pop(SID, None)

    def test_only_explicit_deletion_runs_after_restart(self):
        self.register_and_bind()
        with (
            patch.object(self.manager, "_schedule_deletion"),
            patch.object(gateway, "_fugue_find_session_apps_sync", return_value=[{"id": APP_ID}]),
        ):
            self.client.portal.call(self.manager.queue_fugue_session_deletion, SID)
        with (
            patch.object(gateway, "_connect_fugue_runtime") as connect,
            patch.object(gateway, "_fugue_delete_session", return_value=True) as delete,
        ):
            restarted = gateway.SessionManager(gateway.SessionStore(self.path / "gateway" / "state.db"))
            self.client.portal.call(restarted.start)
            self.client.portal.call(restarted.stop)
            self.assertEqual(delete.call_count, 1)
            connect.assert_not_called()
            self.assertEqual(delete.call_args.args, (SID, APP_ID))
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
        self.assertNotIn("ARGUS_CODEX_MODEL_CATALOG", env)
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

    def test_legacy_workspace_keeps_its_model_on_the_gateway_channel(self):
        uid, _ = self.register_and_bind()
        self.manager._store.state.agents["old"] = gateway.PersistedAgentRuntime(
            "old", SID, "/workspace", 1, owner_user_id=uid, model="gpt-6.3-astra"
        )
        env = gateway._fugue_build_runtime_env(gateway._fugue_cfg(), SID)
        self.assertEqual(env["ARGUS_CODEX_MODEL"], "gpt-6.3-astra")

    def test_catalog_capability_tracks_the_bound_session_without_upstream_calls(self):
        uid, auth = self.register_and_bind()
        path = "/openai/v1/models"
        env = gateway._fugue_build_runtime_env(gateway._fugue_cfg(), SID)
        headers = {"Authorization": "Bearer " + env["ARGUS_OPENAI_TOKEN"]}
        other = {"Authorization": "Bearer " + gateway._openai_proxy_derive_session_token("gateway-fixture", OTHER)}
        with patch.object(gateway.requests, "get", side_effect=AssertionError("unexpected upstream call")):
            self.assertEqual(self.client.head(path, headers=auth).status_code, 401)
            self.assertEqual(self.client.head(path, headers=other).status_code, 403)
            response = self.client.head(path, headers=headers)
            self.assertEqual(response.status_code, 204)
            self.assertNotIn("X-Argus-Catalog", response.headers)
            original = None
            for key in ("first-fixture-credential", "second-fixture-credential"):
                settings = {"enabled": True, "apiKey": key, "baseUrl": "https://api.0-0.pro/v1"}
                result = self.client.put("/admin/settings/gateway-api-access", headers=auth, json=settings)
                self.assertEqual(result.status_code, 200)
                response = self.client.head(path, headers=headers)
                self.assertEqual(response.status_code, 204)
                self.assertEqual(response.content, b"")
                self.assertEqual(response.headers["cache-control"], "private, no-store")
                self.assertNotIn(key, str(response.headers))
                scope = response.headers["X-Argus-Catalog"]
                self.assertRegex(scope, "^[a-f0-9]{32}$")
                self.assertEqual(self.client.head(path, headers=headers).headers["X-Argus-Catalog"], scope)
                self.assertNotEqual(scope, original)
                if original:
                    query = {"client_version": "0.180.0", "argus_catalog": original}
                    self.assertEqual(self.client.get(path, params=query, headers=headers).status_code, 403)
                original = scope
            self.client.portal.call(self.manager.reserve_session, OTHER, uid)
            self.client.portal.call(self.manager.bind_runtime, OTHER, "app_other")
            self.assertNotEqual(scope, self.client.head(path, headers=other).headers["X-Argus-Catalog"])
            channel = self.client.post(
                "/me/channels", headers=auth,
                json={"name": "custom", "apiKey": "custom-fixture-credential", "baseUrl": "https://example.org/v1"},
            ).json()["channel"]["channelId"]
            self.assertEqual(self.client.post("/me/channels/" + channel + "/select", headers=auth).status_code, 200)
            self.assertNotIn("X-Argus-Catalog", self.client.head(path, headers=headers).headers)
            query = {"client_version": "0.180.0", "argus_catalog": scope}
            self.assertEqual(self.client.get(path, params=query, headers=headers).status_code, 403)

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
