"""Keep the destructive synthetic checks separate from every real installation."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import yaml

ROOT = Path(__file__).resolve().parents[2]


class LabTests(unittest.TestCase):
    def test_require_a_fresh_disposable_project(self):
        from framework_lab import validate_lab

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            name = "fb-lab-123456abcdef"
            validate_lab(name, path)
            for project, root in ((name, Path("/opt/familybudget-prod")), ("familybudget-prod", path),
                                  ("familybudget-test", path), ("fb-lab-123", path)):
                with self.assertRaises(ValueError):
                    validate_lab(project, root)
            (path / "previous").touch()
            with self.assertRaises(ValueError):
                validate_lab(name, path)

    def test_live_environment_or_existing_project_is_rejected(self):
        from framework_lab import validate_lab

        with tempfile.TemporaryDirectory() as temp:
            for setting in ("TELEGRAM_BOT_TOKEN", "DATABASE_URL", "S3_SECRET_ACCESS_KEY", "COMPOSE_FILE"):
                with patch.dict(os.environ, {setting: "sentinel"}), self.assertRaises(ValueError):
                    validate_lab("fb-lab-123456abcdef", Path(temp))
            with self.assertRaises(ValueError):
                validate_lab("fb-lab-123456abcdef", Path(temp), existing=["fb-lab-123456abcdef"])

    def test_reporter_has_no_direct_fallback(self):
        from framework_lab import check_reporter
        check_reporter()

    def test_pr_covers_deployment_bot_and_lab(self):
        workflow = (ROOT / ".github/workflows/pr-checks.yml").read_text()
        config = yaml.load(workflow, Loader=yaml.BaseLoader)
        self.assertIn("deploy/**", config["on"]["pull_request"]["paths"])
        steps = config["jobs"]["publication-isolation"]["steps"]
        commands = "\n".join(step.get("run", "") for step in steps)
        for required in ("-r bot/requirements.txt", "pytest-asyncio", "python3 -m pytest -q bot/tests",
                         "python3 -m unittest discover -s tests/deployment", "tests/deployment/framework_lab.py"):
            self.assertIn(required, commands)

    def test_pr_exercises_and_scans_the_new_bot_image(self):
        config = yaml.load((ROOT / ".github/workflows/pr-checks.yml").read_text(), Loader=yaml.BaseLoader)
        steps = config["jobs"]["publication-isolation"]["steps"]
        commands, = (step["run"] for step in steps if "framework_lab.py" in step.get("run", ""))
        start = 0
        for required in ("docker build -f bot/Dockerfile -t familybudget-bot:pr .",
                         "bot_id=$(docker image inspect -f '{{.Id}}' familybudget-bot:pr)",
                         'docker save -o "$RUNNER_TEMP/bot.tar" "$bot_id"',
                         "--input /bot.tar", "--ignorefile /root/.trivyignore",
                         "--severity HIGH,CRITICAL --exit-code 1",
                         'docker run --rm --pull never --network none "$bot_id" /app/healthcheck.py',
                         'python3 tests/deployment/framework_lab.py --bot-image-id "$bot_id"'):
            self.assertIn(required, commands[start:])
            start = commands.index(required, start) + len(required)

    def test_release_retains_registry_manifests_and_requires_security_scan(self):
        workflow = (ROOT / ".github/workflows/build-and-push.yml").read_text()
        jobs = yaml.load(workflow, Loader=yaml.BaseLoader)["jobs"]
        self.assertIn("security-scan", jobs["publish-test-release"]["needs"])
        self.assertNotRegex(workflow, r"--method DELETE|-X DELETE|delete-package-versions|Cleanup old untagged")

    def test_lab_uses_local_bot_only_for_the_candidate_check(self):
        from framework_lab import prepare_images

        services = ("backend", "bot", "redis", "postgresql")
        images = {key: f"ghcr.io/ikeniborn/familybudget-{key}@sha256:" + "a" * 64 for key in services}
        original = images.copy()
        bot_id = "sha256:" + "b" * 64
        for candidate in (bot_id, None):
            expected = {**original, "bot": candidate or original["bot"]}
            with patch("framework_lab.subprocess.run") as run:
                run.return_value.returncode = 0
                self.assertEqual(prepare_images(images, candidate), expected)
                self.assertEqual(images, original)
                self.assertCountEqual([call.args[0] for call in run.call_args_list],
                                      [["docker", "image", "inspect", ref] for ref in expected.values()])

    def test_lab_rejects_bad_or_missing_local_bot_without_pulling_it(self):
        from framework_lab import prepare_images

        images = {"bot": "ghcr.io/ikeniborn/familybudget-bot@sha256:" + "a" * 64}
        with patch("framework_lab.subprocess.run") as run:
            for value in ("", "bot:pr", images["bot"], "sha256:123", "sha256:" + "z" * 64):
                with self.assertRaises(ValueError):
                    prepare_images(images, value)
            run.assert_not_called()
            candidate = "sha256:" + "c" * 64
            run.side_effect = subprocess.CalledProcessError(1, "inspect")
            with self.assertRaises(subprocess.CalledProcessError):
                prepare_images(images, candidate)
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0], ["docker", "image", "inspect", candidate])
            self.assertTrue(run.call_args.kwargs["check"])

    def test_timers_run_as_system_services_and_leave_ingress_closed(self):
        units = ROOT / "deploy/framework-prod/systemd"
        self.assertIn("Europe/Amsterdam", (units / "familybudget-prod-backup.timer").read_text())
        self.assertIn("02/5:00", (units / "familybudget-prod-deploy.timer").read_text())
        self.assertIn("WantedBy=multi-user.target", (units / "familybudget-prod-resume.service").read_text())
        self.assertNotIn("WantedBy=", (units / "familybudget-prod-ingress.service").read_text())
