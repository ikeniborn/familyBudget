"""Run a synthetic release exercise with isolated containers and ephemeral bind mounts."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import Mock, patch

import yaml

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = ROOT / "deploy/framework-prod"
sys.path.insert(0, str(DEPLOY))
import backup
from deploy import Deployment, Host
from drain import KEYS, Writers
from release_metadata import validate_manifest


def validate_lab(project: str, directory: Path, existing=()):
    tmp = Path(tempfile.gettempdir()).resolve()
    if (not re.fullmatch(r"fb-lab-[0-9a-f]{12}", project) or project in existing or
            directory.resolve().parent != tmp or directory.is_symlink() or not directory.is_dir()
            or any(directory.iterdir()) or directory.stat().st_mode & 0o077):
        raise ValueError("Unsafe lab scope")
    if any(key.startswith(("TELEGRAM_", "S3_", "COMPOSE_", "POSTGRES_", "ADMIN_")) or
           key in ("DATABASE_URL", "REDIS_URL", "JWT_SECRET", "API_INTERNAL_KEY", "DOCKER_HOST", "DOCKER_CONTEXT")
           for key in os.environ):
        raise ValueError("Refuse an inherited environment")


def check_reporter():
    from requests.exceptions import ProxyError
    with tempfile.TemporaryDirectory() as tmp, patch("requests.Session") as factory:
        root = Path(tmp)
        (root / ".env").write_text("MINIPC_LAN_IP=192.168.22.1\n")
        session = factory.return_value.__enter__.return_value
        session.post.side_effect = ProxyError()
        host = Host(root)
        settings = {"TELEGRAM_BOT_TOKEN": "123:synthetic", "ADMIN_TELEGRAM_ID": "123"}
        with patch.object(host, "validate", return_value={"services": {"backend": {"environment": settings}}}):
            try:
                host.notify("blocked", "a" * 40)
            except ProxyError:
                pass
            else:
                raise AssertionError("Reporter hid a proxy failure")
        session.post.assert_called_once()
        kwargs = session.post.call_args.kwargs
        assert session.trust_env is False and kwargs["proxies"] == {"https": host.proxy}
        assert kwargs["allow_redirects"] is False and kwargs["json"]["text"].endswith("a" * 40)


def check_tls(directory):
    class Probe(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    for role in ("server", "client", "unknown"):
        subprocess.run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1",
                        "-subj", "/CN=" + role, "-addext", "subjectAltName=DNS:familybudget.internal",
                        "-keyout", f"fb-{role}.key", "-out", f"fb-{role}.pem"], cwd=directory,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=True)
    with ThreadingHTTPServer(("127.0.0.1", 0), Probe) as backend:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            address = sock.getsockname()
        threading.Thread(target=backend.serve_forever, daemon=True).start()
        config = (DEPLOY / "stunnel.conf.in").read_text()
        config = config.replace("/run/credentials/familybudget-prod-ingress.service", str(directory))
        config = config.replace("@FRAMEWORK_IP@", address[0]).replace("@TLS_PORT@", str(address[1]))
        (directory / "lab.conf").write_text(config.replace("@BACKEND_PORT@", str(backend.server_port)))
        tunnel = subprocess.Popen(["stunnel", str(directory / "lab.conf")],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            for _ in range(50):
                if tunnel.poll() is not None:
                    raise RuntimeError("stunnel startup failed")
                try:
                    socket.create_connection(address, timeout=1).close()
                    break
                except ConnectionRefusedError:
                    time.sleep(0.1)
            for identity in ("client", None, "unknown"):
                ctx = ssl.create_default_context(cafile=str(directory / "fb-server.pem"))
                ctx.minimum_version = ssl.TLSVersion.TLSv1_2
                if identity:
                    ctx.load_cert_chain(directory / f"fb-{identity}.pem", directory / f"fb-{identity}.key")
                with socket.create_connection(address, timeout=3) as raw:
                    try:
                        with ctx.wrap_socket(raw, server_hostname="familybudget.internal") as conn:
                            conn.sendall(b"GET / HTTP/1.0\r\n\r\n")
                            accepted = b" 204 " in conn.recv(512)
                    except (ssl.SSLError, ConnectionResetError):
                        accepted = False
                    assert accepted == (identity == "client"), "Unexpected mTLS result"
        finally:
            tunnel.terminate()
            tunnel.wait(timeout=10)
            tunnel.stderr.close()
            backend.shutdown()


# Run this code inside each pinned image with only loopback available.
PROXY_CHECK = r"""
import asyncio, os, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
attempts, direct = [], []
class Reject(BaseHTTPRequestHandler):
    def do_CONNECT(self):
        attempts.append(self.path)
        self.send_error(502)
    def log_message(self, *args):
        pass
server = ThreadingHTTPServer(("127.0.0.1", 0), Reject)
threading.Thread(target=server.serve_forever,daemon=True).start()
os.environ.update(TELEGRAM_PROXY_URL=f"http://127.0.0.1:{server.server_port}",
    TELEGRAM_BOT_TOKEN="123:synthetic", DOMAIN="lab.invalid", ADMIN_TELEGRAM_ID="123",
    API_INTERNAL_KEY="synthetic", DATABASE_URL="postgresql+asyncpg://user:pass@localhost/db",
    CORS_ORIGINS='["https://lab.invalid"]', JWT_SECRET="synthetic" * 6)
def audit(event, args):
    if event == "socket.connect" and args[1] != server.server_address:
        direct.append(event)
    if event == "socket.getaddrinfo" and args[0] == "api.telegram.org":
        direct.append(event)
sys.addaudithook(audit)
async def failed(call):
    try:
        await call
    except Exception:
        return
    raise AssertionError("unexpected Telegram connection")
async def main():
    if sys.argv[1] == "backend":
        from backend.app.services.telegram_auth import make_telegram_client
        async with make_telegram_client() as client:
            await failed(client.get("https://api.telegram.org/bot123:synthetic/getMe"))
    else:
        from bot.bot import BotApplication
        application = BotApplication().build_application()
        await failed(application.bot.get_me())
        await failed(application.bot.get_updates(timeout=0))
asyncio.run(main())
assert not direct and attempts == ["api.telegram.org:443"] * (1 if sys.argv[1] == "backend" else 2), (direct, attempts)
"""


def check_proxies(images):
    for service in ("backend", "bot"):
        subprocess.run(["docker", "run", "--rm", "--pull", "never", "--network", "none",
                        images[service], "-c", PROXY_CHECK, service], check=True,
                       stdout=subprocess.DEVNULL, timeout=60)
    check_reporter()


def compose_lab(directory, project, images):
    services = {}
    for name in ("source", "restored", "reverse", "redis"):
        redis = name == "redis"
        path = directory / name / ("data" if redis else "postgres")
        path.mkdir(mode=0o700, parents=True)
        service = "redis" if redis else "postgresql"
        target = "/data" if redis else "/var/lib/postgresql/data"
        services[name] = {
            "image": images[service], "user": f"{os.getuid()}:{os.getgid()}", "mem_limit": "512m",
            "volumes": [f"{path}:{target}"],
            "environment": ({"REDISCLI_AUTH": "synthetic"} if redis else {
                "POSTGRES_USER": "familybudget", "POSTGRES_PASSWORD": "synthetic",
                "POSTGRES_INITDB_ARGS": "--encoding=UTF-8 --lc-collate=C --lc-ctype=C"}),
            "command": (["redis-server", "--requirepass", "synthetic", "--appendonly", "yes"] if redis else
                        ["postgres", "-c", "max_locks_per_transaction=256",
                         "-c", "shared_preload_libraries=pg_stat_statements"]),
            "healthcheck": {"test": (["CMD", "redis-cli", "ping"] if redis else
                                     ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "familybudget"]),
                            "interval": "1s", "timeout": "3s", "retries": 30},
        }
    config = directory / "compose.yaml"
    config.write_text(yaml.safe_dump({"services": services, "networks": {"default": {"internal": True}}}))
    base = ["docker-compose"] if shutil.which("docker-compose") else ["docker", "compose"]

    def compose(*args):
        return subprocess.check_output([*base, "--project-directory", str(directory), "-p", project,
                                        "-f", str(config), *args], text=True, timeout=120).strip()
    return compose


def check_worker(container):
    worker = Writers()
    worker.ids["redis"] = container
    worker.password = "synthetic"
    worker.check_redis()
    assert worker.redis("SET", KEYS[2], "busy", "EX", "30") == "OK"
    assert not worker.claim("maintenance") and not worker.release("maintenance")
    assert worker.redis("GET", KEYS[2]) == "busy"
    worker.redis("DEL", KEYS[2])
    assert worker.claim("maintenance") and worker.owned("maintenance")
    assert not worker.release("other") and worker.release("maintenance")
    worker.redis("RPUSH", KEYS[1], "synthetic")
    try:
        worker.claim("maintenance")
    except RuntimeError:
        return
    raise AssertionError("A failed queue was accepted")


def check_recovery(directory, containers, images):
    source, recovered, reverse = (containers[k] for k in ("source", "restored", "reverse"))
    uploads = directory / "source/uploads"
    uploads.mkdir()
    (uploads / "receipt").write_text("synthetic")
    backup.sql(source, """
        CREATE EXTENSION pg_stat_statements;
        CREATE EXTENSION pg_trgm;
        CREATE TABLE alembic_version(version_num text);
        INSERT INTO alembic_version VALUES ('revision');
        CREATE TABLE t_f_budget_fact(id serial PRIMARY KEY, financial_center_id integer,
                                    record_type varchar CHECK (record_type IN ('fact','plan')), amount bigint);
        INSERT INTO t_f_budget_fact(financial_center_id,record_type,amount) VALUES (1,'fact',250);
    """)
    old, candidate = [dict(prod_sha=str(i) * 40, images=images, version=f"1.0.{i}",
                           approval_run=i, approval_attempt=1) for i in (1, 2)]
    host = Mock()
    host.state = directory
    host.backup.side_effect = lambda _: backup.capture(directory / "copy", images, source=source, uploads=uploads).name
    host.restore.side_effect = lambda key, _: backup.restore(directory / key, recovered)

    def migration_failure():
        backup.sql(source, "ALTER TABLE t_f_budget_fact ADD COLUMN partial_update int")
        raise RuntimeError("Injected migration failure")

    host.migrate.side_effect = migration_failure
    deployment = Deployment(host)
    deployment.save("active", current=old, generation="source", last=[1, 1])
    try:
        deployment.apply(candidate)
    except RuntimeError as error:
        assert str(error) == "Injected migration failure"
    assert deployment.data["phase"] == "active" and deployment.data["current"] == old
    host.restore.assert_called_once()
    expected = backup.verify_set(directory / "copy")
    assert backup.audit_database(recovered) == expected["audit"]
    assert backup.audit_database(source) != expected["audit"]

    def new_write(_):
        assert json.loads((directory / "release.json").read_text())["phase"] == "activating"
        backup.sql(recovered, "INSERT INTO t_f_budget_fact(financial_center_id,record_type,amount) VALUES (1,'fact',1)")

    host.reset_mock()
    host.migrate.side_effect = None
    recovered_uploads = directory / "restored/uploads"
    host.backup.side_effect = lambda _: backup.capture(directory / "before", images, source=recovered,
                                                       uploads=recovered_uploads).name
    host.start_backend.side_effect = new_write
    host.check_private_health.side_effect = RuntimeError("Injected activation failure")
    try:
        deployment.apply(dict(candidate, approval_attempt=2))
    except RuntimeError as error:
        assert str(error) == "Injected activation failure"
    assert deployment.data["phase"] == "blocked"
    host.restore.assert_not_called()
    host.backup.side_effect = lambda _, **kw: backup.capture(directory / "after", images, source=recovered,
                                                             uploads=recovered_uploads).name
    latest = deployment.reverse(candidate["prod_sha"])
    backup.restore(directory / latest, reverse)
    assert backup.audit_database(reverse)["totals"] == [[1, "fact", 251]]
    assert (directory / "reverse/uploads/receipt").read_text() == "synthetic"


def prepare_images(images, bot_image_id=None):
    # Keep the release manifest intact for backup and recovery checks.
    prepared = images.copy()
    if bot_image_id is not None:
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", bot_image_id):
            raise ValueError("Expected the full local bot image ID")
        prepared["bot"] = bot_image_id
    for service, image in prepared.items():
        local_bot = service == "bot" and bot_image_id is not None
        result = subprocess.run(["docker", "image", "inspect", image], check=local_bot,
                                capture_output=True, timeout=30)
        if result.returncode:
            subprocess.run(["docker", "pull", "--quiet", image], check=True, timeout=240)
    return prepared


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bot-image-id", help="Use the scanned local bot image ID for the PR proxy check")
    args = parser.parse_args()
    project = "fb-lab-" + secrets.token_hex(6)
    with tempfile.TemporaryDirectory(prefix=project + "-") as tmp:
        directory = Path(tmp)
        existing = subprocess.check_output(["docker", "ps", "-a", "--format",
                                            '{{.Label "com.docker.compose.project"}}'], text=True).splitlines()
        existing += subprocess.check_output(["docker", "network", "ls", "--format",
                                             '{{.Label "com.docker.compose.project"}}'], text=True).splitlines()
        validate_lab(project, directory, existing)
        images = validate_manifest(json.loads((ROOT / "IMAGE_VERSIONS.json").read_text()))
        check_proxies(prepare_images(images, args.bot_image_id))
        print("PASS backend, bot requests, polling and reporter proxy failure")
        check_tls(directory)
        print("PASS mutual TLS and rejection of missing or untrusted certificates")
        compose = compose_lab(directory, project, images)
        try:
            compose("up", "--wait", "--wait-timeout", "90", "--pull", "never", "--no-build", "-d")
            containers = {name: compose("ps", "-q", name) for name in ("source", "restored", "reverse", "redis")}
            network, = json.loads(subprocess.check_output(["docker", "network", "inspect", project + "_default"]))
            assert network["Internal"]
            for info in json.loads(subprocess.check_output(["docker", "inspect", *containers.values()])):
                assert not info["HostConfig"]["PortBindings"]
                assert all(mount["Type"] == "bind" for mount in info["Mounts"])
            check_worker(containers["redis"])
            print("PASS busy worker, competing lease and failed queue")
            check_recovery(directory, containers, images)
            compose("restart", "reverse")
            compose("up", "-d", "--wait", "--pull", "never", "--no-build", "reverse")
            assert backup.audit_database(containers["reverse"])["totals"] == [[1, "fact", 251]]
            print("PASS failed migration, post-activation writes, reverse restore and restart")
        finally:
            compose("down", "--timeout", "15")


if __name__ == "__main__":
    main()
