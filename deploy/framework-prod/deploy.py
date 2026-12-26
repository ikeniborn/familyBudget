"""Apply a verified production decision with an explicit, durable write boundary."""

import argparse
from datetime import datetime, timezone
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

import authorize
import backup
from drain import Writers, drain, docker
from runtime import DOMAIN, PROJECT, Runtime, TelegramNetworkError

ROOT = Path("/opt/familybudget-prod")
ALEMBIC = "backend/db/migrations/alembic.ini"


def decision(release):
    return [release["approval_run"], release["approval_attempt"]]


class Host(Runtime):
    def latest(self):
        return authorize.latest()

    def resolve(self, run):
        if not run:
            raise ValueError("No completed approval")
        repo = self.state / "mirror.git"
        return authorize.approved_release(repo, authorize.fetch_tip(repo), run)

    def recheck(self, release):
        if self.resolve(self.latest()) != release:
            raise ValueError("Superseded release")

    def pull(self, release):
        self.select(release, self.generation)
        self.compose("pull", timeout=600)

    def baseline(self, current, release):
        authorize.require_forward(self.state / "mirror.git", current, release)
        backup.verify_images(current["images"])
        writers = Writers()
        writers.fence()
        self.check_bot()
        self.check_public_health()

    def drain(self):
        drain(Writers(), timeout=90)

    def drain_before_polling(self):
        drain(Writers(before_polling=True), timeout=90)

    def backup(self, current, *, before_polling=False):
        backup.verify_images(current["images"], before_polling=before_polling)
        return backup.save_both(self.root, "rollback", current["images"], self.generation)

    def require_tls(self):
        connection = HTTPSConnection(DOMAIN, timeout=15)
        try:
            connection.request("GET", "/ready")
            if connection.getresponse().status not in (502, 503, 504):
                raise RuntimeError("Expected trusted TLS with a closed tunnel")
        finally:
            connection.close()

    def restore(self, key, release):
        directory = self.root / "backups" / key
        if backup.verify_set(directory)["images"] != release["images"]:
            raise ValueError("Recovery images do not match")
        self._restore(directory)

    def initial_restore(self, key, release):
        from release_metadata import git, validate_manifest
        Writers().require_closed()
        if docker("ps", "-aq", "--filter", "label=com.docker.compose.project=" + PROJECT).strip():
            raise RuntimeError("Production project is already occupied")
        directory = self.root / "backups" / key
        data = backup.verify_set(directory)
        if backup.verify_set(self.root / "backups/fetched" / key) != data:
            raise ValueError("Local and remote recovery sets differ")
        manifest = git(self.state / "mirror.git", "show", release["prod_sha"] + "^1:IMAGE_VERSIONS.json")
        if data["images"] != validate_manifest(json.loads(manifest)):
            raise ValueError("Unexpected cloud release")
        self._restore(directory)
        backup.health_copy(directory, self.root / "backups")

    def _restore(self, directory):
        if (self.root / "data" / self.generation).exists():
            raise ValueError("Storage generation already exists")
        self.up("postgres", "redis")
        backup.restore(directory, backup.POSTGRES)

    def check_storage(self):
        generation = self.root / "data" / self.generation
        if (not (generation / "postgres/PG_VERSION").is_file() or
                not (generation / "redis/appendonlydir").is_dir() or not (generation / "uploads").is_dir()):
            raise RuntimeError("Missing persistent data")
        self.up("postgres", "redis")
        count = self.compose("exec", "-T", "redis", "redis-cli", "--raw", "EVAL",
                             "return redis.call('LLEN', KEYS[1]) + redis.call('LLEN', KEYS[2])",
                             "2", "write_queue:facts", "write_queue:facts:failed", capture_output=True)
        if count.stdout.strip() != b"0":
            raise RuntimeError("Unexpected pending or failed work")

    def verify_schema(self):
        code = ("from alembic.config import Config\nfrom alembic.script import ScriptDirectory\n"
                f"print(ScriptDirectory.from_config(Config('{ALEMBIC}')).get_current_head())")
        result = self.compose("run", "-T", "--rm", "--no-deps", "--pull", "never", "backend",
                              "-c", code, capture_output=True, text=True)
        actual = backup.sql(backup.POSTGRES, "SELECT version_num FROM alembic_version")
        if not actual or result.stdout.strip() != actual:
            raise ValueError("Database is not at the release head")

    def migrate(self):
        self.check_storage()
        self.compose("run", "-T", "--rm", "--no-deps", "--pull", "never", "backend",
                     "-m", "alembic", "-c", ALEMBIC, "upgrade", "head", timeout=600)
        self.verify_schema()

    def notify(self, status, sha):
        import requests

        env = self.validate(self.images)["services"]["backend"]["environment"]
        token = env["TELEGRAM_BOT_TOKEN"]
        message = {"chat_id": env["ADMIN_TELEGRAM_ID"], "text": f"FamilyBudget production {status} {sha}"}
        with requests.Session() as session:
            session.trust_env = False
            response = session.post("https://api.telegram.org/bot" + token + "/sendMessage", json=message,
                                    proxies={"https": self.proxy}, allow_redirects=False, timeout=15)
            if response.status_code != 200 or not response.json().get("ok"):
                raise RuntimeError("Notification failed")

    def resume_guard(self, current):
        Writers().require_closed()
        backup.verify_images(current["images"])
        for service in ("backend", "bot"):
            info = Writers().inspect(service)
            if info["State"]["Running"] or info["HostConfig"]["RestartPolicy"]["Name"] != "no":
                raise RuntimeError("Unexpected writer before resume")


class Deployment:
    def __init__(self, runtime):
        self.runtime = runtime
        self.path = runtime.state / "release.json"
        self.data = json.loads(self.path.read_text()) if self.path.exists() else {"phase": "inactive"}

    def save(self, phase: str, **fields):
        record = dict(self.data, **fields, phase=phase, updated=datetime.now(timezone.utc).isoformat())
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as tmp:
            try:
                tmp.write(json.dumps(record, sort_keys=True).encode())
                tmp.flush()
                os.fsync(tmp.fileno())
                os.replace(tmp.name, self.path)
                self.data = record
                fd = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            finally:
                Path(tmp.name).unlink(missing_ok=True)

    def report(self, status, sha, detail=None):
        # Release decisions can arrive between two polls of the same incident.
        monitoring = status in ("unhealthy", "recovered")
        fields = {}
        if monitoring:
            fields.update(unhealthy=status == "unhealthy", monitor_detail=detail, monitor_pending=True)
        self.save(self.data["phase"], decision=status, decision_sha=sha, notified=False, **fields)
        try:
            self.runtime.notify(f"{status}: {detail}" if monitoring else status, sha)
        except Exception:
            print("Notification failed. The private journal retains the decision.", file=sys.stderr)
        else:
            if monitoring:
                fields["monitor_pending"] = False
            self.save(self.data["phase"], notified=True, **fields)

    def _active(self):
        if self.data["phase"] != "active":
            raise RuntimeError("Only a committed active release permits this operation")
        current = self.data["current"]
        self.runtime.select(current, self.data["generation"])
        return current

    def _monitor_bot(self):
        try:
            self.runtime.check_bot()
        except TelegramNetworkError:
            print("Telegram network check failed, retrying getMe once", file=sys.stderr)
            self.runtime.check_telegram("bot")

    def _monitor(self, current):
        failures = {}
        for component, check in (("site", self.runtime.check_public_health), ("bot", self._monitor_bot)):
            try:
                check()
            except Exception as exc:
                label = "Telegram network" if isinstance(exc, TelegramNetworkError) else component
                failures[component] = f"{label} check failed"
                # Subprocess arguments, stderr and exception text can contain credentials.
                reason = type(exc).__name__
                if isinstance(exc, subprocess.CalledProcessError):
                    reason += f" exit={exc.returncode}"
                print(f"{label} check failed: {reason}", file=sys.stderr)

        sha = current["prod_sha"]
        if failures:
            detail = ", ".join(failures.get(name, f"{name} OK") for name in ("bot", "site"))
            if self.data.get("monitor_detail") != detail or self.data.get("monitor_pending"):
                self.report("unhealthy", sha, detail)
            raise RuntimeError("Active release check failed")
        if self.data.get("unhealthy") or self.data.get("monitor_pending"):
            self.report("recovered", sha, "bot and site OK")

    def poll(self):
        current = self._active()
        try:
            run = self.runtime.latest()
        except Exception:
            self._monitor(current)
            raise
        if not run or [run["id"], run["run_attempt"]] <= self.data["last"]:
            self._monitor(current)
            return
        try:
            release = self.runtime.resolve(run)
        except Exception:
            self.save("active", last=[run["id"], run["run_attempt"]])
            self.report("blocked", authorize.sha(run["head_sha"]))
            raise
        self.apply(release)

    def apply(self, release: dict) -> None:
        current = self._active()
        sha = release["prod_sha"]
        if decision(release) <= self.data["last"]:
            return
        if sha == current["prod_sha"]:
            self.save("active", last=decision(release))
            self._monitor(current)
            return
        try:
            self.runtime.pull(release)
            self.runtime.recheck(release)
            self.runtime.select(current, self.data["generation"])
            self.runtime.baseline(current, release)
        except Exception:
            self.save("active", last=decision(release))
            self.report("blocked", sha)
            raise

        self.save("quiescing", candidate=release, last=decision(release), backup_key=None)
        try:
            self.runtime.close_ingress()
            self.runtime.drain()
            self.save("backup")
            key = self.runtime.backup(current)
            self.save("migrating", backup_key=key)
            self.runtime.select(release, self.data["generation"])
            self.runtime.migrate()
        except Exception:
            if self.data["phase"] == "migrating":
                try:
                    self._recover(current)
                except Exception:
                    self._block(sha)
                    raise
                self.report("failed", sha)
            else:
                self._block(sha)
            raise
        self._start_candidate(release)

    def _recover(self, current):
        generation = "recovered-" + secrets.token_hex(8)
        self.save("recovering", generation=generation)
        self.runtime.select(current, generation)
        self.runtime.restore(self.data["backup_key"], current)
        self.runtime.verify_schema()
        self._activate(current)

    def _block(self, sha):
        failed_phase = self.data["phase"]
        self.save("blocked", failed_phase=failed_phase)
        try:
            self.runtime.close_ingress()
        finally:
            self.report("blocked", sha)

    def prepare(self, release, key):
        if self.data["phase"] != "inactive" or not backup.KEY.fullmatch(key) or not key.startswith("rollback/"):
            raise RuntimeError("Expected a first frozen production transfer")
        generation = "first-" + secrets.token_hex(8)
        self.runtime.select(release, generation)
        self.runtime.recheck(release)
        self.save("restoring", generation=generation, backup_key=key, candidate=release, last=decision(release))
        try:
            self.runtime.initial_restore(key, release)
            self.save("migrating")
            self.runtime.migrate()
            self.save("prepared")
        except Exception:
            self._block(release["prod_sha"])
            raise

    def activate_initial(self, sha):
        if self.data["phase"] != "prepared" or self.data["candidate"]["prod_sha"] != sha:
            raise RuntimeError("Prepare and approve this exact production revision first")
        release = self.data["candidate"]
        self.runtime.select(release, self.data["generation"])
        self.runtime.require_tls()
        self.runtime.check_storage()
        self.runtime.verify_schema()
        self.runtime.recheck(release)
        self._start_candidate(release)

    def _start_candidate(self, release):
        try:
            self._activate(release)
        except Exception:
            self._block(release["prod_sha"])
            raise
        self.report("applied", release["prod_sha"])

    def _activate(self, release):
        previous = self.data.get("current")
        if previous == release:
            previous = self.data.get("previous")
        self.save("activating", starting=release, bot_attempted=False)
        self.runtime.start_backend(release["images"])
        self.runtime.check_private_health()
        self.runtime.open_ingress()
        self.runtime.check_public_health()
        self.save("activating", bot_attempted=True)
        self.runtime.start_bot(release["images"])
        self.runtime.check_bot()
        self.save("active", current=release, previous=previous, candidate=None, starting=None,
                  unhealthy=False, monitor_detail=None, monitor_pending=False, failed_phase=None)

    def resume(self) -> None:
        current = self._active()
        self.runtime.resume_guard(current)
        try:
            self.runtime.check_storage()
            self.runtime.verify_schema()
            self._activate(current)
        except Exception:
            self._block(current["prod_sha"])
            raise

    def reverse(self, sha):
        before_polling = False
        if self.data["phase"] == "blocked" and self.data.get("failed_phase") == "activating":
            release = self.data["starting"]
            before_polling = self.data["bot_attempted"] is False
        else:
            release = self._active()
        if release["prod_sha"] != sha:
            raise RuntimeError("Unexpected reverse-transfer source")
        self.runtime.select(release, self.data["generation"])
        self.save("quiescing", reversing=release)
        try:
            self.runtime.close_ingress()
            if before_polling:
                self.runtime.drain_before_polling()
            else:
                self.runtime.drain()
            self.save("backup")
            key = self.runtime.backup(release, before_polling=True) if before_polling else self.runtime.backup(release)
            self.save("fenced", backup_key=key)
            return key
        except Exception:
            self._block(sha)
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    for option in ("check", "stage", "poll", "resume"):
        modes.add_argument("--" + option, action="store_true")
    modes.add_argument("--prepare-initial", nargs=2, metavar=("SHA", "SET"))
    modes.add_argument("--activate-initial", metavar="SHA")
    modes.add_argument("--reverse", metavar="SHA")
    args = parser.parse_args()
    host = Host(ROOT)
    with backup.lock(host.state):
        deployment = Deployment(host)
        if args.poll:
            deployment.poll()
        elif args.resume:
            deployment.resume()
        elif args.reverse:
            print("Fenced. Transfer verified set", deployment.reverse(args.reverse))
        elif args.activate_initial:
            deployment.activate_initial(args.activate_initial)
        else:
            release = host.resolve(host.latest())
            if args.stage:
                host.pull(release)
            if args.prepare_initial:
                sha, key = args.prepare_initial
                if sha != release["prod_sha"]:
                    raise ValueError("Unexpected production release")
                deployment.prepare(release, key)
            print(json.dumps(release, sort_keys=True))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except Exception as exc:
        sys.exit("Deployment stopped: " + type(exc).__name__)
