"""Control the installed Framework stack. Keep rendered secrets out of logs."""

from http.client import HTTPConnection, HTTPSConnection
from ipaddress import IPv4Address, IPv4Network
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

PROJECT = "familybudget-prod"
DOMAIN = "fb.ikeniborn.ru"
INGRESS = PROJECT + "-ingress.service"
SERVICES = {"postgres": "postgresql", "redis": "redis", "backend": "backend", "bot": "bot"}


def lan_address(value):
    address = IPv4Address(value)
    if not any(address in IPv4Network(net) for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")):
        raise ValueError("Expected a private IPv4 address")
    return str(address)


def check_images(images):
    if set(images) != set(SERVICES.values()):
        raise ValueError("Incomplete production release")
    for key, image in images.items():
        if not re.fullmatch(r"ghcr\.io/ikeniborn/familybudget-" + key + r"@sha256:[0-9a-f]{64}", image):
            raise ValueError("Invalid production image")


def validate_model(model: dict, images: dict, proxy: str) -> None:
    check_images(images)
    services = model["services"]
    if model["name"] != PROJECT or services.keys() != SERVICES.keys():
        raise ValueError("Unexpected Compose project or services")
    for name, service in services.items():
        if (service.get("image") != images[SERVICES[name]] or "build" in service or
                "network_mode" in service or not service.get("mem_limit") or not service.get("cpus")):
            raise ValueError("Unsafe service definition")
        if name != "backend" and service.get("ports"):
            raise ValueError("Unexpected published port")
        env = service["environment"]
        if any(key.startswith("S3_") or key.upper() in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY") for key in env):
            raise ValueError("Unexpected environment setting")
        if name in ("bot", "backend"):
            if service.get("restart") != "no" or env.get("TELEGRAM_PROXY_URL") != proxy:
                raise ValueError("Invalid writer policy or Telegram route")
    ports = services["backend"].get("ports", [])
    if (len(ports) != 1 or ports[0].get("host_ip") != "127.0.0.1" or ports[0].get("target") != 8000
            or not str(ports[0].get("published")).isdigit() or not 1 <= int(ports[0]["published"]) <= 65535):
        raise ValueError("Expected a single backend loopback port")


def check_responses(ready, health, version):
    if (not ready.get("ready") or ready.get("checks") != {"database": True, "redis": True} or
            health.get("status") != "healthy" or health.get("version") != version):
        raise RuntimeError("Unexpected release or unhealthy dependencies")


class TelegramNetworkError(RuntimeError):
    """The in-container getMe request failed at the transport layer."""


TELEGRAM_PROBE = """
import httpx, os, sys
env = os.environ
if env["TELEGRAM_PROXY_URL"] != sys.argv[1]:
    sys.exit(1)
with httpx.Client(proxy=sys.argv[1], trust_env=False, timeout=10) as client:
    try:
        result = client.get("https://api.telegram.org/bot" + env["TELEGRAM_BOT_TOKEN"] + "/getMe")
    except (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError, httpx.ProxyError):
        sys.exit(75)
    if result.status_code != 200 or not result.json().get("ok"):
        sys.exit(1)
"""


class Runtime:
    def __init__(self, root: Path):
        self.root = root.resolve()
        self.state = self.root / "release-state"
        self.images = {}
        self.version = ""
        self.generation = "initial"

    def select(self, release, generation):
        check_images(release["images"])
        if (not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", generation) or
                not re.fullmatch(r"\d+\.\d+\.\d+", release["version"])):
            raise ValueError("Invalid data generation or version")
        self.images = release["images"]
        self.generation = generation
        self.version = release["version"]

    @property
    def proxy(self):
        values = re.findall(r"^MINIPC_LAN_IP=(.*)$", (self.root / ".env").read_text(), re.MULTILINE)
        if len(values) != 1:
            raise ValueError("Missing or repeated Mini PC address")
        return f"http://{lan_address(values[0])}:18888"

    def compose(self, *args, images=None, **kwargs):
        images = self.images if images is None else images
        check_images(images)
        if args[0] != "config":
            if not self.version:
                raise ValueError("Select a verified version first")
            self.validate(images)
        cmd = ["docker-compose"] if shutil.which("docker-compose") else ["docker", "compose"]
        env = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ}
        env.update({k.upper() + "_IMAGE": image for k, image in images.items()})
        env.update(DATA_GENERATION=self.generation, VERSION=self.version)
        cmd.extend(["--project-directory", str(self.root), "-p", PROJECT, "--env-file",
                    str(self.root / ".env"), "-f", str(self.root / "compose.yaml"), *args])
        if not kwargs.get("capture_output"):
            kwargs.setdefault("stdout", subprocess.DEVNULL)
            kwargs.setdefault("stderr", subprocess.PIPE)
        kwargs.setdefault("timeout", 240)
        return subprocess.run(cmd, check=True, env=env, **kwargs)

    def validate(self, images):
        proxy = self.proxy
        model = json.loads(self.compose("config", "--format", "json", images=images, capture_output=True).stdout)
        validate_model(model, images, proxy)
        return model

    def up(self, *services, images=None):
        self.compose("up", "-d", "--wait", "--wait-timeout", "180", "--pull", "never",
                     "--no-build", "--no-deps", *services, images=images)

    def start_backend(self, images):
        self.up("backend", images=images)

    def start_bot(self, images):
        self.up("bot", images=images)

    def check_telegram(self, service):
        try:
            self.compose("exec", "-T", service, "/usr/bin/python3.11", "-c", TELEGRAM_PROBE,
                         self.proxy, timeout=30)
        except subprocess.CalledProcessError as exc:
            if exc.returncode == 75 and TELEGRAM_PROBE in exc.cmd:
                raise TelegramNetworkError() from exc
            raise

    def check_bot(self):
        cid = self.compose("ps", "-q", "bot", capture_output=True, text=True).stdout.strip()
        started, health = subprocess.check_output(
            ["docker", "inspect", "-f", "{{.State.StartedAt}} {{.State.Health.Status}}", cid],
            timeout=10, text=True).split()
        logs = subprocess.check_output(["docker", "logs", "--since", started, cid],
                                       stderr=subprocess.STDOUT, timeout=15)
        if health != "healthy" or b"Bot started (polling mode)" not in logs:
            raise RuntimeError("Bot polling is unconfirmed")
        self.check_telegram("bot")

    def _health(self, connection):
        def read(path):
            connection.request("GET", path, headers={"Host": DOMAIN, "X-Forwarded-Proto": "https"})
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError("Health endpoint unavailable")
            return json.loads(response.read())

        try:
            check_responses(read("/ready"), read("/health"), self.version)
        finally:
            connection.close()

    def check_private_health(self):
        model = self.validate(self.images)
        port = int(model["services"]["backend"]["ports"][0]["published"])
        self._health(HTTPConnection("127.0.0.1", port, timeout=10))
        self.check_telegram("backend")

    def check_public_health(self):
        self._health(HTTPSConnection(DOMAIN, timeout=15))

    def open_ingress(self):
        subprocess.run(["systemctl", "start", INGRESS], check=True, timeout=30)

    def close_ingress(self):
        subprocess.run(["systemctl", "stop", INGRESS], check=True, timeout=30)
