import asyncio
import importlib.util
import json
import os
import pathlib
import sys
import tempfile
import threading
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


class DummyWriter:
    def __init__(self) -> None:
        self._closing = False

    def is_closing(self) -> bool:
        return self._closing

    def close(self) -> None:
        self._closing = True


def make_response(status_code: int, payload=None):
    response = mock.Mock()
    response.status_code = status_code
    if payload is None:
        response.content = b""
    else:
        response.content = json.dumps(payload).encode("utf-8")
        response.json.return_value = payload
    return response


class DatabaseConfigTests(unittest.TestCase):
    def test_configured_database_url_prefers_explicit_dsn(self) -> None:
        env = {
            "ARGUS_DATABASE_URL": "postgresql://explicit:secret@db:5432/argus",
            "DB_TYPE": "postgres",
            "DB_HOST": "bound-postgres-rw",
            "DB_PORT": "5432",
            "DB_USER": "bound",
            "DB_PASSWORD": "bound-secret",
            "DB_NAME": "bound-db",
        }
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(
                argus_app._configured_database_url(),
                "postgresql://explicit:secret@db:5432/argus",
            )

    def test_configured_database_url_uses_fugue_db_binding_env(self) -> None:
        env = {
            "DB_TYPE": "postgres",
            "DB_HOST": "argus-postgres-rw",
            "DB_PORT": "5432",
            "DB_USER": "argus gateway",
            "DB_PASSWORD": "secret:/@",
            "DB_NAME": "argus/main",
        }
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(
                argus_app._configured_database_url(),
                "postgresql://argus%20gateway:secret%3A%2F%40@argus-postgres-rw:5432/argus%2Fmain",
            )

    def test_configured_database_url_rejects_partial_db_binding_env(self) -> None:
        with mock.patch.dict(os.environ, {"DB_TYPE": "postgres", "DB_HOST": "db"}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "missing DB_USER, DB_PASSWORD, DB_NAME"):
                argus_app._configured_database_url()


class WorkspacePathTests(unittest.TestCase):
    def test_default_native_workspace_path_uses_argus_home_native_workspaces(self) -> None:
        with mock.patch.dict(os.environ, {"ARGUS_HOME_HOST_PATH": "/root/.argus"}, clear=True):
            self.assertEqual(
                argus_app._default_native_workspace_path("abc123abc123"),
                "/root/.argus/native-workspaces/sess-abc123abc123",
            )

    def test_default_native_workspace_path_prefers_native_base_override(self) -> None:
        with mock.patch.dict(
            os.environ,
            {
                "ARGUS_HOME_HOST_PATH": "/root/.argus",
                "ARGUS_NATIVE_WORKSPACE_BASE_PATH": "/srv/native",
            },
            clear=True,
        ):
            self.assertEqual(
                argus_app._default_native_workspace_path("abc123abc123"),
                "/srv/native/sess-abc123abc123",
            )

    def test_docker_user_agent_workspace_uses_argus_home_not_native_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            manager = argus_app.AutomationManager(
                state_store=mock.Mock(),
                home_host_path=tmpdir,
                workspace_host_path=None,
            )
            placement = argus_app.SessionPlacement(kind=argus_app.SESSION_PLACEMENT_KIND_DOCKER).normalized(
                session_id="abc123abc123"
            )
            with mock.patch.dict(os.environ, {"ARGUS_NATIVE_WORKSPACE_BASE_PATH": "/tmp/argus-native"}, clear=True):
                self.assertEqual(
                    manager._user_agent_workspace_host_path(
                        session_id="abc123abc123",
                        user_id=42,
                        short_name="main",
                        placement=placement,
                    ),
                    str((pathlib.Path(tmpdir) / "workspace-42-main").resolve()),
                )

    def test_docker_workspace_visibility_rejects_outside_configured_roots(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            home = pathlib.Path(tmpdir) / "home"
            outside = pathlib.Path(tmpdir) / "argus-native" / "sess-abc123abc123"
            with self.assertRaisesRegex(RuntimeError, "outside configured gateway-visible roots"):
                argus_app._validate_docker_workspace_host_path_visible(
                    str(outside),
                    home_host_path=str(home),
                    workspace_base_host_path=None,
                    session_id="abc123abc123",
                    gateway_containerized=True,
                )

    def test_docker_workspace_visibility_accepts_custom_workspace_base(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            home = pathlib.Path(tmpdir) / "home"
            workspace_base = pathlib.Path(tmpdir) / "custom-workspaces"
            workspace = workspace_base / "sess-abc123abc123"
            argus_app._validate_docker_workspace_host_path_visible(
                str(workspace),
                home_host_path=str(home),
                workspace_base_host_path=str(workspace_base),
                session_id="abc123abc123",
                gateway_containerized=True,
            )


class FugueApiHelperTests(unittest.TestCase):
    def _base_fugue_env(self, **overrides):
        env = {
            "ARGUS_FUGUE_BASE_URL": "https://fugue.invalid",
            "ARGUS_FUGUE_TOKEN": "token",
            "ARGUS_FUGUE_PROJECT_ID": "project_123",
            "ARGUS_GATEWAY_INTERNAL_HOST": "gateway.internal",
            "ARGUS_RUNTIME_CMD": "codex serve",
        }
        env.update(overrides)
        return env

    def test_fugue_request_json_sync_retries_transient_get_failures(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        retryable = make_response(502, {"error": "bad gateway"})
        success = make_response(200, {"ok": True})

        with (
            mock.patch.object(argus_app.requests, "request", side_effect=[retryable, success]) as request_mock,
            mock.patch.object(argus_app.time, "sleep") as sleep_mock,
        ):
            payload = argus_app._fugue_request_json_sync(cfg, "GET", "/v1/apps", expected_statuses=(200,))

        self.assertEqual(payload, {"ok": True})
        self.assertEqual(request_mock.call_count, 2)
        sleep_mock.assert_called_once_with(0.25)

    def test_fugue_request_json_sync_does_not_retry_post_failures(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        retryable = make_response(502, {"error": "bad gateway"})

        with (
            mock.patch.object(argus_app.requests, "request", return_value=retryable) as request_mock,
            mock.patch.object(argus_app.time, "sleep") as sleep_mock,
        ):
            with self.assertRaisesRegex(RuntimeError, r"POST /v1/apps/import-image failed with 502"):
                argus_app._fugue_request_json_sync(
                    cfg,
                    "POST",
                    "/v1/apps/import-image",
                    body={"project_id": cfg.project_id},
                    expected_statuses=(202,),
                )

        request_mock.assert_called_once()
        sleep_mock.assert_not_called()

    def test_fugue_cfg_rejects_static_image_without_explicit_mode(self) -> None:
        env = self._base_fugue_env(ARGUS_FUGUE_RUNTIME_IMAGE="registry.invalid/app@sha256:deadbeef")
        with mock.patch.dict(os.environ, env, clear=True):
            with self.assertRaisesRegex(RuntimeError, "ARGUS_FUGUE_RUNTIME_IMAGE_MODE=static"):
                argus_app._fugue_cfg()

    def test_fugue_cfg_rejects_image_with_compose_selector(self) -> None:
        env = self._base_fugue_env(
            ARGUS_FUGUE_RUNTIME_IMAGE="registry.invalid/app@sha256:deadbeef",
            ARGUS_FUGUE_RUNTIME_IMAGE_MODE="static",
            ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE="runtime",
        )
        with mock.patch.dict(os.environ, env, clear=True):
            with self.assertRaisesRegex(RuntimeError, "cannot be set together"):
                argus_app._fugue_cfg()

    def test_fugue_cfg_accepts_compose_runtime_source(self) -> None:
        env = self._base_fugue_env(ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE="runtime")
        with mock.patch.dict(os.environ, env, clear=True):
            cfg = argus_app._fugue_cfg()
        self.assertEqual(cfg.runtime_compose_service, "runtime")
        self.assertIsNone(cfg.image)

    def test_fugue_cfg_ignores_platform_injected_runtime_id(self) -> None:
        env = self._base_fugue_env(
            ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE="runtime",
            FUGUE_RUNTIME_ID="runtime_current_gateway_pod",
        )
        with mock.patch.dict(os.environ, env, clear=True):
            cfg = argus_app._fugue_cfg()
        self.assertEqual(cfg.runtime_id, "runtime_managed_shared")

    def test_fugue_cfg_accepts_explicit_argus_runtime_id(self) -> None:
        env = self._base_fugue_env(
            ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE="runtime",
            FUGUE_RUNTIME_ID="runtime_current_gateway_pod",
            ARGUS_FUGUE_RUNTIME_ID="runtime_target_sessions",
        )
        with mock.patch.dict(os.environ, env, clear=True):
            cfg = argus_app._fugue_cfg()
        self.assertEqual(cfg.runtime_id, "runtime_target_sessions")

    def test_fugue_cfg_accepts_movable_rwo_workspace_storage_mode(self) -> None:
        env = self._base_fugue_env(
            ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE="runtime",
            ARGUS_FUGUE_WORKSPACE_STORAGE_MODE="movable_rwo",
            ARGUS_FUGUE_WORKSPACE_STORAGE_CLASS="fugue-local-rwo",
        )
        with mock.patch.dict(os.environ, env, clear=True):
            cfg = argus_app._fugue_cfg()
        self.assertEqual(cfg.workspace_storage_mode, "movable_rwo")
        self.assertEqual(cfg.workspace_storage_class_name, "fugue-local-rwo")

    def test_fugue_create_session_posts_movable_rwo_persistent_storage(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_compose_service="runtime",
            runtime_cmd="codex serve",
            workspace_storage_mode="movable_rwo",
            workspace_storage_class_name="fugue-local-rwo",
            connect_timeout_s=1.0,
        )
        captured_body: dict[str, object] = {}

        def fake_request_json_sync(patched_cfg, method, path, **kwargs):
            self.assertIs(patched_cfg, cfg)
            self.assertEqual(method, "POST")
            self.assertEqual(path, "/v1/apps/import-image")
            captured_body.update(kwargs["body"])
            return {"app": {"id": "app_session"}}

        with (
            mock.patch.object(
                argus_app,
                "_fugue_resolve_runtime_image_source_sync",
                return_value=argus_app.FugueRuntimeImageResolution(
                    image_ref="registry.invalid/runtime@sha256:available",
                    source="runtime_compose_service",
                    runtime_app_id="app_template",
                    runtime_app_name="runtime",
                ),
            ),
            mock.patch.object(
                argus_app,
                "_fugue_preflight_runtime_image_sync",
                return_value=argus_app.FugueRuntimeImageResolution(
                    image_ref="registry.invalid/runtime@sha256:available",
                    source="runtime_compose_service",
                    runtime_app_id="app_template",
                    runtime_app_name="runtime",
                ),
            ),
            mock.patch.object(argus_app, "_fugue_request_json_sync", side_effect=fake_request_json_sync),
        ):
            app_data = argus_app._fugue_create_session_app_sync(cfg, "3416ab8781ab")

        self.assertEqual(app_data["id"], "app_session")
        persistent_storage = captured_body["persistent_storage"]
        self.assertIsInstance(persistent_storage, dict)
        self.assertEqual(persistent_storage["mode"], "movable_rwo")
        self.assertEqual(persistent_storage["storage_class_name"], "fugue-local-rwo")
        self.assertNotIn("shared_sub_path", persistent_storage)

    def test_fugue_create_session_posts_runtime_network_policy(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            gateway_compose_service="gateway",
            runtime_compose_service="runtime",
            runtime_network_policy="required",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        captured_body: dict[str, object] = {}

        def fake_request_json_sync(patched_cfg, method, path, **kwargs):
            self.assertIs(patched_cfg, cfg)
            captured_body.update(kwargs["body"])
            return {"app": {"id": "app_session"}}

        with (
            mock.patch.object(
                argus_app,
                "_fugue_resolve_runtime_image_source_sync",
                return_value=argus_app.FugueRuntimeImageResolution(
                    image_ref="registry.invalid/runtime@sha256:available",
                    source="runtime_compose_service",
                    runtime_app_id="app_template",
                    runtime_app_name="runtime",
                ),
            ),
            mock.patch.object(
                argus_app,
                "_fugue_preflight_runtime_image_sync",
                return_value=argus_app.FugueRuntimeImageResolution(
                    image_ref="registry.invalid/runtime@sha256:available",
                    source="runtime_compose_service",
                    runtime_app_id="app_template",
                    runtime_app_name="runtime",
                ),
            ),
            mock.patch.object(
                argus_app,
                "_fugue_find_app_by_compose_service_sync",
                return_value={"id": "app_gateway"},
            ) as find_gateway,
            mock.patch.object(argus_app, "_fugue_request_json_sync", side_effect=fake_request_json_sync),
        ):
            app_data = argus_app._fugue_create_session_app_sync(cfg, "3416ab8781ab")

        self.assertEqual(app_data["id"], "app_session")
        find_gateway.assert_called_once_with(cfg, "gateway")
        network_policy = captured_body["network_policy"]
        self.assertIsInstance(network_policy, dict)
        self.assertEqual(network_policy["egress"]["mode"], "restricted")
        self.assertTrue(network_policy["egress"]["allow_dns"])
        self.assertTrue(network_policy["egress"]["allow_public_internet"])
        self.assertEqual(network_policy["egress"]["allow_apps"], [{"app_id": "app_gateway", "ports": [8080]}])
        self.assertEqual(network_policy["ingress"]["allow_apps"], [{"app_id": "app_gateway", "ports": [7777]}])

    def test_fugue_create_session_rebuilds_missing_runtime_image_before_import(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_compose_service="runtime",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        initial_resolution = argus_app.FugueRuntimeImageResolution(
            image_ref="registry.invalid/runtime@sha256:missing",
            source="runtime_compose_service",
            runtime_app_id="app_template",
            runtime_app_name="runtime",
        )
        rebuilt_resolution = argus_app.FugueRuntimeImageResolution(
            image_ref="registry.invalid/runtime@sha256:available",
            source="runtime_compose_service",
            runtime_app_id="app_template",
            runtime_app_name="runtime",
        )
        captured_body: dict[str, object] = {}

        def fake_request_json_sync(patched_cfg, method, path, **kwargs):
            self.assertIs(patched_cfg, cfg)
            self.assertEqual(method, "POST")
            self.assertEqual(path, "/v1/apps/import-image")
            captured_body.update(kwargs["body"])
            return {"app": {"id": "app_session"}}

        with (
            mock.patch.object(argus_app, "_fugue_resolve_runtime_image_source_sync", return_value=initial_resolution),
            mock.patch.object(
                argus_app,
                "_fugue_preflight_runtime_image_sync",
                side_effect=argus_app.FugueRuntimeImageMissingError(
                    "configured runtime image digest is missing: registry.invalid/runtime@sha256:missing",
                    image_ref=initial_resolution.image_ref,
                    runtime_app_id=initial_resolution.runtime_app_id,
                ),
            ),
            mock.patch.object(
                argus_app,
                "_fugue_rebuild_runtime_app_sync",
                return_value=rebuilt_resolution,
            ) as rebuild,
            mock.patch.object(argus_app, "_fugue_request_json_sync", side_effect=fake_request_json_sync),
        ):
            app_data = argus_app._fugue_create_session_app_sync(cfg, "3416ab8781ab")

        self.assertEqual(app_data["id"], "app_session")
        rebuild.assert_called_once()
        self.assertEqual(captured_body["image_ref"], rebuilt_resolution.image_ref)

    def test_fugue_runtime_image_from_app_prefers_current_spec_image(self) -> None:
        app_data = {
            "id": "app_template",
            "name": "runtime",
            "source": {"resolved_image_ref": "registry.invalid/runtime@sha256:old"},
            "spec": {"image": "registry.invalid/runtime@sha256:new"},
        }
        self.assertEqual(
            argus_app._fugue_runtime_image_from_app(app_data),
            "registry.invalid/runtime@sha256:new",
        )

    def test_fugue_preflight_uses_template_inventory(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_compose_service="runtime",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        app_data = {
            "id": "app_template",
            "name": "runtime",
            "project_id": "project_123",
            "source": {"compose_service": "runtime", "resolved_image_ref": "registry.invalid/runtime@sha256:old"},
            "spec": {"image": "registry.invalid/runtime@sha256:new"},
            "status": {"phase": "deployed", "last_operation_id": "op_template"},
        }
        inventory = {
            "app_id": "app_template",
            "registry_configured": True,
            "versions": [
                {
                    "image_ref": "registry.invalid/runtime@sha256:new",
                    "runtime_image_ref": "registry.invalid/runtime@sha256:new",
                    "status": "available",
                    "current": True,
                }
            ],
        }

        with (
            mock.patch.object(argus_app, "_fugue_list_apps_sync", return_value=[app_data]),
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=app_data),
            mock.patch.object(argus_app, "_fugue_get_app_image_inventory_sync", return_value=inventory),
            mock.patch.object(argus_app, "_registry_manifest_exists_sync") as registry_check,
        ):
            resolution = argus_app._fugue_preflight_runtime_image_sync(cfg)

        self.assertEqual(resolution.image_ref, "registry.invalid/runtime@sha256:new")
        self.assertEqual(resolution.source, "runtime_compose_service")
        self.assertEqual(resolution.runtime_app_id, "app_template")
        registry_check.assert_not_called()

    def test_fugue_preflight_uses_distributed_inventory_without_a_central_registry(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        image_ref = "registry.fugue.internal:5000/runtime:git-abc123"
        resolution = argus_app.FugueRuntimeImageResolution(
            image_ref=image_ref,
            source="runtime_app_id",
            runtime_app_id="app_template",
            runtime_phase="deployed",
        )
        inventory = {
            "registry_configured": False,
            "versions": [{"runtime_image_ref": image_ref, "status": "available", "current": True}],
        }

        with (
            mock.patch.object(argus_app, "_fugue_get_app_image_inventory_sync", return_value=inventory),
            mock.patch.object(argus_app, "_registry_manifest_exists_sync") as registry_check,
        ):
            self.assertEqual(argus_app._fugue_preflight_runtime_image_sync(cfg, resolution), resolution)
        registry_check.assert_not_called()

    def test_fugue_preflight_missing_inventory_image_is_clear(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_compose_service="runtime",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        app_data = {
            "id": "app_template",
            "name": "runtime",
            "project_id": "project_123",
            "source": {"compose_service": "runtime"},
            "spec": {"image": "registry.invalid/runtime@sha256:missing"},
        }
        inventory = {
            "app_id": "app_template",
            "registry_configured": True,
            "versions": [
                {
                    "image_ref": "registry.invalid/runtime@sha256:missing",
                    "runtime_image_ref": "registry.invalid/runtime@sha256:missing",
                    "status": "missing",
                    "current": True,
                }
            ],
        }

        with (
            mock.patch.object(argus_app, "_fugue_list_apps_sync", return_value=[app_data]),
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=app_data),
            mock.patch.object(argus_app, "_fugue_get_app_image_inventory_sync", return_value=inventory),
            mock.patch.object(argus_app, "_registry_manifest_exists_sync", return_value=False) as registry_check,
        ):
            with self.assertRaisesRegex(argus_app.FugueRuntimeImageMissingError, "configured runtime image digest is missing"):
                argus_app._fugue_preflight_runtime_image_sync(cfg)
        registry_check.assert_called_once_with("registry.invalid/runtime@sha256:missing", timeout_s=1.0)

    def test_fugue_preflight_trusts_deployed_template_when_inventory_is_stale(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_compose_service="runtime",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        app_data = {
            "id": "app_template",
            "name": "runtime",
            "project_id": "project_123",
            "source": {"compose_service": "runtime"},
            "spec": {"image": "registry.fugue.internal:5000/runtime:git-abc123"},
            "status": {"phase": "deployed", "last_message": "deployment ready (1/1 replicas)"},
        }
        inventory = {
            "app_id": "app_template",
            "registry_configured": True,
            "versions": [
                {
                    "image_ref": "registry.fugue.internal:5000/runtime:git-abc123",
                    "runtime_image_ref": "registry.fugue.internal:5000/runtime:git-abc123",
                    "status": "missing",
                    "current": True,
                }
            ],
        }

        with (
            mock.patch.object(argus_app, "_fugue_list_apps_sync", return_value=[app_data]),
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=app_data),
            mock.patch.object(argus_app, "_fugue_get_app_image_inventory_sync", return_value=inventory),
            mock.patch.object(argus_app, "_registry_manifest_exists_sync") as registry_check,
        ):
            resolution = argus_app._fugue_preflight_runtime_image_sync(cfg)

        self.assertEqual(resolution.image_ref, "registry.fugue.internal:5000/runtime:git-abc123")
        self.assertEqual(resolution.runtime_phase, "deployed")
        registry_check.assert_not_called()

    def test_fugue_preflight_rebuilds_deployed_template_when_managed_registry_is_unavailable(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_compose_service="runtime",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        app_data = {
            "id": "app_template",
            "name": "runtime",
            "project_id": "project_123",
            "source": {"compose_service": "runtime"},
            "spec": {"image": "registry.fugue.internal:5000/runtime:git-abc123"},
            "status": {"phase": "deployed", "last_message": "deployment ready (1/1 replicas)"},
        }
        inventory = {
            "app_id": "app_template",
            "registry_configured": False,
            "versions": [],
        }

        with (
            mock.patch.object(argus_app, "_fugue_list_apps_sync", return_value=[app_data]),
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=app_data),
            mock.patch.object(argus_app, "_fugue_get_app_image_inventory_sync", return_value=inventory),
            mock.patch.object(argus_app, "_registry_manifest_exists_sync") as registry_check,
        ):
            with self.assertRaisesRegex(
                argus_app.FugueRuntimeImageMissingError,
                "managed registry is unavailable",
            ) as cm:
                argus_app._fugue_preflight_runtime_image_sync(cfg)

        self.assertEqual(cm.exception.runtime_app_id, "app_template")
        registry_check.assert_not_called()

    def test_fugue_preflight_falls_back_to_registry_when_inventory_forbidden(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_compose_service="runtime",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        app_data = {
            "id": "app_template",
            "name": "runtime",
            "project_id": "project_123",
            "source": {
                "compose_service": "runtime",
                "resolved_image_ref": "fugue-registry.svc.cluster.local:5000/runtime:git-abc123",
            },
            "spec": {"image": "registry.fugue.internal:5000/runtime@sha256:available"},
        }

        def fake_registry_check(image_ref: str, *, timeout_s: float) -> bool:
            if image_ref.startswith("registry.fugue.internal:"):
                raise RuntimeError("registry manifest check failed: name or service not known")
            return image_ref == "fugue-registry.svc.cluster.local:5000/runtime:git-abc123"

        with (
            mock.patch.object(argus_app, "_fugue_list_apps_sync", return_value=[app_data]),
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=app_data),
            mock.patch.object(
                argus_app,
                "_fugue_get_app_image_inventory_sync",
                side_effect=RuntimeError("Fugue API GET /v1/apps/app_template/images failed with 403"),
            ),
            mock.patch.object(argus_app, "_registry_manifest_exists_sync", side_effect=fake_registry_check) as registry_check,
        ):
            resolution = argus_app._fugue_preflight_runtime_image_sync(cfg)

        self.assertEqual(resolution.image_ref, "registry.fugue.internal:5000/runtime@sha256:available")
        self.assertEqual(resolution.registry_check_ref, "fugue-registry.svc.cluster.local:5000/runtime:git-abc123")
        self.assertEqual(registry_check.call_count, 2)

    def test_fugue_create_session_does_not_post_when_image_preflight_fails(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            image="registry.invalid/runtime@sha256:missing",
            runtime_image_mode="static",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        resolution = argus_app.FugueRuntimeImageResolution(
            image_ref="registry.invalid/runtime@sha256:missing",
            source="static",
        )
        err = argus_app.FugueRuntimeImageMissingError(
            "configured runtime image digest is missing: registry.invalid/runtime@sha256:missing",
            image_ref=resolution.image_ref,
        )

        with (
            mock.patch.object(
                argus_app,
                "_fugue_resolve_runtime_image_source_sync",
                return_value=resolution,
            ),
            mock.patch.object(argus_app, "_fugue_preflight_runtime_image_sync", side_effect=err),
            mock.patch.object(argus_app, "_fugue_request_json_sync") as request_mock,
        ):
            with self.assertRaises(argus_app.FugueRuntimeImageMissingError):
                argus_app._fugue_create_session_app_sync(cfg, "3416ab8781ab")

        request_mock.assert_not_called()

    def test_fugue_session_record_exposes_runtime_debug_fields(self) -> None:
        record = argus_app._fugue_session_record_from_app(
            "3416ab8781ab",
            {
                "id": "app_123",
                "name": "argus-session-3416ab8781ab",
                "source": {"resolved_image_ref": "registry.invalid/runtime@sha256:old"},
                "spec": {"image": "registry.invalid/runtime@sha256:new"},
                "status": {
                    "phase": "failed",
                    "last_message": "MANIFEST_UNKNOWN: manifest unknown",
                    "last_operation_id": "op_123",
                },
            },
        )
        self.assertEqual(record["runtimeAppId"], "app_123")
        self.assertEqual(record["imageRef"], "registry.invalid/runtime@sha256:new")
        self.assertEqual(record["lastMessage"], "MANIFEST_UNKNOWN: manifest unknown")
        self.assertEqual(record["operationId"], "op_123")

    def test_runtime_provision_close_reason_classifies_missing_digest(self) -> None:
        err = argus_app.FugueRuntimeImageMissingError("configured runtime image digest is missing")
        self.assertEqual(argus_app._runtime_provision_ws_close_reason(err), "Runtime image digest missing")

    def test_fugue_workspace_tree_recursive_uses_depth_one_calls(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        calls: list[tuple[str, int]] = []
        tree_entries = {
            "skills": [
                {"kind": "directory", "path": "/workspace/skills/code-review"},
                {"kind": "file", "path": "/workspace/skills/README.md"},
            ],
            "skills/code-review": [
                {"kind": "file", "path": "/workspace/skills/code-review/SKILL.md"},
                {"kind": "directory", "path": "/workspace/skills/code-review/references"},
            ],
            "skills/code-review/references": [
                {"kind": "file", "path": "/workspace/skills/code-review/references/checklist.md"},
            ],
        }

        def fake_list_workspace_tree_sync(patched_cfg, session_id, relative_path, *, depth, app_data):
            self.assertIs(patched_cfg, cfg)
            self.assertEqual(session_id, "3416ab8781ab")
            calls.append((relative_path, depth))
            return tree_entries.get(relative_path, [])

        with mock.patch.object(argus_app, "_fugue_list_workspace_tree_sync", side_effect=fake_list_workspace_tree_sync):
            entries = argus_app._fugue_list_workspace_tree_recursive_sync(
                cfg,
                "3416ab8781ab",
                "skills",
                max_depth=3,
            )

        self.assertEqual(calls, [("skills", 1), ("skills/code-review", 1), ("skills/code-review/references", 1)])
        self.assertEqual([entry["path"] for entry in entries], [
            "/workspace/skills/code-review",
            "/workspace/skills/README.md",
            "/workspace/skills/code-review/SKILL.md",
            "/workspace/skills/code-review/references",
            "/workspace/skills/code-review/references/checklist.md",
        ])

    def test_fugue_workspace_tree_recursive_rejects_absolute_paths_outside_workspace(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )

        with mock.patch.object(
            argus_app,
            "_fugue_list_workspace_tree_sync",
            return_value=[{"kind": "directory", "path": "/tmp/not-workspace"}],
        ) as list_tree:
            entries = argus_app._fugue_list_workspace_tree_recursive_sync(
                cfg,
                "3416ab8781ab",
                "skills",
                max_depth=3,
            )

        self.assertEqual(entries, [{"kind": "directory", "path": "/tmp/not-workspace"}])
        list_tree.assert_called_once_with(cfg, "3416ab8781ab", "skills", depth=1, app_data=None)

    def test_fugue_pull_workspace_snapshot_archives_root_tree(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        tree_entries = {
            "": [
                {"kind": "directory", "path": "/workspace/memory"},
                {"kind": "file", "path": "/workspace/AGENTS.md"},
            ],
            "memory": [
                {"kind": "file", "path": "/workspace/memory/2026-06-13.md"},
            ],
        }

        def fake_list_workspace_tree_sync(patched_cfg, session_id, relative_path, *, depth, app_data):
            self.assertIs(patched_cfg, cfg)
            self.assertEqual(session_id, "3416ab8781ab")
            self.assertEqual(app_data, {"id": "app_archive"})
            self.assertEqual(depth, 1)
            return tree_entries.get(relative_path, [])

        def fake_read_workspace_file_result_sync(patched_cfg, session_id, relative_path, *, max_bytes, app_data):
            self.assertIs(patched_cfg, cfg)
            self.assertEqual(session_id, "3416ab8781ab")
            self.assertEqual(app_data, {"id": "app_archive"})
            self.assertGreaterEqual(max_bytes, 1)
            return f"{relative_path}\n".encode("utf-8"), False

        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            with (
                mock.patch.object(argus_app, "_fugue_list_workspace_tree_sync", side_effect=fake_list_workspace_tree_sync),
                mock.patch.object(argus_app, "_fugue_read_workspace_file_result_sync", side_effect=fake_read_workspace_file_result_sync),
            ):
                pulled = argus_app._fugue_pull_workspace_snapshot_sync(cfg, "3416ab8781ab", root, app_data={"id": "app_archive"})

            self.assertEqual(pulled, 2)
            self.assertEqual((root / "AGENTS.md").read_text(encoding="utf-8"), "AGENTS.md\n")
            self.assertEqual((root / "memory" / "2026-06-13.md").read_text(encoding="utf-8"), "memory/2026-06-13.md\n")


class FugueHeartbeatTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.file = root / argus_app.HEARTBEAT_FILENAME
        self.file.write_text("- [ ] cached task", encoding="utf-8")
        self.manager = mock.Mock(spec=argus_app.AutomationManager)
        self.manager._workspace_root_for_session.return_value = root
        self.app = {"id": "app-test", "status": {"phase": "deployed"}}
        self.cfg = mock.Mock(workspace_mount_path="/workspace")
        for name, value in (
            ("_session_uses_remote_workspace", False),
            ("_fugue_workspace_enabled", True),
            ("_session_runtime_unrecoverable", False),
            ("_fugue_cfg", self.cfg),
            ("_fugue_find_session_app_sync", self.app),
        ):
            self.enterContext(mock.patch.object(argus_app, name, return_value=value))
        self.request = self.enterContext(mock.patch.object(argus_app, "_fugue_request_json_sync"))
        self.error = self.enterContext(mock.patch.object(argus_app.log, "exception"))

    async def check_heartbeat(self) -> bool:
        return await argus_app.AutomationManager._heartbeat_has_actionable_content(self.manager, "session-test")

    async def test_disabled_runtime_ignores_cached_tasks_until_resumed(self) -> None:
        self.app["status"]["phase"] = "disabled"
        self.assertFalse(await self.check_heartbeat())
        self.request.assert_not_called()
        self.assertEqual(self.file.read_text(encoding="utf-8"), "- [ ] cached task")

        self.app["status"]["phase"] = "deployed"
        self.request.return_value = {"content": "- [ ] live task"}
        self.assertTrue(await self.check_heartbeat())
        self.request.assert_called_once()
        self.assertEqual(self.file.read_text(encoding="utf-8"), "- [ ] live task")
        self.error.assert_not_called()

    async def test_pod_stops_after_lookup(self) -> None:
        self.request.side_effect = argus_app.FugueAPIStatusError(409, "app has no running pod for filesystem access")
        self.assertFalse(await self.check_heartbeat())
        self.error.assert_not_called()

    def test_workspace_reads_distinguish_offline_conflicts_and_missing_files(self) -> None:
        def read():
            return argus_app._fugue_read_workspace_file_result_sync(self.cfg, "session-test", "test.md", max_bytes=128)

        self.request.side_effect = argus_app.FugueAPIStatusError(404, "file missing")
        self.assertEqual(read(), (None, False))
        self.request.side_effect = argus_app.FugueAPIStatusError(409, "unrelated conflict")
        with self.assertRaisesRegex(argus_app.FugueAPIStatusError, "unrelated conflict"):
            read()
        self.app["status"]["phase"] = "disabled"
        with self.assertRaises(argus_app.FugueWorkspaceOfflineError):
            read()


class RuntimeSessionProvisioningTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.patchers = [
            mock.patch.object(argus_app.app.state, "sessions_lock", asyncio.Lock(), create=True),
            mock.patch.object(argus_app.app.state, "sessions", {}, create=True),
            mock.patch.object(argus_app.app.state, "session_provision_locks", {}, create=True),
        ]
        for patcher in self.patchers:
            patcher.start()

    async def asyncTearDown(self) -> None:
        for patcher in reversed(self.patchers):
            patcher.stop()
        self.tmpdir.cleanup()

    async def test_fugue_provisioning_serializes_same_session(self) -> None:
        session_id = "3416ab8781ab"
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        provision_started = threading.Event()
        release_provision = threading.Event()
        create_calls = 0

        def fake_find_or_create_session_app_sync(patched_cfg, patched_session_id, allow_create):
            nonlocal create_calls
            self.assertIs(patched_cfg, cfg)
            self.assertEqual(patched_session_id, session_id)
            self.assertTrue(allow_create)
            create_calls += 1
            provision_started.set()
            self.assertTrue(release_provision.wait(timeout=2.0))
            return "app_123", True

        async def fake_wait_for_tcp(host: str, port: int, timeout_s: float):
            self.assertEqual(host, "fugue.internal")
            self.assertEqual(port, 7777)
            self.assertEqual(timeout_s, cfg.connect_timeout_s)
            return asyncio.StreamReader(), DummyWriter()

        async def fake_activate_live_session(live):
            async with argus_app.app.state.sessions_lock:
                argus_app.app.state.sessions[live.session_id] = live
            return live

        with (
            mock.patch.object(argus_app, "_fugue_cfg", return_value=cfg),
            mock.patch.object(argus_app, "_resolve_workspace_host_path_for_session", return_value=None),
            mock.patch.object(argus_app, "_derive_default_workspace_host_path_for_session", return_value=self.tmpdir.name),
            mock.patch.object(argus_app, "_fugue_find_or_create_session_app_sync", side_effect=fake_find_or_create_session_app_sync),
            mock.patch.object(
                argus_app,
                "_fugue_wait_for_app_ready_sync",
                return_value={"id": "app_123", "internal_service": {"host": "fugue.internal", "port": 7777}},
            ),
            mock.patch.object(argus_app, "_fugue_push_workspace_snapshot_sync", return_value=None) as push_snapshot,
            mock.patch.object(argus_app, "_wait_for_tcp", side_effect=fake_wait_for_tcp),
            mock.patch.object(argus_app, "_activate_live_session", side_effect=fake_activate_live_session),
            mock.patch.object(argus_app, "_sync_remote_workspace_templates", new=mock.AsyncMock()),
        ):
            first_task = asyncio.create_task(argus_app._ensure_live_fugue_session(session_id, allow_create=True))
            self.assertTrue(await asyncio.to_thread(provision_started.wait, 2.0))

            second_task = asyncio.create_task(argus_app._ensure_live_fugue_session(session_id, allow_create=True))
            await asyncio.sleep(0.05)

            self.assertEqual(create_calls, 1)
            self.assertFalse(second_task.done())

            release_provision.set()
            (first_live, first_created), (second_live, second_created) = await asyncio.gather(first_task, second_task)

        self.assertEqual(create_calls, 1)
        self.assertTrue(first_created)
        self.assertFalse(second_created)
        self.assertIs(first_live, second_live)
        self.assertEqual(first_live.runtime_id, "app_123")
        push_snapshot.assert_called_once()

    async def test_canceled_fugue_import_keeps_the_provision_lock_until_it_finishes(self) -> None:
        sid = "3416ab8781ab"
        import_started = threading.Event()
        finish_import = threading.Event()
        cfg = mock.Mock()

        def import_app(*args):
            import_started.set()
            self.assertTrue(finish_import.wait(timeout=2))
            return "app_123", True

        with (
            mock.patch.object(argus_app, "_fugue_cfg", return_value=cfg),
            mock.patch.object(argus_app, "_resolve_workspace_mirror_root_for_session", return_value=pathlib.Path(self.tmpdir.name)),
            mock.patch.object(argus_app, "_fugue_find_or_create_session_app_sync", side_effect=import_app),
        ):
            provision = asyncio.create_task(argus_app._ensure_live_fugue_session(sid, allow_create=True))
            try:
                self.assertTrue(await asyncio.to_thread(import_started.wait, 2))
                lock = await argus_app._session_provision_lock(sid)
                provision.cancel()
                await asyncio.sleep(0)
                self.assertTrue(lock.locked())
            finally:
                finish_import.set()
                with self.assertRaises(asyncio.CancelledError):
                    await provision
            self.assertFalse(lock.locked())

    async def test_fugue_created_session_restores_workspace_snapshot_before_connect(self) -> None:
        session_id = "3416ab8781ab"
        workspace_root = pathlib.Path(self.tmpdir.name)
        (workspace_root / "memory").mkdir()
        (workspace_root / "memory" / "note.md").write_text("remember this\n", encoding="utf-8")
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        events: list[str] = []

        def fake_push_workspace_snapshot_sync(patched_cfg, patched_session_id, patched_root):
            self.assertIs(patched_cfg, cfg)
            self.assertEqual(patched_session_id, session_id)
            self.assertEqual(pathlib.Path(patched_root), workspace_root)
            self.assertTrue((pathlib.Path(patched_root) / "memory" / "note.md").is_file())
            events.append("push")

        async def fake_wait_for_tcp(host: str, port: int, timeout_s: float):
            self.assertEqual(host, "fugue.internal")
            self.assertEqual(port, 7777)
            events.append("connect")
            return asyncio.StreamReader(), DummyWriter()

        async def fake_activate_live_session(live):
            async with argus_app.app.state.sessions_lock:
                argus_app.app.state.sessions[live.session_id] = live
            return live

        with (
            mock.patch.object(argus_app, "_fugue_cfg", return_value=cfg),
            mock.patch.object(argus_app, "_resolve_workspace_host_path_for_session", return_value=str(workspace_root)),
            mock.patch.object(
                argus_app,
                "_fugue_find_or_create_session_app_sync",
                return_value=("app_123", True),
            ),
            mock.patch.object(
                argus_app,
                "_fugue_wait_for_app_ready_sync",
                return_value={"id": "app_123", "internal_service": {"host": "fugue.internal", "port": 7777}},
            ),
            mock.patch.object(argus_app, "_fugue_push_workspace_snapshot_sync", side_effect=fake_push_workspace_snapshot_sync),
            mock.patch.object(argus_app, "_wait_for_tcp", side_effect=fake_wait_for_tcp),
            mock.patch.object(argus_app, "_activate_live_session", side_effect=fake_activate_live_session),
            mock.patch.object(argus_app, "_sync_remote_workspace_templates", new=mock.AsyncMock()),
        ):
            live, created = await argus_app._ensure_live_fugue_session(session_id, allow_create=True)

        self.assertTrue(created)
        self.assertEqual(live.runtime_id, "app_123")
        self.assertEqual(events, ["push", "connect"])

    async def test_fugue_session_discovery_handles_suffixed_app_names(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        apps = [
            {
                "id": "app_123",
                "project_id": "project_123",
                "name": "argus-session-3416ab8781ab-meadow",
                "status": {"phase": "deployed"},
                "updated_at": "2026-04-23T05:24:55Z",
            },
            {
                "id": "app_other",
                "project_id": "project_123",
                "name": "argus-session-1234567890ab-river",
                "status": {"phase": "failed"},
                "updated_at": "2026-04-23T05:20:00Z",
            },
        ]
        delete_calls: list[tuple[str, str, dict[str, str] | None]] = []
        archive_calls: list[tuple[str, pathlib.Path, str]] = []

        def fake_request_json_sync(patched_cfg, method, path, **kwargs):
            self.assertIs(patched_cfg, cfg)
            delete_calls.append((method, path, kwargs.get("params")))
            return {}

        with (
            mock.patch.object(argus_app, "_fugue_cfg", return_value=cfg),
            mock.patch.object(argus_app, "_fugue_list_apps_sync", return_value=apps),
            mock.patch.object(argus_app, "_fugue_request_json_sync", side_effect=fake_request_json_sync),
            mock.patch.object(argus_app, "_resolve_workspace_mirror_root_for_session", return_value=pathlib.Path(self.tmpdir.name)),
            mock.patch.object(
                argus_app,
                "_fugue_pull_workspace_snapshot_sync",
                side_effect=lambda patched_cfg, patched_session_id, root, *, app_data: archive_calls.append(
                    (patched_session_id, pathlib.Path(root), app_data["id"])
                ) or 2,
            ),
        ):
            listed = argus_app._fugue_list_argus_sessions_sync()
            found = argus_app._fugue_find_session_app_sync(cfg, "3416ab8781ab")
            deleted = argus_app._fugue_delete_session_sync("3416ab8781ab", True)

        self.assertEqual(len(listed), 2)
        self.assertEqual(listed[0]["sessionId"], "1234567890ab")
        self.assertEqual(listed[1]["sessionId"], "3416ab8781ab")
        self.assertIsNotNone(found)
        self.assertEqual(found["id"], "app_123")
        self.assertTrue(deleted)
        self.assertEqual(archive_calls, [("3416ab8781ab", pathlib.Path(self.tmpdir.name), "app_123")])
        self.assertEqual(delete_calls, [("DELETE", "/v1/apps/app_123", {"force": "true"})])

    async def test_archive_running_workspace_reads_only_regular_files_without_provisioning(self) -> None:
        sid = "3416ab8781ab"
        root = pathlib.Path(self.tmpdir.name)
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid", token="token", project_id="project", runtime_id="runtime",
            gateway_internal_host="gateway.internal",
        )
        app = {"id": "app_123", "project_id": "project", "name": f"argus-session-{sid}", "status": {"phase": "deployed"}}
        live = mock.Mock(workspace_runtime_path="/workspace")
        paths = []
        (root / "dir").mkdir()
        (root / "dir" / "data.tmp").write_bytes(b"keep")

        async def rpc(runtime, method, params):
            self.assertIs(runtime, live)
            path = params["path"]
            paths.append((method, path))
            if method == "fs/readDirectory":
                names = ["dir", "link", "large", "../outside", "/tmp/other"] if path == "/workspace" else ["empty", "data"]
                return {"entries": [{"fileName": name} for name in names]}
            if method == "fs/getMetadata":
                return {"isSymlink": path.endswith("link"), "isFile": not path.endswith("dir"),
                        "isDirectory": path.endswith("dir"), "sizeBytes": 11000000 if path.endswith("large") else 0}
            self.assertEqual(method, "fs/readFile")
            return {"dataBase64": "" if path.endswith("empty") else "aGVsbG8="}

        with (
            mock.patch.object(argus_app, "_resolve_workspace_mirror_root_for_session", return_value=root),
            mock.patch.object(argus_app, "_fugue_cfg", return_value=cfg),
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=app),
            mock.patch.object(argus_app, "_connect_fugue_runtime", return_value=live) as connect,
            mock.patch.object(argus_app, "_fugue_find_or_create_session_app_sync") as provision,
            mock.patch.object(argus_app, "_live_session_rpc", side_effect=rpc),
        ):
            self.assertTrue(await argus_app._try_archive_running_fugue_workspace(sid, "app_123"))
            provision.assert_not_called()
            connect.assert_awaited_once_with(cfg, sid, app)
        self.assertEqual((root / "dir" / "empty").read_bytes(), b"")
        self.assertEqual((root / "dir" / "data").read_bytes(), b"hello")
        self.assertEqual((root / "dir" / "data.tmp").read_bytes(), b"keep")
        self.assertEqual([path for method, path in paths if method == "fs/readFile"],
                         ["/workspace/dir/empty", "/workspace/dir/data"])
        self.assertTrue(all(path.startswith("/workspace") and ".." not in path for _, path in paths))

    async def test_archive_limits_parallel_reads_and_waits_for_writers_before_fallback(self) -> None:
        root = pathlib.Path(self.tmpdir.name)
        live = mock.Mock(workspace_runtime_path="/workspace")
        peak, active, big, max_big = 0, 0, 0, 0
        progress = []

        async def rpc(runtime, method, params):
            nonlocal peak, active, big, max_big
            if method == "fs/readDirectory":
                return {"entries": [{"fileName": str(i)} for i in range(17)]}
            index = int(pathlib.Path(params["path"]).name)
            if method == "fs/getMetadata":
                meta = {"isSymlink": False, "isFile": True}
                if index % 2:
                    meta["sizeBytes"] = 1
                return meta
            self.assertEqual(method, "fs/readFile")
            active += 1
            if index % 2 == 0:
                big += 1
                max_big = max(max_big, big)
            peak = max(peak, active)
            try:
                await asyncio.sleep(0.002)
                return {"dataBase64": "YQ=="}
            finally:
                active -= 1
                if index % 2 == 0:
                    big -= 1

        with mock.patch.object(argus_app, "_live_session_rpc", side_effect=rpc):
            pulled = await argus_app._archive_runtime_workspace(live, root, on_progress=progress.append)
            self.assertEqual(pulled, 17)
            self.assertEqual(progress, [8, 16, 17])
            self.assertGreater(peak, 1)
            self.assertLessEqual(peak, 8)
            self.assertEqual(max_big, 1)
            self.assertEqual(active, 0)
            self.assertEqual(len(list(root.iterdir())), 17)
            write = argus_app._atomic_write_bytes

            def fail_one(path, data):
                if path.name == "1":
                    raise OSError("write failed")
                return write(path, data)

            with mock.patch.object(argus_app, "_atomic_write_bytes", side_effect=fail_one):
                with self.assertRaisesRegex(OSError, "write failed"):
                    await argus_app._archive_runtime_workspace(live, root)
            self.assertEqual(active, 0)

    def test_fugue_cleanup_rejects_replacements_and_resumes_inflight_deletion(self) -> None:
        sid = "3416ab8781ab"
        with (
            mock.patch.object(argus_app, "_fugue_cfg") as cfg,
            mock.patch.object(argus_app, "_fugue_find_session_apps_sync", side_effect=[
                [{"id": "app_replacement"}],
                [{"id": "app_original", "status": {"phase": "deleting", "last_operation_id": "op_current"}}],
                [],
            ]),
            mock.patch.object(argus_app, "_fugue_wait_for_app_removal_sync") as wait,
            mock.patch.object(argus_app, "_fugue_request_json_sync") as request,
            mock.patch.object(argus_app, "_fugue_pull_workspace_snapshot_sync") as archive,
        ):
            with self.assertRaisesRegex(RuntimeError, "runtime changed"):
                argus_app._fugue_delete_session_sync(sid, True, wait_for_removal=True, expected_app_ids=("app_original",))
            for _ in range(2):
                argus_app._fugue_delete_session_sync(sid, True, wait_for_removal=True, expected_app_ids=("app_original",))
            request.assert_not_called()
            archive.assert_not_called()
            self.assertEqual(wait.call_args_list, [
                mock.call(cfg.return_value, "app_original", "op_current"),
                mock.call(cfg.return_value, "app_original", ""),
            ])

    def test_fugue_archive_failure_prevents_destructive_request_and_success_is_not_repeated(self) -> None:
        sid = "3416ab8781ab"
        with (
            mock.patch.object(argus_app, "_fugue_cfg"),
            mock.patch.object(argus_app, "_fugue_find_session_apps_sync", return_value=[{"id": "app_original"}]),
            mock.patch.object(argus_app, "_resolve_workspace_mirror_root_for_session", return_value=pathlib.Path(self.tmpdir.name)),
            mock.patch.object(argus_app, "_fugue_pull_workspace_snapshot_sync", side_effect=OSError("storage full")) as archive,
            mock.patch.object(argus_app, "_fugue_request_json_sync", return_value={"operation": {"id": "op_1"}}) as request,
            mock.patch.object(argus_app, "_fugue_wait_for_app_removal_sync") as wait,
        ):
            with self.assertRaisesRegex(OSError, "storage full"):
                argus_app._fugue_delete_session_sync(sid, True, wait_for_removal=True, expected_app_ids=("app_original",))
            request.assert_not_called()
            self.assertTrue(argus_app._fugue_delete_session_sync(
                sid, True, wait_for_removal=True, expected_app_ids=("app_original",), archived_app_id="app_original",
            ))
            archive.assert_called_once()
            request.assert_called_once()
            wait.assert_called_once()

    def test_fugue_removal_waits_for_the_app_to_disappear(self) -> None:
        cfg = mock.Mock()
        with (
            mock.patch.object(argus_app, "_fugue_cfg", return_value=cfg),
            mock.patch.object(argus_app, "_fugue_find_session_apps_sync", return_value=[{"id": "app_123"}]),
            mock.patch.object(argus_app, "_resolve_workspace_mirror_root_for_session", return_value=None),
            mock.patch.object(argus_app, "_fugue_request_json_sync", return_value={"operation": {"id": "op_123"}}),
            mock.patch.object(
                argus_app,
                "_fugue_get_app_sync",
                side_effect=[{"status": {"phase": "deleting"}}, argus_app.FugueAPIStatusError(404, "missing")],
            ) as get_app,
            mock.patch.object(argus_app, "_fugue_get_operation_sync", return_value={"status": "running"}),
            mock.patch.object(argus_app.time, "sleep"),
        ):
            self.assertTrue(argus_app._fugue_delete_session_sync("3416ab8781ab", True, wait_for_removal=True))
        self.assertEqual(get_app.call_count, 2)

    def test_fugue_removal_surfaces_a_failed_operation(self) -> None:
        with (
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value={"status": {"phase": "deployed"}}),
            mock.patch.object(
                argus_app, "_fugue_get_operation_sync", return_value={"status": "failed", "error_message": "storage busy"},
            ),
        ):
            with self.assertRaisesRegex(RuntimeError, "op_123 failed: storage busy"):
                argus_app._fugue_wait_for_app_removal_sync(mock.Mock(), "app_123", "op_123")

    async def test_fugue_wait_for_app_ready_surfaces_operation_failure(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        app_data = {
            "id": "app_123",
            "status": {
                "phase": "deploying",
                "last_message": "deployment progressing (0/1 ready replicas)",
                "last_operation_id": "op_123",
            },
        }
        operation_data = {
            "id": "op_123",
            "status": "failed",
            "error_message": "Unschedulable: 0/5 nodes are available",
        }

        with (
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=app_data),
            mock.patch.object(argus_app, "_fugue_get_operation_sync", return_value=operation_data),
        ):
            with self.assertRaisesRegex(RuntimeError, "Unschedulable: 0/5 nodes are available"):
                argus_app._fugue_wait_for_app_ready_sync(cfg, "app_123")

    async def test_fugue_wait_for_app_ready_prefers_current_ready_state(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=1.0,
        )
        app_data = {
            "id": "app_123",
            "status": {
                "phase": "deployed",
                "last_message": "deployment finished",
                "last_operation_id": "op_old",
            },
            "internal_service": {"host": "runtime.internal", "port": 7777},
        }

        with mock.patch.object(argus_app, "_fugue_get_operation_sync") as get_operation:
            with mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=app_data):
                ready = argus_app._fugue_wait_for_app_ready_sync(cfg, "app_123")

        self.assertEqual(ready, app_data)
        get_operation.assert_not_called()

    async def test_fugue_wait_uses_current_embedded_failure_without_operation_permission(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid", token="workload-token", project_id="project_test",
            runtime_id="runtime_test", gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve", connect_timeout_s=1.0,
        )
        blocked = {
            "id": "app_test",
            "status": {
                "phase": "deploying", "last_operation_id": "op_failed",
                "last_failed_operation": {
                    "id": "op_failed", "completed_at": "2026-01-01T00:00:00Z",
                    "error_message": "Unschedulable: 1 node(s) did not have enough free storage",
                },
            },
        }
        with (
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=blocked),
            mock.patch.object(argus_app, "_fugue_get_operation_sync", side_effect=RuntimeError("403")),
            mock.patch.object(argus_app.time, "time", side_effect=[0.0, 61.0]),
            mock.patch.object(argus_app.time, "sleep") as sleep,
        ):
            with self.assertRaisesRegex(RuntimeError, "did not have enough free storage"):
                argus_app._fugue_wait_for_app_ready_sync(cfg, "app_test")
        sleep.assert_not_called()

    async def test_fugue_wait_ignores_old_embedded_failure_during_new_deploy(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid", token="workload-token", project_id="project_test",
            runtime_id="runtime_test", gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve", connect_timeout_s=1.0,
        )
        pending = {"status": {"phase": "deploying", "last_operation_id": "op_new",
                   "last_failed_operation": {"id": "op_old", "error_message": "old failure"}}}
        ready = {"status": {"phase": "deployed"}, "internal_service": {"host": "runtime.internal", "port": 7777}}
        with (
            mock.patch.object(argus_app, "_fugue_get_app_sync", side_effect=[pending, ready]),
            mock.patch.object(argus_app, "_fugue_get_operation_sync", side_effect=RuntimeError("403")),
            mock.patch.object(argus_app.time, "sleep"),
        ):
            self.assertEqual(argus_app._fugue_wait_for_app_ready_sync(cfg, "app_test"), ready)

    async def test_fugue_wait_for_app_ready_timeout_includes_operation_context(self) -> None:
        cfg = argus_app.FugueProvisionConfig(
            base_url="https://fugue.invalid",
            token="token",
            project_id="project_123",
            runtime_id="runtime_123",
            gateway_internal_host="gateway.internal",
            runtime_cmd="codex serve",
            connect_timeout_s=10.0,
        )
        app_data = {
            "id": "app_123",
            "status": {
                "phase": "deploying",
                "last_message": "deployment progressing (0/1 ready replicas)",
                "last_operation_id": "op_123",
            },
        }
        operation_data = {
            "id": "op_123",
            "status": "running",
            "message": "still reconciling",
        }

        with (
            mock.patch.object(argus_app, "_fugue_get_app_sync", return_value=app_data),
            mock.patch.object(argus_app, "_fugue_get_operation_sync", return_value=operation_data),
            mock.patch.object(argus_app.time, "time", side_effect=[0.0, 61.0]),
        ):
            with self.assertRaisesRegex(
                TimeoutError,
                r"operation=op_123:running .*operationDetail=still reconciling",
            ):
                argus_app._fugue_wait_for_app_ready_sync(cfg, "app_123")


if __name__ == "__main__":
    unittest.main()
