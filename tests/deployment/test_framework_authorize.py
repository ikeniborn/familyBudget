"""Exercise authorization on a real merge with recorded GitHub response fields."""

import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "deploy/framework-prod"))
WORKFLOW = ".github/workflows/deploy-prod.yml"
OWNER = "ikeniborn"
REPO = {"full_name": "ikeniborn/familyBudget"}


class AuthorizationTests(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args], text=True).strip()

    def commit(self, message):
        self.git("add", ".")
        self.git("commit", "-qm", message)
        return self.git("rev-parse", "HEAD")

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "-qb", "test")
        self.git("config", "user.email", "ci@example.test")
        self.git("config", "user.name", "CI")
        (self.repo / "VERSION").write_text("1.0.0\n")
        (self.repo / "IMAGE_VERSIONS.json").write_text("{}")
        self.before = self.commit("published")
        self.git("branch", "prod")
        (self.repo / "VERSION").write_text("1.0.1\n")
        self.source = self.commit("patch")
        manifest = {service: {"version": "1.0.1", "digest": "sha256:" + "a" * 64}
                    for service in ("backend", "bot", "redis", "postgresql")}
        (self.repo / "IMAGE_VERSIONS.json").write_text(json.dumps(manifest))
        self.metadata = self.commit(f"""Publish

Test-Release-Source: {self.source}
Test-Release-Before: {self.before}
Test-Release-Version: 1.0.1
Test-Release-Run: 12
Test-Release-Attempt: 1""")
        (self.repo / "README.md").write_text("docs")
        self.test_tip = self.commit("documentation")
        self.git("checkout", "-q", "prod")
        self.git("merge", "-q", "--no-ff", "-m", "release", "test")
        self.tip = self.git("rev-parse", "HEAD")
        self.run = dict(id=19, path=WORKFLOW, head_branch="prod", head_sha=self.tip,
                        actor={"login": OWNER}, triggering_actor={"login": OWNER},
                        repository=REPO, head_repository=REPO, event="workflow_dispatch",
                        status="completed", conclusion="success", run_attempt=2)
        self.job = dict(name="Authorize production " + self.tip, status="completed", conclusion="success",
                        run_id=19, run_attempt=2, head_sha=self.tip)
        self.pr = dict(merge_commit_sha=self.tip, merged_at="2026-12-01T10:00:00Z",
                       head=dict(ref="test", sha=self.test_tip, repo=REPO),
                       base=dict(ref="prod", sha=self.before, repo=REPO))
        self.build = dict(id=12, event="push", path=".github/workflows/build-and-push.yml", head_branch="test",
                          head_sha=self.source, run_attempt=1, status="completed", conclusion="success")
        self.api = {"actions/runs/19/attempts/2/jobs?per_page=100": {"jobs": [self.job]},
                    f"commits/{self.tip}/pulls": [self.pr], "actions/runs/12": self.build,
                    "actions/runs/12/attempts/1/jobs?per_page=100":
                        {"jobs": [{"name": "Verified test release " + self.metadata, "conclusion": "success"},
                                  {"name": "security-scan", "conclusion": "success"}]}}

    def verify(self, run=None, api=None):
        from authorize import approved_release
        return approved_release(self.repo, self.tip, run or self.run, api or self.api.__getitem__)

    def test_exact_merge_and_attempt(self):
        release = self.verify()
        self.assertEqual(release["metadata_sha"], self.metadata)
        self.assertEqual(release["prod_sha"], self.tip)
        self.assertEqual((release["approval_run"], release["approval_attempt"]), (19, 2))
        self.assertEqual(len(release["images"]), 4)

    def test_untrusted_or_obsolete_dispatch(self):
        for key, value in (("actor", {"login": "contributor"}), ("triggering_actor", {"login": "other"}),
                           ("repository", {"full_name": "other/fork"}), ("head_repository", {}),
                           ("head_branch", "test"), ("event", "push"), ("conclusion", "failure"),
                           ("path", "other.yml"), ("head_sha", self.before), ("status", "pending")):
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.verify(dict(self.run, **{key: value}))

    def test_old_ssh_job_ambiguous_evidence_or_failed_attempt(self):
        for key, value in (("name", "Deploy to production"), ("name", "Authorize production " + self.before),
                           ("run_attempt", 1), ("run_id", 9), ("head_sha", self.before),
                           ("conclusion", "failure"), ("status", "queued")):
            job = dict(self.job, **{key: value})
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.verify(api=lambda p: {"jobs": [job]})
        for jobs in ([], [self.job, self.job]):
            with self.assertRaises(ValueError):
                self.verify(api=lambda p: {"jobs": jobs})

    def test_unmerged_unrelated_or_fork_pr(self):
        for key, value in (("merged_at", None), ("merge_commit_sha", self.before),
                           ("head", dict(self.pr["head"], sha=self.source)),
                           ("head", dict(self.pr["head"], repo={"full_name": "other/fork"})),
                           ("base", dict(self.pr["base"], sha=self.source)),
                           ("head", dict(self.pr["head"], ref="feature"))):
            api = dict(self.api)
            api[f"commits/{self.tip}/pulls"] = [dict(self.pr, **{key: value})]
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.verify(api=api.__getitem__)

    def test_no_attestation_scan_or_successful_build(self):
        for index in (0, 1):
            api = copy.deepcopy(self.api)
            api["actions/runs/12/attempts/1/jobs?per_page=100"]["jobs"][index]["conclusion"] = "failure"
            with self.assertRaises(ValueError):
                self.verify(api=api.__getitem__)
        self.build["run_attempt"] += 1
        with self.assertRaises(ValueError):
            self.verify()

    def test_manifest_drift_after_merge(self):
        old = self.tip
        (self.repo / "IMAGE_VERSIONS.json").write_text("{}")
        self.git("commit", "-qam", "different release", "--amend")
        self.tip = self.git("rev-parse", "HEAD")
        self.run["head_sha"] = self.job["head_sha"] = self.pr["merge_commit_sha"] = self.tip
        self.job["name"] = "Authorize production " + self.tip
        self.api[f"commits/{self.tip}/pulls"] = self.api.pop(f"commits/{old}/pulls")
        with self.assertRaises(ValueError):
            self.verify()

    def test_api_unavailable(self):
        def offline(path):
            raise TimeoutError
        with self.assertRaises(TimeoutError):
            self.verify(api=offline)

    def test_only_newer_approved_history_can_follow_active(self):
        from authorize import require_forward
        older = dict(prod_sha=self.before, metadata_sha=self.source)
        candidate = self.verify()
        require_forward(self.repo, older, candidate)
        for current, new in ((candidate, older), (candidate, candidate),
                             (older, dict(candidate, metadata_sha=self.source))):
            with self.assertRaises(ValueError):
                require_forward(self.repo, current, new)

    def test_workflow_only_records_owner_consent(self):
        text = (ROOT / WORKFLOW).read_text()
        workflow = yaml.load(text, Loader=yaml.BaseLoader)
        self.assertEqual(list(workflow["on"]), ["workflow_dispatch"])
        job, = workflow["jobs"].values()
        self.assertEqual(job["name"], "Authorize production $" + "{{ github.sha }}")
        for guard in ("github.actor == github.repository_owner",
                      "github.triggering_actor == github.repository_owner", "github.ref == 'refs/heads/prod'"):
            self.assertIn(guard, job["if"])
        self.assertNotIn("secrets.", text)
        self.assertNotIn("ssh", text.lower())
