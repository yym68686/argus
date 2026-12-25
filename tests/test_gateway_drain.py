import importlib.util
import pathlib
import sys
import unittest
from types import SimpleNamespace
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    "argus_drain_app", pathlib.Path(__file__).resolve().parents[1] / "apps/api/app.py"
)
gateway = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = gateway
SPEC.loader.exec_module(gateway)


class GatewayDrainTests(unittest.IsolatedAsyncioTestCase):
    def test_inflight_work_holds_drain_after_disconnect(self):
        manager = gateway.SessionManager(mock.Mock())
        live = SimpleNamespace(
            pending_internal_requests={},
            pending_client_requests={},
            pending_server_requests={},
            active_threads={"thread"},
            pending_client_turn_starts={},
        )
        with mock.patch.object(gateway.app.state, "sessions", {"sid": live}, create=True):
            self.assertTrue(manager._has_drain_work())
            live.active_threads.clear()
            self.assertFalse(manager._has_drain_work())
            live.pending_client_turn_starts["1"] = "thread"
            self.assertTrue(manager._has_drain_work())

    def test_metrics_probe_requires_explicit_positive_counter(self):
        for body, expected in [
            (b"fugue_app_drain_prestop_requests_total 1\n", True),
            (b"fugue_app_drain_prestop_requests_total 0\n", False),
            (b"# unavailable", False),
        ]:
            response = mock.MagicMock()
            response.__enter__.return_value.read.return_value = body
            opener = mock.Mock()
            opener.open.return_value = response
            with mock.patch.object(gateway.urllib.request, "build_opener", return_value=opener):
                self.assertEqual(gateway._fugue_drain_started_sync(), expected)
        with mock.patch.object(gateway.urllib.request, "build_opener") as build:
            build.return_value.open.side_effect = OSError("no sidecar")
            self.assertFalse(gateway._fugue_drain_started_sync())


if __name__ == "__main__":
    unittest.main()
