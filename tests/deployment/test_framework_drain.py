"""Prevent capture while a handler, queue item or database writer could still run."""

from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, call, patch

DEPLOY = Path(__file__).resolve().parents[2] / "deploy/framework-prod"
sys.path.insert(0, str(DEPLOY))


class DrainTests(unittest.TestCase):
    def setUp(self):
        import drain
        self.module = drain
        self.runtime = Mock()
        self.runtime.claim.return_value = True
        self.runtime.clear.return_value = True
        self.runtime.owned.return_value = True
        self.runtime.release.return_value = True

    def test_ingress_bot_lease_and_backend_order(self):
        self.module.drain(self.runtime, 20)
        owner = self.runtime.claim.call_args.args[0]
        self.assertEqual(self.runtime.mock_calls, [
            call.require_closed(), call.fence(), call.stop_bot(), call.claim(owner),
            call.clear(False), call.owned(owner), call.stop_backend(), call.owned(owner),
            call.clear(True), call.require_closed(), call.release(owner),
        ])

    def test_busy_or_retrying_worker_must_yield_the_lock(self):
        self.runtime.claim.side_effect = (False, False, True)
        with patch("drain.time.sleep"):
            self.module.drain(self.runtime, 10)
        self.assertEqual(self.runtime.claim.call_count, 3)
        self.runtime.stop_backend.assert_called_once()

    def test_no_lock_or_in_flight_database_transaction(self):
        for blocked in ("claim", "clear"):
            self.setUp()
            getattr(self.runtime, blocked).return_value = False
            with patch("drain.time.monotonic", side_effect=[1, 1, 5, 6]), patch("drain.time.sleep"):
                with self.assertRaises(RuntimeError):
                    self.module.drain(self.runtime, timeout=1)
            self.runtime.stop_backend.assert_not_called()
            self.runtime.capture.assert_not_called()

    def test_closed_and_exclusive_before_capture(self):
        for point in ("require_closed", "fence", "stop_bot", "claim", "stop_backend", "release"):
            self.setUp()
            getattr(self.runtime, point).side_effect = RuntimeError(point)
            with self.subTest(point=point), self.assertRaises(RuntimeError):
                self.module.drain(self.runtime, 1)
            self.runtime.capture.assert_not_called()
            if point in ("require_closed", "fence", "stop_bot", "claim"):
                self.runtime.stop_backend.assert_not_called()

    def test_ownership_loss_or_late_work_blocks_recovery(self):
        for point, values in (("owned", (False,)), ("owned", (True, False)), ("clear", (True, False)),
                              ("release", (False,))):
            self.setUp()
            getattr(self.runtime, point).side_effect = values
            with self.subTest(point=point), self.assertRaises(RuntimeError):
                self.module.drain(self.runtime, 1)
            self.runtime.capture.assert_not_called()

    def test_failed_or_uncertain_queue_is_fatal(self):
        adapter = self.module.Writers()
        for result in ("-1", "NOAUTH Authentication required.", "", "0\n1\n-1"):
            with patch.object(adapter, "redis", return_value=result), self.assertRaises(RuntimeError):
                adapter.claim("operation")
        with patch.object(adapter, "redis", return_value="0\n0\n1\n1"):
            self.assertTrue(adapter.claim("operation"))

    def test_fresh_handler_and_api_shutdown_proof(self):
        shutdown = self.module.bot_finished
        fresh = b"Stopping bot...\nBot stopped\nAPI Client closed"
        self.assertTrue(shutdown(fresh))
        self.assertFalse(shutdown(b"Shutdown complete"))
        self.assertFalse(shutdown(fresh.replace(b"API Client closed", b"error")))
        self.assertFalse(shutdown(fresh + b"\nBot started (polling mode)"))

    def test_worker_loop_exit_is_distinct_from_awaited_stop(self):
        adapter = self.module.Writers()
        adapter.ids["backend"] = "mock-backend"
        adapter.workers = 2
        loop = b"Write-behind worker stopped: worker_id=worker\n"
        stop = b'{"message":"Write-behind worker stopped"}\n'
        with patch("drain.docker", side_effect=[b"", b"0", (loop + stop) * 2]):
            adapter.stop_backend()
        with patch("drain.docker", side_effect=[b"", b"0", loop * 2]), self.assertRaises(RuntimeError):
            adapter.stop_backend()

    def test_queue_acceptance_is_paired_with_exactly_one_commit(self):
        accepted = b"[WRITE-BEHIND] Queued fact creation: fact_id=8, request_id=abc-123, user_id=4\n"
        processed = b"Write-behind processed: create fact request_id=abc-123\n"
        self.assertTrue(self.module.settled(accepted + processed))
        for logs in (accepted, processed, accepted + processed * 2, accepted + b"Write-behind retry 1"):
            self.assertFalse(self.module.settled(logs))

    def test_only_known_compose_owners_are_accepted(self):
        for host in (self.module.Writers(), self.module.Cloud()):
            with patch.object(host, "inspect", return_value={"Config": {"Labels": {
                "com.docker.compose.project": "familybudget-test", "com.docker.compose.service": "bot"}}}):
                with self.assertRaises(RuntimeError):
                    host.inventory()

    def test_pre_polling_fence_requires_an_absent_bot(self):
        guard = self.module.Writers(before_polling=True)
        with patch("drain.docker", return_value=b"unexpected") as run:
            with self.assertRaises(RuntimeError):
                guard.stop_bot()
            self.assertEqual(run.call_args.args[0], "ps")
        with patch("drain.docker", return_value=b""):
            guard.stop_bot()
        with self.assertRaises(ValueError):
            self.module.Cloud(before_polling=True)
