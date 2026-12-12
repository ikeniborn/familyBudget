"""Keep the destructive synthetic checks separate from every real installation."""

import os
from pathlib import Path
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
        commands = "\n".join(step.get("run", "") for step in steps)
        for required in ("docker build -f bot/Dockerfile -t familybudget-bot:pr",
                         "docker run --rm --network none familybudget-bot:pr /app/healthcheck.py",
                         'docker save -o "$RUNNER_TEMP/bot.tar" familybudget-bot:pr',
                         "--input /bot.tar", "--ignorefile /root/.trivyignore",
                         "--severity HIGH,CRITICAL --exit-code 1"):
            self.assertIn(required, commands)

    def test_timers_run_as_system_services_and_leave_ingress_closed(self):
        units = ROOT / "deploy/framework-prod/systemd"
        self.assertIn("Europe/Amsterdam", (units / "familybudget-prod-backup.timer").read_text())
        self.assertIn("02/5:00", (units / "familybudget-prod-deploy.timer").read_text())
        self.assertIn("WantedBy=multi-user.target", (units / "familybudget-prod-resume.service").read_text())
        self.assertNotIn("WantedBy=", (units / "familybudget-prod-ingress.service").read_text())
