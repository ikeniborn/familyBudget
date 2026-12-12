"""Fence writers and prove that no accepted write is in transit before a snapshot."""

import argparse
from collections import Counter
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time
from urllib.parse import unquote, urlsplit

from backup import lock, sql, verify_images
from runtime import INGRESS, PROJECT

KEYS = ("write_queue:facts", "write_queue:facts:failed", "write_queue:facts:lock")
CLAIM = """
if redis.call('LLEN', KEYS[2]) ~= 0 then return -1 end
if redis.call('LLEN', KEYS[1]) ~= 0 then return 0 end
if redis.call('GET', KEYS[3]) == ARGV[1] then return 1 end
if redis.call('SET', KEYS[3], ARGV[1], 'NX', 'EX', 180) then return 1 end
return 0
"""
OWNED = """
if redis.call('GET', KEYS[3]) ~= ARGV[1] or redis.call('PTTL', KEYS[3]) <= 0
    or redis.call('LLEN', KEYS[1]) ~= 0 or redis.call('LLEN', KEYS[2]) ~= 0 then return 0 end
"""
RELEASE = OWNED + "return redis.call('DEL', KEYS[3])"


def drain(runtime, timeout: int) -> None:
    runtime.require_closed()
    runtime.fence()
    runtime.stop_bot()
    deadline = time.monotonic() + timeout
    owner = secrets.token_hex(24)
    while time.monotonic() < deadline:
        if runtime.claim(owner):
            try:
                if not runtime.clear(False):
                    time.sleep(0.25)
                    continue
                if not runtime.owned(owner):
                    raise RuntimeError("Maintenance lock lost before shutdown")
                runtime.stop_backend()
                if not runtime.owned(owner) or not runtime.clear(True):
                    raise RuntimeError("Writer shutdown is uncertain")
                runtime.require_closed()
                return
            finally:
                if not runtime.release(owner):
                    raise RuntimeError("Lost maintenance ownership or late queue entry")
        time.sleep(0.05)
    raise RuntimeError("Writers did not drain in time")


def settled(logs):
    def requests(prefix):
        return Counter(re.findall(prefix + rb".*?request_id=([a-zA-Z0-9-]+)", logs))
    accepted = requests(rb"\[WRITE-BEHIND\] Queued fact creation:")
    processed = requests(rb"Write-behind processed:")
    return (accepted == processed and all(total == 1 for total in processed.values())
            and logs.count(b"[WRITE-BEHIND] Queued fact creation:") == len(accepted)
            and logs.count(b"Write-behind processed:") == len(processed))


def bot_finished(logs):
    # The legacy module logger does not emit __main__ INFO lines. Bot stopped
    # follows updater.stop(), application.stop() and application.shutdown().
    return bool(re.search(rb"Stopping bot\.\.\..*Bot stopped.*API Client closed", logs, re.S)
                and b"Bot started (polling mode)" not in logs)


def docker(*args, **kwargs):
    return subprocess.check_output(["docker", *args], stderr=subprocess.STDOUT,
                                   timeout=kwargs.pop("timeout", 30), **kwargs)


class Writers:
    project = PROJECT
    services = ("backend", "bot", "redis", "postgres")
    legacy = False

    def __init__(self, *, before_polling=False):
        self.ids = {}
        self.before_polling = before_polling
        if before_polling and self.legacy:
            raise ValueError("Cloud polling requires a full drain")
        self.writers = ("backend",) if before_polling else ("backend", "bot")

    def name(self, service):
        return f"{PROJECT}-{service}-1"

    def inspect(self, service):
        return json.loads(docker("inspect", self.ids.get(service, self.name(service))))[0]

    def inventory(self):
        for service in self.services:
            if service == "bot" and self.before_polling:
                continue
            info = self.inspect(service)
            labels = info["Config"]["Labels"]
            if (labels.get("com.docker.compose.project") != self.project or
                    labels.get("com.docker.compose.service") != service):
                raise RuntimeError("Unexpected writer stack")
            self.ids[service] = info["Id"]
        env = dict(item.split("=", 1) for item in self.inspect("backend")["Config"]["Env"])
        self.workers = int(env["WORKERS"])
        redis = urlsplit(env["REDIS_URL"])
        if (env["WRITE_BEHIND_ENABLED"].lower() != "true" or redis.hostname != "redis"
                or redis.path != "/0" or not redis.password or self.workers < 1):
            raise RuntimeError("Unexpected write-behind settings")
        self.password = unquote(redis.password)

    def require_closed(self):
        state = subprocess.check_output(["systemctl", "show", INGRESS, "-p", "LoadState", "-p", "ActiveState"],
                                        text=True, timeout=15)
        if set(state.splitlines()) != {"ActiveState=inactive", "LoadState=loaded"}:
            raise RuntimeError("Production tunnel must be closed")

    def fence(self):
        self.inventory()
        for service in self.writers:
            info = self.inspect(service)
            if info["HostConfig"]["RestartPolicy"]["Name"] != "no" or not info["State"]["Running"]:
                raise RuntimeError("Writer is unfenced or already stopped")
        self.check_redis()

    def redis(self, *args):
        env = {**os.environ, "REDISCLI_AUTH": self.password}
        return docker("exec", "-e", "REDISCLI_AUTH", self.ids["redis"], "redis-cli", "--raw",
                      *args, env=env, text=True, timeout=10).strip()

    def check_redis(self):
        if not {"evicted_keys:0", "aof_enabled:1", "aof_last_write_status:ok"} <= set(self.redis("INFO").splitlines()):
            raise RuntimeError("Redis persistence or eviction state is uncertain")

    def claim(self, owner):
        # The worker immediately reacquires the lock after each one-second BLPOP.
        # Reuse one Redis connection to observe the short interval between owners.
        values = self.redis("-r", "500", "-i", "0.002", "EVAL", CLAIM, "3", *KEYS, owner).splitlines()
        if not values or set(values) - {"0", "1"}:
            raise RuntimeError("Failed queue or unavailable Redis")
        return values[-1] == "1"

    def owned(self, owner):
        return self.redis("EVAL", OWNED + "return 1", "3", *KEYS, owner) == "1"

    def release(self, owner):
        return self.redis("EVAL", RELEASE, "3", *KEYS, owner) == "1"

    def clear(self, stopped):
        self.check_redis()
        if self.before_polling:
            self.require_no_bot()
        for service in self.writers:
            info = self.inspect(service)
            expected = service == "backend" and not stopped
            if (info["State"]["Running"] != expected or info["HostConfig"]["RestartPolicy"]["Name"] != "no"
                    or self.ids[service] != json.loads(docker("inspect", self.name(service)))[0]["Id"]):
                raise RuntimeError("Unexpected writer ownership")
        logs = docker("logs", self.ids["backend"])
        if not settled(logs):
            raise RuntimeError("Unreconciled accepted writes")
        query = """SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
                     AND pid <> pg_backend_pid() AND backend_type = 'client backend' AND xact_start IS NOT NULL)
                   + (SELECT count(*) FROM pg_prepared_xacts WHERE database=current_database())"""
        return sql(self.ids["postgres"], query) == "0"

    def require_no_bot(self):
        if docker("ps", "-q", "--filter", "label=com.docker.compose.project=" + self.project,
                  "--filter", "label=com.docker.compose.service=bot").strip():
            raise RuntimeError("Unexpected polling process")

    def stop_bot(self):
        if self.before_polling:
            self.require_no_bot()
            return
        cid = self.ids["bot"]
        since = datetime.now(timezone.utc).isoformat()
        docker("kill", "--signal", "TERM", cid)
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            logs = docker("logs", "--since", since, cid)
            state = self.inspect("bot")["State"]
            if bot_finished(logs):
                if not state["Running"] and state["ExitCode"] == 0:
                    return
                if state["Running"] and self.legacy:
                    # Only the cloud image waits forever after full cleanup.
                    docker("kill", "--signal", "KILL", cid)
                    if not self.inspect("bot")["State"]["Running"]:
                        return
            time.sleep(0.5)
        raise RuntimeError("Cannot prove polling and handlers stopped")

    def stop_backend(self):
        cid = self.ids["backend"]
        since = datetime.now(timezone.utc).isoformat()
        docker("kill", "--signal", "TERM", cid)
        status = docker("wait", cid, timeout=70).strip()
        logs = docker("logs", "--since", since, cid)
        # The loop also logs "stopped: worker_id=..." before stop_worker returns.
        completed = re.findall(rb"Write-behind worker stopped(?!:)", logs)
        if status not in (b"0", b"143") or len(completed) != self.workers:
            raise RuntimeError("Backend workers did not stop cleanly")


class Cloud(Writers):
    project = "budget"
    services = (*Writers.services, "traefik")
    legacy = True

    def name(self, service):
        return "familybudget-" + service

    def require_closed(self):
        info = self.inspect("traefik")
        if info["State"]["Running"] or info["HostConfig"]["RestartPolicy"]["Name"] != "no":
            raise RuntimeError("Cloud ingress must be stopped and fenced")

    def prepare(self, state):
        from release_metadata import validate_manifest
        images = validate_manifest(json.loads(Path("/opt/budget/IMAGE_VERSIONS.json").read_text()))
        verify_images(images, cloud=True)
        self.inventory()
        self.check_redis()
        if self.redis("LLEN", KEYS[1]) != "0":
            raise RuntimeError("Failed queue must be resolved before the freeze")
        policies = {}
        for service in ("backend", "bot", "traefik"):
            info = self.inspect(service)
            if info["State"]["Health"]["Status"] != "healthy":
                raise RuntimeError("Unhealthy cloud baseline")
            policies[service] = info["HostConfig"]["RestartPolicy"]
        with (state / "cloud-fence.json").open("x") as stream:
            json.dump(dict(ids=self.ids, policies=policies, images=images), stream)
            stream.flush()
            os.fsync(stream.fileno())
        docker("update", "--restart=no", *(self.ids[service] for service in policies))
        docker("stop", "--timeout", "30", self.ids["traefik"], timeout=45)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cloud-freeze", type=Path, required=True, metavar="STATE")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        with lock(args.cloud_freeze):
            cloud = Cloud()
            cloud.prepare(args.cloud_freeze)
            drain(cloud, timeout=90)
            print("Cloud ingress and writers fenced. Queues and transactions drained.")
    except Exception as exc:
        sys.exit("Cloud freeze blocked: " + type(exc).__name__)
