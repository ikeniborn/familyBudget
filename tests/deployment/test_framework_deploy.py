"""Fault-inject release decisions and every boundary that can admit writes."""

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

DEPLOY = Path(__file__).resolve().parents[2] / "deploy/framework-prod"
sys.path.insert(0, str(DEPLOY))


def release(index):
    images = {key: f"ghcr.io/ikeniborn/familybudget-{key}@sha256:" + str(index) * 64
              for key in ("backend", "bot", "redis", "postgresql")}
    return dict(prod_sha=str(index) * 40, metadata_sha="a" * 39 + str(index), approval_run=index,
                approval_attempt=1, version=f"1.0.{index}", images=images)


OLD, NEW = release(1), release(2)
KEY = "rollback/20260101_010203-1234abcd"


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        from deploy import Deployment
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.host = Mock()
        self.host.state = Path(temp.name)
        self.host.path = self.host.state / "release.json"
        self.host.latest.return_value = {"id": 2, "run_attempt": 1, "head_sha": NEW["prod_sha"]}
        self.host.resolve.return_value = NEW
        self.host.backup.return_value = KEY
        self.deploy = Deployment(self.host)
        self.deploy.save("active", current=OLD, generation="original", last=[1, 1])

    def journal(self):
        return json.loads(self.host.path.read_text())

    def test_apply_and_duplicate_poll(self):
        def observe_start(images):
            self.assertEqual(self.journal()["phase"], "activating")
            self.assertEqual(self.journal()["starting"]["images"], images)
        self.host.start_backend.side_effect = observe_start
        self.deploy.poll()
        self.assertEqual(self.journal()["phase"], "active")
        self.assertEqual(self.journal()["current"], NEW)
        self.assertEqual(self.journal()["previous"], OLD)
        self.assertEqual(self.host.path.stat().st_mode & 0o777, 0o600)
        order = [c[0] for c in self.host.method_calls]
        for first, second in (("pull", "recheck"), ("recheck", "baseline"), ("baseline", "close_ingress"),
                              ("close_ingress", "drain"), ("drain", "backup"), ("backup", "migrate"),
                              ("migrate", "start_backend"), ("check_private_health", "open_ingress"),
                              ("check_public_health", "start_bot"), ("check_bot", "notify")):
            self.assertLess(order.index(first), order.index(second))
        self.deploy.poll()
        self.host.resolve.assert_called_once()
        self.host.migrate.assert_called_once()
        self.host.monitor.assert_called_once()
        self.host.notify.assert_called_once_with("applied", NEW["prod_sha"])

    def test_no_unattended_initial_install_or_old_decision(self):
        self.deploy.save("inactive", current=None)
        with self.assertRaises(RuntimeError):
            self.deploy.poll()
        self.host.pull.assert_not_called()
        self.deploy.save("active", current=OLD, last=[3, 1])
        self.deploy.poll()
        self.host.resolve.assert_not_called()
        self.host.close_ingress.assert_not_called()

    def test_failed_api_tip_pull_or_baseline_never_stops_writers(self):
        for point in ("latest", "resolve", "pull", "recheck", "baseline"):
            self.setUp()
            getattr(self.host, point).side_effect = RuntimeError(point)
            with self.subTest(point=point), self.assertRaises(RuntimeError):
                self.deploy.poll()
            self.assertEqual(self.journal()["phase"], "active")
            self.assertEqual(self.journal()["current"], OLD)
            self.host.close_ingress.assert_not_called()
            self.host.migrate.assert_not_called()

    def test_quiesce_or_backup_failure_blocks_migration(self):
        for point in ("close_ingress", "drain", "backup"):
            self.setUp()
            getattr(self.host, point).side_effect = RuntimeError(point)
            with self.assertRaises(RuntimeError):
                self.deploy.apply(NEW)
            self.assertEqual(self.journal()["phase"], "blocked")
            self.host.migrate.assert_not_called()
            self.host.restore.assert_not_called()
            self.host.start_backend.assert_not_called()

    def test_failed_migration_restores_matching_backup_to_fresh_storage(self):
        self.host.migrate.side_effect = RuntimeError("partial migration")
        with self.assertRaises(RuntimeError):
            self.deploy.apply(NEW)
        self.host.restore.assert_called_once_with(KEY, OLD)
        self.assertNotEqual(self.journal()["generation"], "original")
        self.host.start_backend.assert_called_once_with(OLD["images"])
        self.assertEqual(self.journal()["phase"], "active")
        self.assertEqual(self.journal()["current"], OLD)
        self.assertEqual(self.journal()["decision"], "failed")
        self.deploy.poll()
        self.host.migrate.assert_called_once()
        self.host.migrate.side_effect = None
        self.host.latest.return_value["run_attempt"] = 2
        self.host.resolve.return_value = dict(NEW, approval_attempt=2)
        self.deploy.poll()
        self.assertEqual(self.journal()["current"]["approval_attempt"], 2)

    def test_failed_restore_stays_fenced(self):
        self.host.migrate.side_effect = RuntimeError("migration")
        self.host.restore.side_effect = RuntimeError("bad restore")
        with self.assertRaises(RuntimeError):
            self.deploy.apply(NEW)
        self.assertEqual(self.journal()["phase"], "blocked")
        self.host.start_backend.assert_not_called()

    def test_after_activation_never_replay_the_old_dump(self):
        for step in ("start_backend", "check_private_health", "open_ingress", "check_public_health",
                     "start_bot", "check_bot"):
            self.setUp()
            getattr(self.host, step).side_effect = RuntimeError(step)
            with self.subTest(step=step), self.assertRaises(RuntimeError):
                self.deploy.apply(NEW)
            data = self.journal()
            self.assertEqual(data["phase"], "blocked")
            self.assertEqual(data["starting"], NEW)
            self.assertEqual(data["failed_phase"], "activating")
            self.assertGreaterEqual(self.host.close_ingress.call_count, 2)
            self.host.restore.assert_not_called()
            with self.assertRaises(RuntimeError):
                self.deploy.resume()

    def test_notification_failure_is_durable_and_cannot_replay_a_migration(self):
        self.host.notify.side_effect = RuntimeError("token:private")
        self.deploy.apply(NEW)
        self.assertFalse(self.journal()["notified"])
        self.assertNotIn("private", self.host.path.read_text())
        self.deploy.poll()
        self.host.migrate.assert_called_once()

    def test_only_a_committed_active_release_can_resume(self):
        for phase in ("quiescing", "backup", "migrating", "activating", "blocked", "prepared"):
            self.deploy.save(phase)
            with self.assertRaises(RuntimeError):
                self.deploy.resume()
        self.host.start_backend.assert_not_called()
        self.deploy.save("active")
        self.deploy.resume()
        self.host.start_backend.assert_called_once_with(OLD["images"])
        self.host.migrate.assert_not_called()

    def test_initial_transfer_requires_separate_prepare_and_activation(self):
        self.deploy.save("inactive", current=None, last=None)
        self.deploy.prepare(NEW, KEY)
        self.host.initial_restore.assert_called_once_with(KEY, NEW)
        self.host.migrate.assert_called_once()
        self.host.start_backend.assert_not_called()
        with self.assertRaises(RuntimeError):
            self.deploy.activate_initial(OLD["prod_sha"])
        self.deploy.activate_initial(NEW["prod_sha"])
        self.host.require_tls.assert_called_once()
        self.host.start_backend.assert_called_once_with(NEW["images"])
        self.assertEqual(self.journal()["current"], NEW)

    def test_reverse_after_writes_exports_current_generation(self):
        self.deploy.apply(NEW)
        self.host.reset_mock()
        self.assertEqual(self.deploy.reverse(NEW["prod_sha"]), KEY)
        self.host.close_ingress.assert_called_once()
        self.host.drain.assert_called_once()
        self.host.backup.assert_called_once_with(NEW)
        self.host.restore.assert_not_called()
        self.assertEqual(self.journal()["phase"], "fenced")

    def test_reverse_before_first_bot_start_fences_only_the_started_writers(self):
        self.host.check_private_health.side_effect = RuntimeError("unready")
        with self.assertRaises(RuntimeError):
            self.deploy.apply(NEW)
        self.host.reset_mock()
        self.assertEqual(self.deploy.reverse(NEW["prod_sha"]), KEY)
        self.host.drain_before_polling.assert_called_once()
        self.host.backup.assert_called_once_with(NEW, before_polling=True)
        self.host.restore.assert_not_called()

    def test_health_failure_reports_once_without_deployment(self):
        self.host.latest.return_value = None
        self.host.monitor.side_effect = RuntimeError("bot is down")
        for _ in range(2):
            with self.assertRaises(RuntimeError):
                self.deploy.poll()
        self.host.notify.assert_called_once_with("unhealthy", OLD["prod_sha"])
        self.host.close_ingress.assert_not_called()
        self.host.migrate.assert_not_called()

    def test_invalid_dispatch_reports_the_candidate_and_does_not_repeat(self):
        self.host.resolve.side_effect = ValueError("unverified")
        with self.assertRaises(ValueError):
            self.deploy.poll()
        self.deploy.poll()
        self.host.notify.assert_called_once_with("blocked", NEW["prod_sha"])
        self.host.resolve.assert_called_once()
        self.host.migrate.assert_not_called()

    def test_partial_journal_is_never_installed(self):
        before = self.journal()
        with patch("deploy.os.replace", side_effect=OSError):
            with self.assertRaises(OSError):
                self.deploy.save("activating", starting=NEW)
        self.assertEqual(self.journal(), before)
        self.assertEqual(self.deploy.data, before)
