"""Check the real Compose model with synthetic, host-local settings."""

import copy
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[2] / "deploy/framework-prod"
sys.path.insert(0, str(DEPLOY))
PROXY = "http://192.168.10.8:18888"
IMAGES = {key: f"ghcr.io/ikeniborn/familybudget-{key}@sha256:" + "b" * 64
          for key in ("backend", "bot", "redis", "postgresql")}


class TelegramProbeTests(unittest.TestCase):
    def test_only_transport_errors_request_confirmation(self):
        import httpx
        from runtime import TELEGRAM_PROBE

        env = {"TELEGRAM_PROXY_URL": PROXY, "TELEGRAM_BOT_TOKEN": "synthetic"}
        with patch.dict(os.environ, env), patch.object(sys, "argv", ["probe", PROXY]), \
                patch.object(httpx, "Client") as client:
            get = client.return_value.__enter__.return_value.get
            for error in (httpx.ReadTimeout, httpx.ConnectError, httpx.RemoteProtocolError, httpx.ProxyError):
                with self.subTest(error=error), self.assertRaises(SystemExit) as result:
                    get.side_effect = error("private")
                    exec(TELEGRAM_PROBE, {})
                self.assertEqual(result.exception.code, 75)
            get.side_effect = None
            get.return_value.status_code = 401
            with self.assertRaises(SystemExit) as rejected:
                exec(TELEGRAM_PROBE, {})
            self.assertEqual(rejected.exception.code, 1)
            get.return_value.status_code = 200
            get.return_value.json.return_value = {"ok": True}
            exec(TELEGRAM_PROBE, {})

    def test_strict_check_propagates_probe_failure_without_retry(self):
        from runtime import Runtime, TELEGRAM_PROBE, TelegramNetworkError
        with tempfile.TemporaryDirectory() as tmp:
            runtime = Runtime(Path(tmp))
            (runtime.root / ".env").write_text("MINIPC_LAN_IP=192.168.10.8\n")
            for cmd, code, error in ((["exec", TELEGRAM_PROBE], 75, TelegramNetworkError),
                                     (["exec", TELEGRAM_PROBE], 1, subprocess.CalledProcessError),
                                     (["config"], 75, subprocess.CalledProcessError)):
                with patch.object(runtime, "compose", side_effect=subprocess.CalledProcessError(code, cmd)) as run:
                    with self.assertRaises(error):
                        runtime.check_telegram("bot")
                    run.assert_called_once()


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue((DEPLOY / "compose.yaml").is_file())
        from runtime import Runtime, validate_model

        self.validate = validate_model
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        shutil.copy(DEPLOY / "compose.yaml", self.root)
        env = """MINIPC_LAN_IP=192.168.10.8
BACKEND_PORT=18080
PROD_SUBNET=172.26.44.0/28
POSTGRES_PASSWORD=synthetic
REDIS_PASSWORD=synthetic
API_INTERNAL_KEY=private
TELEGRAM_BOT_TOKEN=123:test
TELEGRAM_BOT_USERNAME=test_bot
JWT_SECRET=synthetic
ADMIN_TELEGRAM_ID=123
VAPID_PRIVATE_KEY=private
VAPID_PUBLIC_KEY=public
VAPID_CONTACT_EMAIL=mailto:nobody@example.org
"""
        (self.root / ".env").write_text(env)
        self.runtime = Runtime(self.root)
        with patch.dict(os.environ, {"COMPOSE_PROJECT_NAME": "wrong", "JWT_SECRET": "sentinel",
                                    "TELEGRAM_PROXY_URL": "wrong", "POSTGRESQL_IMAGE": "wrong"}):
            self.model = json.loads(self.runtime.compose(
                "config", "--format", "json", images=IMAGES, capture_output=True).stdout)

    def test_isolated_runtime(self):
        self.validate(self.model, IMAGES, PROXY)
        self.assertEqual(self.model["name"], "familybudget-prod")
        self.assertNotIn("sentinel", json.dumps(self.model))
        services = self.model["services"]
        self.assertEqual(set(services), {"backend", "bot", "postgres", "redis"})
        for key in ("bot", "backend"):
            self.assertEqual(services[key]["environment"]["TELEGRAM_PROXY_URL"], PROXY)
            self.assertNotIn("HTTPS_PROXY", services[key]["environment"])
            self.assertEqual(services[key]["restart"], "no")
        self.assertEqual(services["backend"]["environment"]["WEBAUTHN_ORIGIN"],
                         "https://fb.ikeniborn.ru")
        self.assertEqual(services["bot"]["environment"]["BACKEND_API_URL"], "http://backend:8000/api/v1")
        self.assertIn("max_locks_per_transaction=256", services["postgres"]["command"])
        for key in services:
            self.assertTrue(services[key]["mem_limit"])
            self.assertNotIn("S3_SECRET_ACCESS_KEY", services[key]["environment"])
        mounts = {v["target"]: v for v in services["backend"]["volumes"]}
        self.assertEqual(mounts["/app/uploads"]["type"], "bind")
        self.assertTrue(mounts["/app/backups"]["read_only"])

    def test_rejects_unsafe_models(self):
        for name, change in (
            ("postgres", {"ports": [{"target": 5432, "published": "5432"}]}),
            ("redis", {"network_mode": "host"}),
            ("redis", {"image": "redis:latest"}),
            ("bot", {"image": IMAGES["backend"]}),
            ("bot", {"restart": "always"}),
            ("backend", {"build": {"context": "."}}),
            ("backend", {"ports": [{"target": 8000, "host_ip": "0.0.0.0"}]}),
            ("backend", {"ports": []}),
            ("backend", {"environment": {"TELEGRAM_PROXY_URL": ""}}),
            ("bot", {"environment": {"TELEGRAM_PROXY_URL": "http://elsewhere:18888"}}),
        ):
            with self.subTest(name=name, fields=list(change)):
                model = copy.deepcopy(self.model)
                model["services"][name].update(change)
                with self.assertRaises(ValueError):
                    self.validate(model, IMAGES, PROXY)

    def test_missing_and_invalid_endpoints_are_rejected(self):
        for ip in ("", "127.0.0.1", "localhost", "8.8.8.8", "192.168.1.1:80@other"):
            with self.subTest(ip=ip):
                file = self.root / ".env"
                original = file.read_text()
                file.write_text(original.replace("192.168.10.8", ip))
                with self.assertRaises(ValueError):
                    self.runtime.validate(IMAGES)
                file.write_text(original)

    def test_reject_missing_or_unpinned_manifest_even_if_rendered_matches(self):
        changed = dict(IMAGES, bot="ghcr.io/ikeniborn/familybudget-bot:latest")
        for images in (changed, {"postgresql": IMAGES["postgresql"]}):
            with self.assertRaises(ValueError):
                self.runtime.validate(images)

    def test_validate_again_before_changing_containers(self):
        self.runtime.select({"images": IMAGES, "version": "0.8.88"}, "restore-1234")
        model = self.runtime.validate(IMAGES)
        backend = model["services"]["backend"]
        self.assertEqual(backend["environment"]["VERSION"], "0.8.88")
        self.assertIn(str(self.root / "data/restore-1234/uploads"),
                      [mount["source"] for mount in backend["volumes"]])
        with self.assertRaises(ValueError):
            self.runtime.select({"images": IMAGES, "version": "0.8.88"}, "../old")
        with patch.object(self.runtime, "validate", side_effect=ValueError), \
                patch("runtime.subprocess.run") as run:
            with self.assertRaises(ValueError):
                self.runtime.start_backend(IMAGES)
            run.assert_not_called()

    def test_health_requires_the_release_and_both_dependencies(self):
        from runtime import check_responses

        ready = {"ready": True, "checks": {"database": True, "redis": True}}
        health = {"status": "healthy", "version": "0.8.88"}
        check_responses(ready, health, "0.8.88")
        for response, status in (
            (dict(ready, checks={"database": True, "redis": False}), health),
            (dict(ready, ready=False), health),
            (ready, dict(health, version="0.8.87")),
            (ready, dict(health, status="degraded")),
        ):
            with self.assertRaises(RuntimeError):
                check_responses(response, status, "0.8.88")
