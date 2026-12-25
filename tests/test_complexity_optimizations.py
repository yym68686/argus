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


class GatewayDefaults(unittest.TestCase):
    def test_default_is_enabled_when_env_is_unset(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            state = argus_app.SessionState()
        self.assertTrue(state.gateway_openai_default_enabled)
        self.assertEqual(state.gateway_openai_default_source, "default")

    def test_env_can_disable_the_default(self) -> None:
        with mock.patch.dict(os.environ, {"ARGUS_GATEWAY_OPENAI_DEFAULT_ENABLED": "false"}, clear=True):
            state = argus_app.SessionState()
        self.assertFalse(state.gateway_openai_default_enabled)
        self.assertEqual(state.gateway_openai_default_source, "env")

    def test_env_false_migrates_legacy_stored_gateway_default(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = argus_app.SessionStore(pathlib.Path(tmpdir) / "state.db")
            store._load()
            with store._connect() as conn:
                with conn:
                    conn.executemany(
                        "INSERT INTO automation_state_meta(key, value_text, updated_at_ms) VALUES (?, ?, ?)",
                        [
                            ("version", "13", 1),
                            ("gateway_openai_default_enabled", "true", 1),
                        ],
                    )
                with mock.patch.dict(os.environ, {"ARGUS_GATEWAY_OPENAI_DEFAULT_ENABLED": "false"}, clear=True):
                    state, _ = store._load()

        self.assertFalse(state.gateway_openai_default_enabled)
        self.assertEqual(state.gateway_openai_default_source, "env")

    def test_admin_gateway_default_survives_env_false(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = argus_app.SessionStore(pathlib.Path(tmpdir) / "state.db")
            store._load()
            with store._connect() as conn:
                with conn:
                    conn.executemany(
                        "INSERT INTO automation_state_meta(key, value_text, updated_at_ms) VALUES (?, ?, ?)",
                        [
                            ("version", "14", 1),
                            ("gateway_openai_default_enabled", "true", 1),
                            ("gateway_openai_default_source", "admin", 1),
                        ],
                    )
                with mock.patch.dict(os.environ, {"ARGUS_GATEWAY_OPENAI_DEFAULT_ENABLED": "false"}, clear=True):
                    state, _ = store._load()

        self.assertTrue(state.gateway_openai_default_enabled)
        self.assertEqual(state.gateway_openai_default_source, "admin")
