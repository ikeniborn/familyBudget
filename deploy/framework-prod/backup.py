"""Capture, publish and restore private PostgreSQL and uploads recovery sets."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile

from runtime import check_images

ROOT = Path("/opt/familybudget-prod")
POSTGRES = "familybudget-prod-postgres-1"
FILES = ("database.sql.gz", "uploads.tar", "manifest.json", "COMPLETE")
KEY = re.compile(r"(daily|rollback|rehearsal)/(\d{8}_\d{6})-[a-f0-9]{8}")
PG = ["-U", "familybudget", "-d", "familybudget"]
AUDIT = Path(__file__).with_name("audit.sql").read_text()


@contextmanager
def lock(state):
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state / "operation.lock").open("a") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def sql(container, query):
    return subprocess.check_output(
        ["docker", "exec", "-i", container, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", *PG],
        input=query, text=True, stderr=subprocess.PIPE, timeout=120).strip()


def check_audit(audit):
    db = audit["db"]
    if (db["version"] != 16 or db["encoding"] != "UTF8" or db["collation"] != "C" or db["ctype"] != "C"
            or not {"pg_stat_statements", "pg_trgm"} <= db["extensions"].keys()
            or not db["revision"] or not db["schema"] or "t_f_budget_fact" not in audit["tables"]
            or db["sequence_count"] != len(audit["sequences"]) or not isinstance(audit["totals"], list)):
        raise ValueError("Unexpected database or incomplete audit")
    for name, sequence in audit["sequences"].items():
        # AISettingsService creates exactly one row with an explicit ID.
        if (name == "t_d_ai_settings_id_seq" and audit["tables"].get("t_d_ai_settings") == 1
                and sequence == dict(last=1, called=False, step=1, max_id=1)):
            continue
        next_id = sequence["last"] + (sequence["step"] if sequence["called"] else 0)
        if sequence["step"] <= 0 or (sequence["max_id"] is not None and next_id <= sequence["max_id"]):
            raise ValueError("Unsafe sequence state")


def constraint_digest(definition):
    """Canonicalize the two PG16 serializations of text ANY over literal varchar lists."""
    item = r"\('[a-z_]+'::character varying\)::text"

    def array_cast(match):
        values = re.sub(r"\(('[a-z_]+'::character varying)\)::text", r"\1", match[1])
        return f"= ANY ((ARRAY[{values}])::text[])"

    normalized = re.sub(rf"= ANY \(ARRAY\[({item}(?:, {item})*)\]\)", array_cast, definition)
    return hashlib.sha256(normalized.encode()).hexdigest()


def audit_database(container, snapshot=None):
    query = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n"
    if snapshot:
        if not re.fullmatch(r"[A-F0-9-]+", snapshot):
            raise ValueError("Invalid snapshot")
        query += f"SET TRANSACTION SNAPSHOT '{snapshot}';\n"
    result = {"tables": {}, "sequences": {}, "checks": {}}
    for line in sql(container, query + AUDIT + "\nCOMMIT;\n").splitlines():
        group, *values = json.loads(line)
        if len(values) == 1:
            result[group] = values[0]
        elif group == "checks":
            result[group][values[0]] = constraint_digest(values[1])
        else:
            result[group][values[0]] = values[1]
    check_audit(result)
    return result


@contextmanager
def snapshot_of(container):
    cmd = ["docker", "exec", "-i", container, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", *PG]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True) as exporter:
        exporter.stdin.write("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT pg_export_snapshot();\n")
        exporter.stdin.flush()
        snapshot = exporter.stdout.readline().strip()
        try:
            if not snapshot:
                raise RuntimeError("Cannot export PostgreSQL snapshot")
            yield snapshot
        finally:
            exporter.stdin.close()
            if exporter.wait(timeout=15):
                raise RuntimeError("PostgreSQL export session failed")


def tree(uploads):
    if not uploads.is_dir() or uploads.is_symlink():
        raise ValueError("Missing or unsafe uploads directory")
    result = {}
    for path in sorted(uploads.rglob("*")):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError("Unsupported uploads entry")
        result[str(path.relative_to(uploads))] = None if path.is_dir() else digest(path)
    return result


def archive(uploads, path):
    with tarfile.open(path, "w", dereference=True) as output:
        for name in tree(uploads):
            output.add(uploads / name, arcname=name, recursive=False)


def archived_tree(path):
    result = {}
    with tarfile.open(path, "r:") as entries:
        for entry in entries:
            name = PurePosixPath(entry.name)
            if (name.is_absolute() or ".." in name.parts or not name.parts or str(name) in result
                    or not (entry.isfile() or entry.isdir())):
                raise ValueError("Unsafe uploads archive")
            if entry.isdir():
                result[str(name)] = None
            else:
                with entries.extractfile(entry) as stream:
                    result[str(name)] = hashlib.file_digest(stream, "sha256").hexdigest()
    return result


def verify_dump(path):
    with gzip.open(path, "rb") as stream:
        tail = b""
        while block := stream.read(1024 * 1024):
            tail = (tail + block)[-4096:]
        if b"-- PostgreSQL database dump complete" not in tail:
            raise ValueError("Incomplete SQL dump")


def seal(directory, images, snapshot, audit):
    check_images(images)
    check_audit(audit)
    dump = directory / "database.sql.gz"
    verify_dump(dump)
    uploads = directory / "uploads.tar"
    metadata = dict(images=images, snapshot=snapshot, audit=audit, uploads=archived_tree(uploads),
                    database_sha256=digest(dump), uploads_sha256=digest(uploads))
    manifest = directory / "manifest.json"
    manifest.write_text(json.dumps(metadata, sort_keys=True))
    (directory / "COMPLETE").write_text(digest(manifest))


def verify_set(directory: Path) -> dict:
    if (directory.is_symlink() or any((directory / f).is_symlink() or not (directory / f).is_file()
                                     for f in FILES)):
        raise ValueError("Missing recovery files")
    dump, uploads, manifest, marker = (directory / f for f in FILES)
    if digest(manifest) != marker.read_text():
        raise ValueError("Incomplete or corrupt manifest")
    data = json.loads(manifest.read_text())
    check_images(data["images"])
    check_audit(data["audit"])
    if digest(dump) != data["database_sha256"] or digest(uploads) != data["uploads_sha256"]:
        raise ValueError("Recovery checksum mismatch")
    verify_dump(dump)
    if archived_tree(uploads) != data["uploads"]:
        raise ValueError("Uploads mismatch")
    return data


def capture(destination: Path, images: dict, *, source=POSTGRES, uploads=None) -> Path:
    check_images(images)
    if uploads is None:
        state = json.loads((ROOT / "release-state/release.json").read_text())
        uploads = ROOT / "data" / state["generation"] / "uploads"
    destination.mkdir(mode=0o700, parents=True)
    before = tree(uploads)
    with snapshot_of(source) as snapshot:
        audit = audit_database(source, snapshot)
        cmd = ["docker", "exec", source, "pg_dump", *PG, "--snapshot", snapshot, "--no-owner", "--no-acl"]
        with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as pg:
            with gzip.open(destination / "database.sql.gz", "xb", compresslevel=5) as dump:
                shutil.copyfileobj(pg.stdout, dump)
            if pg.wait(timeout=30):
                raise RuntimeError("pg_dump failed")
        if audit_database(source, snapshot) != audit:
            raise ValueError("Sequence changed during capture")
    archive(uploads, destination / "uploads.tar")
    if tree(uploads) != before or archived_tree(destination / "uploads.tar") != before:
        raise ValueError("Uploads changed during capture")
    seal(destination, images, snapshot, audit)
    verify_set(destination)
    return destination


def target_uploads(target):
    info, = json.loads(subprocess.check_output(["docker", "inspect", target], timeout=15))
    labels = info["Config"]["Labels"]
    project = labels.get("com.docker.compose.project", "")
    if not re.fullmatch(r"familybudget-(prod|rehearsal|cloud-recovery)|fb-lab-[0-9a-f]{12}", project):
        raise ValueError("Unknown restore project")
    mounts = [m for m in info["Mounts"] if m["Destination"] == "/var/lib/postgresql/data" and m["Type"] == "bind"]
    if len(mounts) != 1 or info["HostConfig"]["PortBindings"]:
        raise ValueError("Expected private PostgreSQL storage")
    path = Path(mounts[0]["Source"])
    if path.name != "postgres" or path.resolve() != path:
        raise ValueError("Unexpected restore path")
    return path.parent / "uploads"


def restore(directory: Path, target: str) -> None:
    data = verify_set(directory)
    uploads = target_uploads(target)
    if uploads.is_symlink() or (uploads.exists() and any(uploads.iterdir())):
        raise ValueError("Occupied uploads directory")
    if sql(target, "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace") != "0":
        raise ValueError("Occupied database")
    cmd = ["docker", "exec", "-i", target, "psql", "-Xq", "-v", "ON_ERROR_STOP=1",
           "--single-transaction", *PG, "-f", "-"]
    with gzip.open(directory / "database.sql.gz", "rb") as dump, subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as pg:
        shutil.copyfileobj(dump, pg.stdin)
        pg.stdin.close()
        if pg.wait(timeout=120):
            raise RuntimeError("SQL restore failed")
    uploads.mkdir(mode=0o700, exist_ok=True)
    with tarfile.open(directory / "uploads.tar", "r:") as entries:
        entries.extractall(uploads, filter="data")
    if tree(uploads) != data["uploads"] or audit_database(target) != data["audit"]:
        raise ValueError("Restored data disagrees with the source audit")


def send(directory, stream):
    verify_set(directory)
    with tarfile.open(fileobj=stream, mode="w|") as output:
        for name in FILES:
            output.add(directory / name, arcname=name)


def receive(directory, stream):
    directory.mkdir(mode=0o700, parents=True)
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for index, entry in enumerate(archive):
            if index >= len(FILES) or entry.name != FILES[index] or not entry.isfile():
                raise ValueError("Unexpected transfer entry")
            with archive.extractfile(entry) as source, (directory / entry.name).open("xb") as target:
                shutil.copyfileobj(source, target)
    verify_set(directory)


class Minio:
    """Confine every operation to managed sets under the existing Mini PC prefix."""

    def __init__(self, path):
        import boto3
        from botocore.config import Config

        config = json.loads(path.read_text())
        endpoint = config["S3_ENDPOINT_URL"].rstrip("/")
        prefix = config["S3_PATH_PREFIX"].strip("/")
        if (endpoint != "https://s3.ikeniborn.ru" or not prefix or not config["S3_BUCKET_NAME"] or
                not config["S3_ACCESS_KEY_ID"] or not config["S3_SECRET_ACCESS_KEY"]):
            raise ValueError("Expected the configured Mini PC MinIO destination")
        self.bucket = config["S3_BUCKET_NAME"]
        self.prefix = prefix + "/framework/"
        self.client = boto3.client(
            "s3", endpoint_url=endpoint, aws_access_key_id=config["S3_ACCESS_KEY_ID"],
            aws_secret_access_key=config["S3_SECRET_ACCESS_KEY"], region_name=config.get("S3_REGION") or "us-east-1",
            config=Config(connect_timeout=10, read_timeout=60, retries={"max_attempts": 2},
                          s3={"addressing_style": "path"}))

    def put(self, key, path):
        self.client.upload_file(str(path), self.bucket, self.prefix + key)

    def get(self, key, path):
        self.client.download_file(self.bucket, self.prefix + key, str(path))

    def keys(self, prefix):
        pages = self.client.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=self.prefix + prefix)
        return [entry["Key"][len(self.prefix):] for page in pages for entry in page.get("Contents", [])]

    def delete(self, key):
        self.client.delete_object(Bucket=self.bucket, Key=self.prefix + key)


def upload(store, key, directory):
    verify_set(directory)
    if not KEY.fullmatch(key) or store.keys(key + "/"):
        raise ValueError("Invalid or occupied recovery path")
    with tempfile.TemporaryDirectory(dir=directory.parent) as tmp:
        for name in FILES:
            path = directory / name
            remote = key + "/" + name
            store.put(remote, path)
            fetched = Path(tmp) / name
            store.get(remote, fetched)
            if digest(fetched) != digest(path):
                raise ValueError("MinIO download does not match local data")
        verify_set(Path(tmp))
    return (directory / "COMPLETE").read_text()


def download(store, key, destination, expected):
    if not KEY.fullmatch(key) or not re.fullmatch(r"[a-f0-9]{64}", expected):
        raise ValueError("Invalid recovery reference")
    destination.mkdir(mode=0o700, parents=True)
    for name in FILES:
        store.get(key + "/" + name, destination / name)
    if (destination / "COMPLETE").read_text() != expected:
        raise ValueError("Unexpected MinIO receipt")
    verify_set(destination)


def health_copy(directory, backups):
    verify_set(directory)
    health = backups / "health"
    health.mkdir(mode=0o700, exist_ok=True)
    stamp = KEY.fullmatch(directory.parent.name + "/" + directory.name)[2]
    os.link(directory / "database.sql.gz", health / f"backup_{stamp}.sql.gz")


def prune(store, backups, now, latest):
    cutoff = (now - timedelta(days=7)).strftime("%Y%m%d_%H%M%S")
    keys = set(store.keys("daily/"))
    if not KEY.fullmatch(latest) or not latest.startswith("daily/") or latest + "/COMPLETE" not in keys:
        raise ValueError("Missing new daily recovery set")
    for marker in sorted(keys):
        key = marker.removesuffix("/COMPLETE")
        match = KEY.fullmatch(key)
        if not match or key == latest or match[2] >= cutoff:
            continue
        if not all(key + "/" + name in keys for name in FILES):
            continue
        with tempfile.TemporaryDirectory(dir=backups) as tmp:
            for name in ("manifest.json", "COMPLETE"):
                store.get(key + "/" + name, Path(tmp) / name)
            if digest(Path(tmp) / "manifest.json") != (Path(tmp) / "COMPLETE").read_text():
                continue
        for name in reversed(FILES):
            store.delete(key + "/" + name)

    for path in (backups / "daily").glob("*"):
        key = "daily/" + path.name
        match = KEY.fullmatch(key)
        if not match or key == latest or match[2] >= cutoff or path.is_symlink() or not path.is_dir():
            continue
        if {item.name for item in path.iterdir()} != set(FILES):
            continue
        verify_set(path)
        health = backups / "health" / f"backup_{match[2]}.sql.gz"
        if health.exists() and health.samefile(path / "database.sql.gz"):
            health.unlink()
        for name in reversed(FILES):
            (path / name).unlink()
        path.rmdir()


def new_key(category):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    return f"{category}/{stamp}-{secrets.token_hex(4)}"


def save_both(root, category, images, generation):
    backups = root / "backups"
    key = new_key(category)
    directory = capture(backups / key, images, uploads=root / "data" / generation / "uploads")
    health_copy(directory, backups)
    print("Local recovery set verified", key, flush=True)
    store = Minio(root / "minio.json")
    upload(store, key, directory)
    print("MinIO recovery set verified", key, flush=True)
    if category == "daily":
        prune(store, backups, datetime.now(timezone.utc), key)
    return key


def verify_images(images, cloud=False, *, before_polling=False):
    """Match the actual image IDs, including stopped writers, to the recorded digests."""
    check_images(images)
    for service, key in (("backend", "backend"), ("bot", "bot"), ("postgres", "postgresql"), ("redis", "redis")):
        name = f"familybudget-{service}" if cloud else f"familybudget-prod-{service}-1"
        if service == "bot" and before_polling and not cloud:
            actual = images["bot"]
        else:
            actual = subprocess.check_output(["docker", "inspect", "-f", "{{.Image}}", name], text=True).strip()
        refs = json.loads(subprocess.check_output(["docker", "image", "inspect", "-f",
                                                  "{{json .RepoDigests}}", actual]))
        if images[key] not in refs:
            raise ValueError("Source image has changed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("daily", "export"):
        commands.add_parser(name)
    for name in ("verify", "receive", "send", "publish", "fetch", "restore", "compare"):
        sub = commands.add_parser(name)
        sub.add_argument("key")
        if name in ("restore", "compare", "verify"):
            sub.add_argument("--fetched", action="store_true")
        if name in ("restore", "compare"):
            sub.add_argument("target")
        if name == "fetch":
            sub.add_argument("receipt")
    args = parser.parse_args()
    state = args.root / "release-state"
    backups = args.root / "backups"
    with lock(state):
        if args.action == "export":
            from release_metadata import validate_manifest
            cloud = Path("/opt/budget")
            images = validate_manifest(json.loads((cloud / "IMAGE_VERSIONS.json").read_text()))
            verify_images(images, cloud=True)
            with tempfile.TemporaryDirectory(dir=state) as temp:
                directory = capture(Path(temp) / "set", images, source="familybudget-postgres",
                                    uploads=cloud / "uploads")
                verify_images(images, cloud=True)
                send(directory, sys.stdout.buffer)
            return
        if args.action == "daily":
            journal = json.loads((state / "release.json").read_text())
            if journal["phase"] != "active":
                raise RuntimeError("Deployment is not active")
            images = journal["current"]["images"]
            verify_images(images)
            save_both(args.root, "daily", images, journal["generation"])
            return
        if not KEY.fullmatch(args.key):
            raise ValueError("Invalid recovery path")
        directory = backups / args.key
        if getattr(args, "fetched", False) or args.action == "fetch":
            directory = backups / "fetched" / args.key
        if args.action == "receive":
            receive(directory, sys.stdin.buffer)
        elif args.action == "send":
            send(directory, sys.stdout.buffer)
            return
        elif args.action == "publish":
            upload(Minio(args.root / "minio.json"), args.key, directory)
        elif args.action == "fetch":
            download(Minio(args.root / "minio.json"), args.key, directory, args.receipt)
        elif args.action == "restore":
            restore(directory, args.target)
        elif args.action == "compare":
            data = verify_set(directory)
            if data["audit"] != audit_database(args.target) or data["uploads"] != tree(target_uploads(args.target)):
                raise ValueError("Source and target disagree")
        data = verify_set(directory)
        print(json.dumps({"result": "verified", "receipt": (directory / "COMPLETE").read_text(),
                          "snapshot": data["snapshot"], "tables": len(data["audit"]["tables"]),
                          "sequences": len(data["audit"]["sequences"]), "uploads": len(data["uploads"])}))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except Exception as exc:
        sys.exit("Recovery operation failed: " + type(exc).__name__)
