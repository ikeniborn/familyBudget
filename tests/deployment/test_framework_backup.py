"""Verify backup publication, recovery boundaries and retention without real data."""

from datetime import datetime, timezone
import gzip
import io
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[2] / "deploy/framework-prod"
sys.path.insert(0, str(DEPLOY))
IMAGES = {key: f"ghcr.io/ikeniborn/familybudget-{key}@sha256:" + "a" * 64
          for key in ("backend", "bot", "redis", "postgresql")}
AUDIT = {"db": {"version": 16, "encoding": "UTF8", "collation": "C", "ctype": "C",
                "extensions": {"pg_stat_statements": "1.10", "pg_trgm": "1.6"},
                "sequence_count": 1, "revision": ["abc"], "schema": "fixture"},
         "tables": {"t_f_budget_fact": 2}, "totals": [[1, "fact", 700]],
         "sequences": {"fact_id_seq": {"last": 2, "called": True, "step": 1, "max_id": 2}}}
KEY = "20260101_020000-01234567"
DAILY = f"daily/{KEY}"


class MemoryStore:
    def __init__(self):
        self.objects = {}
        self.fail = None
        self.corrupt = None

    def put(self, key, path):
        if key.endswith(self.fail or "does-not-match"):
            raise OSError("interrupted")
        self.objects[key] = path.read_bytes()

    def get(self, key, path):
        path.write_bytes(b"bad" if self.corrupt == key else self.objects[key])

    def keys(self, prefix):
        return [k for k in self.objects if k.startswith(prefix)]

    def delete(self, key):
        del self.objects[key]


class BackupTests(unittest.TestCase):
    def setUp(self):
        import backup
        self.b = backup
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.directory = self.root / DAILY
        self.directory.mkdir(parents=True)
        self.uploads = self.root / "source"
        self.uploads.mkdir()
        (self.uploads / "file").write_bytes(b"synthetic upload")
        self.dump = self.directory / "database.sql.gz"
        with gzip.open(self.dump, "wb") as stream:
            stream.write(b"SELECT 1;\n-- PostgreSQL database dump complete\n--\n")
        backup.archive(self.uploads, self.directory / "uploads.tar")
        backup.seal(self.directory, IMAGES, "synthetic", AUDIT)
        self.store = MemoryStore()

    def test_round_trip_checks_published_bytes_and_the_original_receipt(self):
        b = self.b
        receipt = b.upload(self.store, DAILY, self.directory)
        self.assertEqual(list(self.store.objects)[-1], DAILY + "/COMPLETE")
        self.assertIn(DAILY + "/database.sql.gz", self.store.objects)
        destination = self.root / "download"
        b.download(self.store, DAILY, destination, receipt)
        self.assertEqual(b.verify_set(destination)["audit"], AUDIT)
        self.assertEqual(destination.stat().st_mode & 0o777, 0o700)
        with self.assertRaises(ValueError):
            b.download(self.store, DAILY, self.root / "wrong", "0" * 64)
        with self.assertRaises(ValueError):
            b.upload(self.store, DAILY, destination)

    def test_truncated_sql_is_rejected_even_with_updated_checksums(self):
        self.dump.write_bytes(self.dump.read_bytes()[:-6])
        with self.assertRaises((ValueError, EOFError)):
            self.b.seal(self.directory, IMAGES, "synthetic", AUDIT)

    def test_incomplete_or_corrupt_sets(self):
        for name in ("database.sql.gz", "uploads.tar", "manifest.json", "COMPLETE"):
            path = self.directory / name
            good = path.read_bytes()
            for data in (b"tamper", None):
                path.unlink() if data is None else path.write_bytes(data)
                with self.assertRaises(ValueError):
                    self.b.verify_set(self.directory)
                path.write_bytes(good)

    def test_unsafe_archive_and_source_symlinks(self):
        (self.uploads / "link").symlink_to(self.root)
        with self.assertRaises(ValueError):
            self.b.archive(self.uploads, self.root / "bad.tar")
        for name, kind in (("../outside", tarfile.REGTYPE), ("/absolute", tarfile.REGTYPE),
                           ("link", tarfile.SYMTYPE), ("device", tarfile.CHRTYPE)):
            with tarfile.open(self.directory / "uploads.tar", "w") as archive:
                item = tarfile.TarInfo(name)
                item.type = kind
                item.linkname = "../outside"
                archive.addfile(item)
            with self.assertRaises(ValueError):
                self.b.seal(self.directory, IMAGES, "synthetic", AUDIT)

    def test_occupied_target_and_unsafe_sequences(self):
        with patch.object(self.b, "target_uploads", return_value=self.uploads), \
                patch.object(self.b, "sql", return_value="1") as query:
            with self.assertRaises(ValueError):
                self.b.restore(self.directory, "familybudget-rehearsal-test-1")
            self.assertLessEqual(query.call_count, 1)
        unsafe = dict(last=2, called=False, step=1, max_id=2)
        with self.assertRaises(ValueError):
            self.b.check_audit(dict(AUDIT, sequences={"fact_id_seq": unsafe}))
        singleton = dict(last=1, called=False, step=1, max_id=1)
        self.b.check_audit(dict(AUDIT, sequences={"t_d_ai_settings_id_seq": singleton},
                                tables={"t_f_budget_fact": 2, "t_d_ai_settings": 1}))
        with self.assertRaises(ValueError):
            self.b.check_audit(dict(AUDIT, sequences={}))

    def test_failed_or_corrupt_upload_never_commits_or_overwrites(self):
        first = "rollback/" + KEY
        self.b.upload(self.store, first, self.directory)
        prior = dict(self.store.objects)
        self.store.fail = "uploads.tar"
        with self.assertRaises(OSError):
            self.b.upload(self.store, DAILY, self.directory)
        self.assertNotIn(DAILY + "/COMPLETE", self.store.objects)
        self.assertEqual(prior, {key: self.store.objects[key] for key in prior})
        self.store.fail = None
        self.store.corrupt = "rehearsal/" + KEY + "/database.sql.gz"
        with self.assertRaises(ValueError):
            self.b.upload(self.store, "rehearsal/" + KEY, self.directory)
        self.assertNotIn("rehearsal/" + KEY + "/COMPLETE", self.store.objects)

    def test_expire_only_older_complete_daily_sets_after_success(self):
        b = self.b
        self.b.upload(self.store, DAILY, self.directory)
        self.b.upload(self.store, "rollback/" + KEY, self.directory)
        new = "daily/20260109_020000-abcdef12"
        self.b.upload(self.store, new, self.directory)
        retained = ["daily/20250101_000000-55555555/uploads.tar", "daily/other/COMPLETE",
                    "unrelated/backup_20240202_111100.sql.gz", "daily/20230101_000000-11111111/COMPLETE"]
        self.store.objects.update({key: b"x" for key in retained})
        b.health_copy(self.directory, self.root)
        self.assertEqual(len(list((self.root / "health").glob("backup_*.sql.gz"))), 1)
        b.prune(self.store, self.root, datetime(2026, 1, 9, 3, tzinfo=timezone.utc), new)
        self.assertFalse(any(key.startswith(DAILY) for key in self.store.objects))
        self.assertFalse(self.directory.exists())
        self.assertFalse(list((self.root / "health").glob("backup_*.sql.gz")))
        self.assertTrue(all(k in self.store.objects for k in retained))
        self.assertIn("rollback/" + KEY + "/COMPLETE", self.store.objects)
        self.assertIn(new + "/COMPLETE", self.store.objects)

    def test_stream_round_trip_and_extra_member_rejection(self):
        stream = io.BytesIO()
        self.b.send(self.directory, stream)
        stream.seek(0)
        self.b.receive(self.root / "received", stream)
        self.assertEqual(self.b.verify_set(self.root / "received")["audit"], AUDIT)
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w") as archive:
            archive.addfile(tarfile.TarInfo("../outside"))
        stream.seek(0)
        with self.assertRaises(ValueError):
            self.b.receive(self.root / "bad", stream)

    def test_contending_standalone_backup_cannot_take_the_lock(self):
        with self.b.lock(self.root):
            with self.assertRaises(BlockingIOError), self.b.lock(self.root):
                self.fail("duplicate lock")

    def test_pre_polling_backup_checks_the_cached_bot_digest(self):
        import json
        import subprocess

        calls = []

        def inspect(args, **kwargs):
            calls.append(args[-1])
            if args[1] == "inspect":
                return args[-1]
            return json.dumps(list(IMAGES.values()))

        with patch.object(subprocess, "check_output", side_effect=inspect):
            self.b.verify_images(IMAGES, before_polling=True)
        self.assertIn(IMAGES["bot"], calls)
        self.assertNotIn("familybudget-prod-bot-1", calls)

    def test_postgresql_varchar_check_retains_every_literal_and_null_rule(self):
        source = ("CHECK (((status IS NULL) OR ((status)::text = ANY "
                  "((ARRAY['pending'::character varying, 'sent'::character varying])::text[]))))")
        restored = ("CHECK (((status IS NULL) OR ((status)::text = ANY "
                    "(ARRAY[('pending'::character varying)::text, ('sent'::character varying)::text]))))")
        fingerprint = self.b.constraint_digest
        self.assertEqual(fingerprint(source), fingerprint(restored))
        for change in (restored.replace("sent", "failed"), restored.replace(" IS NULL", " IS NOT NULL"),
                       restored.replace("= ANY", "<> ALL"), restored.replace("varying", "varying(3)")):
            self.assertNotEqual(fingerprint(source), fingerprint(change))
