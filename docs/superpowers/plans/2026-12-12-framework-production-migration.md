---
review:
  plan_hash: "1560e8e07e73ce76"
  last_run: 2026-12-12
  phases:
    structure: { status: passed }
    coverage: { status: passed }
    dependencies: { status: passed }
    verifiability: { status: passed }
    consistency: { status: passed }
  findings: []
result_check:
  verdict: OK
  source: plan
  plan_hash: "1560e8e07e73ce76"
  last_run: 2026-12-12
  reviewed: true
  docs_checked: true
chain:
  intent: docs/superpowers/intents/2026-12-12-framework-production-migration-intent.md
  spec: docs/superpowers/specs/2026-12-12-framework-production-migration-design.md
---
# Framework Production Migration Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans for inline work or superpowers:subagent-driven-development for authorized delegation. Use the checkboxes to track tasks outside the approved source. Keep approvals, host operations and wiki writes with the parent.

**Goal:** Transfer FamilyBudget production from the cloud to Framework with one writable site, verified restores and owner-controlled releases.

**Architecture:** Mini PC Traefik connects through mutual TLS to a separate Framework stack. The host pulls verified GHCR digests after a manual Actions decision. The first transfer and later releases share capture, drain and activation checks.

**Tech Stack:** Python 3.12 host tools, Docker Compose v2, PostgreSQL 16, Redis, systemd, stunnel, Traefik v3.3, python-telegram-bot 21.10 and boto3.

**Spec:** [Approved R1–R7](../specs/2026-12-12-framework-production-migration-design.md). Read the [intent](../intents/2026-12-12-framework-production-migration-intent.md) first.

## Global Constraints

- Use the existing four GHCR images by digest. Never run a server build or execute files from a fetched revision.
- Preserve the production origin, keys, timezone, test installation, shared database and existing Docker volumes. Commit no private configuration or financial data.
- Keep the existing rollout branch rooted at test. Send the development PR to test. The owner controls the test-to-prod PR and manual release authorization.
- Keep the Mini PC outbound proxy mandatory for all Framework Telegram clients. Keep the bot and backend routes independent of global proxy settings.
- Verify restores from Framework local storage and Mini PC MinIO. External S3 is excluded. The owner accepts common-site risk.
- Keep at most one production writer site and one polling bot. Treat backend startup as the earliest possible new write.
- Stop on uncertain state, failed isolation, failed restore, queue uncertainty or a baseline regression. Require separate approval for host policy, DNS changes and downtime.
- The commands below specify expected evidence. They do not report actual execution. Use private fixtures and capture only redacted results. Record exit codes and commit IDs in the task ledger.
- Run the full affected suites once per final code and environment fingerprint. Use focused failures to drive development. Commit only each task's named paths after reviewing the staged diff.

## File ownership and order

Tasks 1–3 cover bot behavior, runtime isolation and network policy. Tasks 4–7 establish the release decision, recovery set, write barrier and activation journal. Task 8 tests their integration and supplies the operating guide. Tasks 9–12 cover the two rehearsals, release, migration and acceptance.

Use `deploy/framework-prod/` for the reviewed host files. Install host Python modules together under the private stack's `bin/` directory. Copy the existing test verifier beside them without changing the Mini PC installation. Keep test imports unique to avoid collisions with the existing deployment suite. Load host-only dependencies lazily or install them explicitly in the CI job that needs them.

Run host tests with Python 3.12, PyYAML and boto3. Use docker-compose v2 locally or docker compose v2 on Framework. Use these local prerequisites for the bot tests. Expect PTB 21.10. Keep the environment outside the checkout.

```bash
export BOT_TEST_ENV="$(mktemp -d)"
python3 -m venv "$BOT_TEST_ENV"
"$BOT_TEST_ENV/bin/python" -m pip install -r bot/requirements.txt pytest pytest-asyncio
"$BOT_TEST_ENV/bin/python" -c 'import telegram; assert telegram.__version__ == "21.10"'
```

## Delivery tasks

### Task 1. Retain Telegram updates and finish active handlers (R4)

**Files:** Modify `bot/bot.py` and `bot/main.py`. Add `bot/tests/test_polling_lifecycle.py`.

**Interfaces:** Consume the existing BotApplication and PTB updater. Produce `async main() -> None` with one awaited shutdown. Keep both polling entry points compatible.

- [ ] **1.1 Specify R4.** Use AsyncMock for the updater and application. Capture the registered callbacks. Hold a handler open, request termination twice and release the handler. Start polling with a queued synthetic update. Require preservation, one shutdown and a returning main coroutine. Verify both request transports and sanitized logging. Include this assertion in the focused fixture.

```python
await app.start_polling()
assert app.application.updater.start_polling.await_args.kwargs["drop_pending_updates"] is False
```

- [ ] **1.2 Demonstrate the gap for R4.** Run the focused check. Expect failure because the discard argument is true or the main coroutine exceeds its bounded wait. Stop if the observed failure is unrelated.

```bash
"$BOT_TEST_ENV/bin/python" -m pytest -q bot/tests/test_polling_lifecycle.py
```

- [ ] **1.3 Implement R4.** Set drop_pending_updates to false in both paths. Install signal callbacks that set a shared event. After startup, wait on it and await shutdown exactly once. Keep the updater stop before application stop and API close. Remove the proxy URL from the log message. Use this core operation.

```python
stop_requested = asyncio.Event()
if sys.platform != "win32":
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop_requested.set)
await bot_app.start()
await stop_requested.wait()
await shutdown(bot_app)
```

- [ ] **1.4 Verify R4.** Require exit 0. Confirm that pending work survives restart and the signal test exits after one cleanup.

```bash
"$BOT_TEST_ENV/bin/python" -m pytest -q bot/tests/test_polling_lifecycle.py
```

- [ ] **1.5 Commit R4.** Require only the named paths and a clean whitespace check. Verify the commit summary.

```bash
git add -- bot/bot.py bot/main.py bot/tests/test_polling_lifecycle.py
git diff --cached --check
git diff --cached --stat
git commit -m "fix(bot): preserve pending updates and await orderly shutdown"
git show -1 --stat --oneline
```

### Task 2. Render a private Framework runtime (R1, R2)

**Files:** Create `deploy/framework-prod/compose.yaml`, `deploy/framework-prod/env.example`, `deploy/framework-prod/runtime.py` and `tests/deployment/test_framework_runtime.py`.

**Interfaces:** Consume the four validated image strings from `release_metadata.validate_manifest`. Produce `validate_model(model: dict, images: dict, proxy: str) -> None` and `Runtime(root: Path).compose(*args, images: dict, **kwargs)` returning a checked CompletedProcess. Use service names postgres, redis, backend and bot. Implement Runtime.stop_backend(), start_backend(images), check_private_health(), open_ingress(), check_public_health(), start_bot(images) and check_bot(). Each must succeed or raise. Use the dedicated unit name from R2 and check it in Task 3.

- [ ] **2.1 Specify R1, R2.** Render using only synthetic credentials and the local Compose binary. Mutate the rendered JSON to add a database port, change a digest, remove the bot proxy or publish the backend everywhere. Reject each before starting containers. Include this assertion in the focused fixture.

```python
model["services"]["postgres"]["ports"] = [{"target": 5432, "published": "5432"}]
with self.assertRaises(ValueError):
    validate_model(model, images, proxy)
```

- [ ] **2.2 Demonstrate the gap for R1, R2.** Run the focused check. Expect failure because the model or validator is absent. Stop if the observed failure is unrelated.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_runtime.py -v
```

- [ ] **2.3 Implement R1, R2.** Use the production settings in docker-compose.yml with the R1 PostgreSQL options. Replace builds and tags with required digest references. Set explicit resource limits, permanent data mounts and a private project network. Publish only the backend on IPv4 loopback. Keep both writers and the ingress disabled on unattended Docker restart. Separate MinIO settings and validate the expected LAN proxy for both clients. Run config --format json privately before mutations. Use this core operation.

```python
services = model["services"]
if any(services[name].get("ports") for name in ("postgres", "redis", "bot")):
    raise ValueError("unexpected published port")
```

- [ ] **2.4 Verify R1, R2.** Require exit 0. Confirm that a complete four-service model passes and every invalid variation fails closed.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_runtime.py -v
```

- [ ] **2.5 Commit R1, R2.** Require only the named paths and a clean whitespace check. Verify the commit summary.

```bash
git add -- deploy/framework-prod/compose.yaml deploy/framework-prod/env.example deploy/framework-prod/runtime.py tests/deployment/test_framework_runtime.py
git diff --cached --check
git diff --cached --stat
git commit -m "feat(deploy): isolate the Framework production runtime"
git show -1 --stat --oneline
```

### Task 3. Protect the Mini PC ingress (R1, R2)

**Files:** Create `deploy/framework-prod/render_ingress.py`, `deploy/framework-prod/stunnel.conf.in`, `deploy/framework-prod/systemd/familybudget-prod-ingress.service` and `tests/deployment/test_framework_ingress.py`. Read `traefik/conf.d/app.yml.tmpl`.

**Interfaces:** Produce `render(template: str, address: str, port: int) -> dict` for the Mini PC file provider. The stunnel unit uses the Task 2 backend loopback target and a separate, operator-provided configuration.

- [ ] **3.1 Specify R1, R2.** Parse the existing template. Require exact-host matches, unique resource names, internal references that resolve, two verified transports, original middleware order and a 20 MiB limit. Check that the host template requests the pinned client certificate. Include this assertion in the focused fixture.

```python
routes = render(template, "192.0.2.10", 18443)["http"]
self.assertEqual(len(routes["routers"]), 4)
self.assertTrue(all(t["rootCAs"] and t["certificates"] for t in routes["serversTransports"].values()))
```

- [ ] **3.2 Demonstrate the gap for R1, R2.** Run the focused check. Expect failure because the renderer does not exist. Stop if the observed failure is unrelated.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_ingress.py -v
```

- [ ] **3.3 Implement R1, R2.** Build the namespaced routers from the checked template. Require TLS verification, a stable server name and a dedicated client pair. Validate the numeric address and port. Run a foreground stunnel instance outside the existing service. Install only the client key and trust material on Mini PC. Keep the server key on Framework. Document certificate creation, expiry checks, renewal and pinned client verification in Task 8. Preserve the open LAN and existing firewall rules. Use this core operation.

```python
transport.update(serverName="familybudget.internal", rootCAs=["/conf.d/fb-ca.pem"],
                 certificates=[{"certFile": "/conf.d/fb-client.pem", "keyFile": "/conf.d/fb-client.key"}])
```

- [ ] **3.4 Verify R1, R2.** Require exit 0. Confirm that all route references resolve, the proxy verifies its peer and the original template remains unchanged.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_ingress.py -v
```

- [ ] **3.5 Commit R1, R2.** Require only the named paths and a clean whitespace check. Verify the commit summary.

```bash
git add -- deploy/framework-prod/render_ingress.py deploy/framework-prod/stunnel.conf.in deploy/framework-prod/systemd/familybudget-prod-ingress.service tests/deployment/test_framework_ingress.py
git diff --cached --check
git diff --cached --stat
git commit -m "feat(deploy): render authenticated production ingress"
git show -1 --stat --oneline
```

### Task 4. Authorize a tested production merge (R3)

**Files:** Replace `.github/workflows/deploy-prod.yml`. Create `deploy/framework-prod/authorize.py` and `tests/deployment/test_framework_authorize.py`. Reuse `deploy/minipc-test/release_metadata.py` unchanged.

**Interfaces:** Produce `approved_release(repo: Path, tip: str, run: dict, api) -> dict` returning the verified test release enriched with prod_sha, approval_run and approval_attempt. Supply a bounded read-only API client. Use an isolated bare mirror and `verified_release(repo, test_parent, api=api)`.

- [ ] **4.1 Specify R3.** Create real Git test and prod histories with a two-parent release merge and a metadata-only test commit. Stub the GitHub run, attempts, jobs and merged PR responses. Exercise stale tips, wrong owners, reruns, forks, missing jobs, digest drift, an old SSH workflow run and API failures. Include this assertion in the focused fixture.

```python
release = approved_release(repo, tip, run, api)
self.assertEqual(release["prod_sha"], tip)
self.assertEqual(release["metadata_sha"], metadata)
```

- [ ] **4.2 Demonstrate the gap for R3.** Run the focused check. Expect failure because the production verifier is absent. Stop if the observed failure is unrelated.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_authorize.py -v
```

- [ ] **4.3 Implement R3.** Restrict workflow_dispatch to the owner on prod and emit a successful job named for github.sha. Remove SSH, cloud deployment and misleading installation notifications. Verify both actors, repository, branch, workflow path, event, successful attempt and named job at the fetched tip. Verify the merged PR and exact parents. Compare production VERSION and manifest with the verified test parent. Reject every mismatch. Use this core operation.

```python
test_parent = git(repo, "rev-parse", tip + "^2")
release = verified_release(repo, test_parent, api=api)
if not release or git_files(repo, tip) != git_files(repo, test_parent):
    raise ValueError("unverified production release")
```

- [ ] **4.4 Verify R3.** Require exit 0. Confirm that only the approved test-to-prod merge yields four pinned images and a bound dispatch identity.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_authorize.py -v
```

- [ ] **4.5 Commit R3.** Require only the named paths and a clean whitespace check. Verify the commit summary.

```bash
git add -- .github/workflows/deploy-prod.yml deploy/framework-prod/authorize.py tests/deployment/test_framework_authorize.py
git diff --cached --check
git diff --cached --stat
git commit -m "feat(ci): authorize exact production revisions without SSH"
git show -1 --stat --oneline
```

### Task 5. Capture and verify recoverable database and upload sets (R5, R6, R7)

**Files:** Create `deploy/framework-prod/backup.py`, `deploy/framework-prod/audit.sql`, `deploy/framework-prod/systemd/familybudget-prod-backup.service`, `deploy/framework-prod/systemd/familybudget-prod-backup.timer` and `tests/deployment/test_framework_backup.py`.

**Interfaces:** Produce `capture(destination: Path, images: dict) -> Path`, `verify_set(directory: Path) -> dict` and `restore(directory: Path, target: str) -> None`. Provide CLI commands for export, verification, MinIO upload, independent fetch and restore. Supply a streaming export mode over SSH to avoid storing personal data on the workstation. Accept an explicit isolated destination. The deployment service calls capture under its existing lock. Standalone backup takes that same lock.

- [ ] **5.1 Specify R5, R6, R7.** Use protected temporary files and a fake object store. Change a file, omit a marker, truncate SQL, supply an escaping symlink and simulate a failed upload. Verify that only complete managed daily sets can expire and failed runs preserve prior copies. Refuse an occupied restore target. Include this assertion in the focused fixture.

```python
(directory / "uploads.tar").write_bytes(b"damaged")
with self.assertRaises(ValueError):
    verify_set(directory)
```

- [ ] **5.2 Demonstrate the gap for R5, R6, R7.** Run the focused check. Expect failure because the recovery module is absent. Stop if the observed failure is unrelated.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_backup.py -v
```

- [ ] **5.3 Implement R5, R6, R7.** Hold a read-only repeatable-read exporter open during pg_dump and the audit. Capture plain SQL gzip, uploads and a private manifest. Match table counts, revision, per-account and record-type totals, extensions and file hashes. Record sequences and check safety at freeze. Verify every subprocess exit and a stable upload tree. Publish the completion marker last after byte verification. Keep the health-compatible local backup name and remote database.sql.gz. Independently download and verify MinIO objects. Restore with psql ON_ERROR_STOP into clean isolated storage and compare the audit. Use this core operation.

```python
with dump.open("rb") as stream:
    digest = hashlib.file_digest(stream, "sha256").hexdigest()
if digest != manifest["database_sha256"]:
    raise ValueError("database checksum mismatch")
```

- [ ] **5.4 Verify R5, R6, R7.** Require exit 0. Confirm that tamper, incomplete sets and unsafe paths fail while valid sets round-trip without exposing contents.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_backup.py -v
```

- [ ] **5.5 Commit R5, R6, R7.** Require only the named paths and a clean whitespace check. Verify the commit summary.

```bash
git add -- deploy/framework-prod/backup.py deploy/framework-prod/audit.sql deploy/framework-prod/systemd/familybudget-prod-backup.service deploy/framework-prod/systemd/familybudget-prod-backup.timer tests/deployment/test_framework_backup.py
git diff --cached --check
git diff --cached --stat
git commit -m "feat(backup): verify Framework and Mini PC recovery sets"
git show -1 --stat --oneline
```

### Task 6. Drain accepted writes before capture (R6, R7)

**Files:** Create `deploy/framework-prod/drain.py` and `tests/deployment/test_framework_drain.py`. Use the protocol in `backend/app/services/write_behind_service.py` unchanged.

**Interfaces:** Produce `drain(runtime, timeout: int) -> None` for the approved cloud or Framework stack. Require ingress already closed. Use the existing Redis service and PostgreSQL session inventory. Refuse unknown container ownership. Make the cloud adapter explicit. Use runtime.stop_backend() for the final stop. In the lost-lease test, simulate loss just after this stop.

- [ ] **6.1 Specify R6, R7.** Simulate a worker holding its lock after BLPOP, a retry, a failed queue, competing ownership, expired maintenance ownership, an in-flight transaction and a failed bot shutdown. Assert that no snapshot starts on uncertainty. Include this assertion in the focused fixture.

```python
with self.assertRaises(RuntimeError):
    drain(runtime_with_lost_lease, timeout=1)
runtime_with_lost_lease.stop_backend.assert_called_once()
```

- [ ] **6.2 Demonstrate the gap for R6, R7.** Run the focused check. Expect failure because the drain function is absent. Stop if the observed failure is unrelated.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_drain.py -v
```

- [ ] **6.3 Implement R6, R7.** Fence restarts and stop the bot first. Check fresh completion evidence before stopping the old idle process. Wait for the worker and retry path. In one Redis operation, require both lists empty and claim the same lock with a random owner and bounded lifetime. Stop the backend within that lifetime. Verify ownership, PostgreSQL sessions and both queues again. Release only the caller's lock. Escalate ambiguous work without restoring or clearing Redis. Use this core operation.

```python
claim = """if redis.call('LLEN', KEYS[1]) ~= 0 or redis.call('LLEN', KEYS[2]) ~= 0 then return 0 end
return redis.call('SET', KEYS[3], ARGV[1], 'NX', 'EX', ARGV[2])"""
```

- [ ] **6.4 Verify R6, R7.** Require exit 0. Confirm that an empty list with an active worker fails the barrier and only a fully drained site can proceed.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_drain.py -v
```

- [ ] **6.5 Commit R6, R7.** Require only the named paths and a clean whitespace check. Verify the commit summary.

```bash
git add -- deploy/framework-prod/drain.py tests/deployment/test_framework_drain.py
git diff --cached --check
git diff --cached --stat
git commit -m "feat(deploy): guard the financial write boundary before capture"
git show -1 --stat --oneline
```

### Task 7. Apply authorized releases and protect recovery (R1, R3, R4, R5, R6, R7)

**Files:** Create `deploy/framework-prod/deploy.py`, `deploy/framework-prod/systemd/familybudget-prod-deploy.service`, `deploy/framework-prod/systemd/familybudget-prod-deploy.timer`, `deploy/framework-prod/systemd/familybudget-prod-resume.service` and `tests/deployment/test_framework_deploy.py`.

**Interfaces:** Consume Tasks 2, 4, 5 and 6. Produce `Deployment.apply(release: dict) -> None`, `Deployment.resume() -> None`, and operator CLI modes for checking, initial activation, polling and recovery. Implement `Deployment.save(phase: str, **fields)` as an atomic state replacement with file and directory fsync.

- [ ] **7.1 Specify R1, R3, R4, R5, R6, R7.** Record calls in a fake runtime. Fail each preflight, migration, activation, reboot and notification boundary. Simulate duplicate polls, stale decisions, competing locks and a fresh approval after failure. Prove the recovery direction depends on the durable phase. Include this assertion in the focused fixture.

```python
with self.assertRaises(RuntimeError):
    deployment.apply(candidate_with_failed_activation)
runtime.restore.assert_not_called()
```

- [ ] **7.2 Demonstrate the gap for R1, R3, R4, R5, R6, R7.** Run the focused check. Expect failure because the journal and deployment service are absent. Stop if the observed failure is unrelated.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_deploy.py -v
```

- [ ] **7.3 Implement R1, R3, R4, R5, R6, R7.** Poll every five minutes. Verify and pull before interruption. Recheck the tip and baseline under the exclusive lock. For updates, stop ingress, drain, back up and migrate. Block unattended initial activation. Persist activating before starting the candidate scheduler. Before that boundary, recover a failed migration into separate clean storage with previous images. After that boundary, retain the latest data and block unsafe retries. Resume only a committed active release after reboot. Verify both private health and public readiness. Record and report the real result through the proxy. Keep notification failure separate from application state. Use this core operation.

```python
self.save("activating", candidate=release)
self.runtime.start_backend(release["images"])
self.runtime.check_private_health()
self.runtime.open_ingress()
self.runtime.check_public_health()
self.runtime.start_bot(release["images"])
self.runtime.check_bot()
self.save("active", current=release, candidate=None)
```

- [ ] **7.4 Verify R1, R3, R4, R5, R6, R7.** Require exit 0. Confirm that only one matching dispatch applies and no failure after activation replays the old dump.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_deploy.py -v
```

- [ ] **7.5 Commit R1, R3, R4, R5, R6, R7.** Require only the named paths and a clean whitespace check. Verify the commit summary.

```bash
git add -- deploy/framework-prod/deploy.py deploy/framework-prod/systemd/familybudget-prod-deploy.service deploy/framework-prod/systemd/familybudget-prod-deploy.timer deploy/framework-prod/systemd/familybudget-prod-resume.service tests/deployment/test_framework_deploy.py
git diff --cached --check
git diff --cached --stat
git commit -m "feat(deploy): apply approved releases with durable activation state"
git show -1 --stat --oneline
```

### Task 8. Prove integration and document operator actions (R1, R2, R3, R4, R5, R6, R7)

**Files:** Create `tests/deployment/framework_lab.py`, `tests/deployment/test_framework_lab.py` and `docs/FRAMEWORK_PRODUCTION.md`. Update `.github/workflows/pr-checks.yml`, `docs/BACKUP_RESTORE.md` and `VERSION`. Include the hook-synchronized `package.json` and `package-lock.json`. Update familybudget architecture, backup and scenario evidence through iwiki.

**Interfaces:** Consume Tasks 1–7. Produce a disposable synthetic lab, a runbook with exact operator commands and a CI job that runs the new deployment and bot tests. Use only a newly allocated project and disposable bind directories. Never remove a Docker volume.

- [ ] **8.1 Specify R1, R2, R3, R4, R5, R6, R7.** Make the lab reject a production path, a real environment sentinel and a reused project. Assert PR path coverage and that the job runs with the project's bot dependencies. Check the reporting path without contacting real recipients. Include this assertion in the focused fixture.

```python
with self.assertRaises(ValueError):
    validate_lab("familybudget-prod", Path("/opt/familybudget-prod"))
```

- [ ] **8.2 Demonstrate the gap for R1, R2, R3, R4, R5, R6, R7.** Run the focused check. Expect failure because the isolated lab contract is absent. Stop if the observed failure is unrelated.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_lab.py -v
```

- [ ] **8.3 Implement R1, R2, R3, R4, R5, R6, R7.** Define validate_lab(project: str, directory: Path) in framework_lab.py. Use disposable Compose resources with synthetic credentials and real prebuilt images. Exercise backup and separate restore, concurrent writer rejection, failed migration, post-start write preservation and proxy failure. Exercise TLS with and without a trusted client. Document provisioning, backout, DNS, Telegram, health and certificate rotation. Include the explicit operator commands used in Tasks 9–12. Add deploy/** to PR coverage. Set VERSION one patch above the unchanged test base. Keep IMAGE_VERSIONS.json CI-owned. Use this core operation.

```python
if not re.fullmatch(r"fb-lab-[0-9a-f]{12}", project) or not directory.resolve().is_relative_to(Path(tempfile.gettempdir()).resolve()):
    raise ValueError("unsafe lab scope")
```

- [ ] **8.4 Verify R1, R2, R3, R4, R5, R6, R7.** Require exit 0. Confirm that unsafe identities are rejected, CI covers deployment paths and the runbook maps each operator action to a check.

```bash
python3 -m unittest discover -s tests/deployment -p test_framework_lab.py -v
```

- [ ] **8.5 Commit R1, R2, R3, R4, R5, R6, R7.** Require only the named paths and a clean whitespace check. Verify the commit summary.

```bash
git add -- tests/deployment/framework_lab.py tests/deployment/test_framework_lab.py docs/FRAMEWORK_PRODUCTION.md .github/workflows/pr-checks.yml docs/BACKUP_RESTORE.md VERSION package.json package-lock.json
git diff --cached --check
git diff --cached --stat
git commit -m "test(deploy): exercise release recovery and document the Framework rollout"
git show -1 --stat --oneline
```

## Release and transfer tasks

### Task 9. Qualify the branch and rehearse current production (R1–R7)

**Files and interfaces:** Use the Task 8 runbook and lab, Task 5 recovery tools and the current cloud manifest. Store private evidence outside Git. Produce a baseline restore report with the current source, verified image identifiers and timing. Stop if the source changes during comparison.

- [ ] **9.1 Verify the final local fingerprint.** Run the commands below from the repository root. Expect no compilation error, a passing lab with redacted evidence and no regression in either affected suite. Use an isolated local test database for any integration command. Record unrelated baseline failures separately and resolve failures affecting this release before promotion.

```bash
git rev-parse HEAD
git diff --check origin/test
python3 -m compileall -q deploy/framework-prod tests/deployment bot
python3 -m unittest discover -s tests/deployment -v
"$BOT_TEST_ENV/bin/python" -m pytest -q bot/tests
.venv/bin/python -m pytest -q tests/unit/backend/test_telegram_client_proxy.py
python3 tests/deployment/framework_lab.py
```

- [ ] **9.2 Verify the host baseline.** Inspect the following resource and network inventory, the traffic probes from R2 and the active cloud manifest. Require sufficient measured headroom, unique ports, no route collision and the expected healthy services. Record the shared Traefik start time and restart count.

```bash
ssh framework 'free -h && df -h /opt && docker compose version && ip -4 route && ss -lnt'
ssh minipc 'docker inspect minipc-platform-traefik-1 --format "{{.State.StartedAt}} {{.RestartCount}}"'
ssh ikenibornbudget 'docker ps --filter name=familybudget --format "{{.Names}} {{.Image}} {{.Status}}"'
```

- [ ] **9.3 Rehearse both restore paths.** After plan approval, install the reviewed files in a private, inactive directory on Framework using the provisioning section of `docs/FRAMEWORK_PRODUCTION.md`. Verify file hashes against the checkout. Install no enabled timers or production routes. Follow the isolated rehearsal section. Verify the network is internal, with no published ports or live consumers. Stream a consistent cloud snapshot over SSH. Run the independent local and MinIO restore checks. Exercise a reverse restore after a synthetic write in an isolated copy. Require equal frozen audits, verified uploads, one retained synthetic change and no outbound effects. Record elapsed time and the snapshot boundary. Use the rehearsal project below only on Framework.

```bash
ssh framework 'docker ps --filter label=com.docker.compose.project=familybudget-rehearsal --format "{{.Names}} {{.Ports}} {{.Status}}"'
```

- [ ] **9.4 Review release readiness.** Estimate the write outage from rehearsal and report the DNS cache and certificate interruption separately. Record restore times, uncertainty and the rollback decision. **HUMAN CHECKPOINT:** If the write outage estimate exceeds 20 minutes or evidence is incomplete, obtain a revised decision before downtime. Inspect the exact change set below. Expect only the named files and approved chain artifacts.

```bash
git diff --name-status 98a8ac0363a428b360ad230f63931d6b906890a4 HEAD
git status --short
```

### Task 10. Verify the candidate and prepare ingress (R1–R5)

**Files and interfaces:** Use the approved development PR to test, the release workflow, the Task 2 runtime and Task 3 templates. Produce an owner-authorized production SHA, verified test metadata, four digests and evidence of the corrected bot. Limit the owner-approved release fixes to `frontend/web/static/js/lists/listsManager/core/stateManager.ts`, `bot/Dockerfile`, `.github/workflows/build-and-push.yml`, `.github/workflows/pr-checks.yml`, version files and their deployment checks. Keep `IMAGE_VERSIONS.json` CI-owned.

- [ ] **10.1 Open the approved development PR to test.** Check the branch and diff first. Follow git-workflow. Resolve the existing ESLint failure by changing only the unconditional pagination loop syntax. Require the same page boundaries and exit conditions. Require green PR checks and the test merge through the normal review process. An actual approval or merge by the owner is a **HUMAN CHECKPOINT**. Inspect the checks with the following command.

```bash
gh pr checks dev-framework-production-migration --watch
```

- [ ] **10.2 Validate the test deployment.** For the blocked bot scan, use the owner-approved follow-up PR through 10.1. Use the backend's Wolfi Python 3.11 approach for the bot. Keep the Trivy threshold and test the exact image. Disable automatic GHCR deletion to preserve referenced child manifests. Preserve the cached legacy bot. Require a successful VERSION-changing test push, security scan, exact attestation, pullable release digests and matching four running test digests. Check polling, queued work after a pause and graceful shutdown. Compare test HTTPS and Telegram flows. Rehearse the verified candidate on isolated storage and confirm no pending migration or data differences. Stage the corrected cloud recovery bot by digest without starting a second poller. Reconfirm the time estimate.

```bash
gh run list --workflow build-and-push.yml --branch test --limit 3 --json headSha,status,conclusion,databaseId
ssh minipc 'docker ps --filter label=com.docker.compose.project=familybudget-test --format "{{.Image}} {{.Status}}"'
curl --fail --silent --show-error --output /dev/null --write-out '%{http_code}\\n' https://fbd.ikeniborn.ru/health
```

- [ ] **10.3 Authorize the exact release. HUMAN CHECKPOINT:** Require the owner's decision to promote test through the protected production PR and a manual dispatch under the owner account on prod. Require a matching successful attempt and the Task 4 verifier output. Keep the timer and production writers off on Framework.

```bash
gh run list --workflow deploy-prod.yml --branch prod --event workflow_dispatch --limit 1 --json headSha,status,conclusion,databaseId
ssh framework 'cd /opt/familybudget-prod && sudo -n python3 bin/deploy.py --check'
```

- [ ] **10.4 Prepare the protected route.** Preserve the owner's open LAN policy. Record the firewall state. Install the certificates and the dedicated service. Use a synthetic loopback listener. Require HTTP 200 with the pinned client certificate. Reject missing and untrusted client certificates before forwarding HTTP. Confirm unchanged firewall rules and a closed tunnel afterwards. Keep the production Traefik file outside the watched directory until Task 11. Verify the units on Framework.

```bash
ssh framework 'sudo -n systemd-analyze verify /etc/systemd/system/familybudget-prod-*.service /etc/systemd/system/familybudget-prod-*.timer'
```

### Task 11. Switch one writer site (R2, R4, R5, R6, R7)

**Files and interfaces:** Use `docs/FRAMEWORK_PRODUCTION.md`, the installed system units, the verified digests, the private cutover journal and the original cloud configuration. Produce the measured write outage and the activation boundary. Never guess a DNS target from a cached answer.

- [ ] **11.1 Confirm DNS and issue the certificate. HUMAN CHECKPOINT:** The owner changed the address early. The registrar panel has no separate TTL control. Verify both authorities, the reserved home address, ports 80 and 443, TTL 86400 and no AAAA. Preserve the old address. Require explicit permission to publish the permanent router and issue the HTTP-01 certificate with the tunnel closed. Follow the runbook. Require trusted TLS, a gateway error on the new address and cloud health 200 by the old address. Never enable temporary cloud forwarding.

```bash
for ns in ns1.reg.ru ns2.reg.ru; do dig @"$ns" +noall +answer fb.ikeniborn.ru A; dig @"$ns" +noall +answer fb.ikeniborn.ru AAAA; done
```

- [ ] **11.2 Freeze cloud writes. HUMAN CHECKPOINT:** Obtain approval for the write outage, cached DNS risk, rollback conditions and a 14-day recovery period. Report the DNS interruption separately. Repeat the preflight and require the identical tip and healthy baseline. Follow the runbook to fence restarts, stop the old ingress, finish the bot and drain both application workers. Verify stopped writers and no automatic restart. Require zero queued, failed or in-flight writes and no lost lock before final capture.

```bash
ssh ikenibornbudget 'docker inspect familybudget-backend familybudget-bot --format "{{.Name}} {{.State.Running}} {{.HostConfig.RestartPolicy.Name}}"'
```

- [ ] **11.3 Verify the frozen restore.** Run the final capture and compare commands in the runbook. Require both backup receipts and zero unexplained differences from the frozen source. Use fresh target storage. Run Alembic and verify the image head. Recheck the approved SHA. Record the elapsed outage before continuing. On any failure, use the pre-activation rollback in Task 12.

```bash
ssh framework 'cd /opt/familybudget-prod && sudo -n python3 bin/deploy.py --check'
```

- [ ] **11.4 Recheck the approved address.** Do not change DNS or reinstall the router. Verify both authorities and trusted TLS with the tunnel still closed. Require the frozen source, fetched copy and prepared restore to agree. On a failure or after 20 minutes before activation, keep Framework fenced and apply the approved pre-activation rollback. The owner restores the previous A record after cloud verification. Stop both sites on uncertainty.

```bash
for ns in ns1.reg.ru ns2.reg.ru; do dig @"$ns" +noall +answer fb.ikeniborn.ru A; dig @"$ns" +noall +answer fb.ikeniborn.ru AAAA; done
openssl s_client -connect fb.ikeniborn.ru:443 -servername fb.ikeniborn.ru -verify_hostname fb.ikeniborn.ru -verify_return_error </dev/null
```

- [ ] **11.5 Start Framework.** Use the guarded initial activation from the runbook only after both recovery exercises from 9.3 pass. Require the activation journal entry before the backend starts. Verify database, Redis, private health, tunnel, public health and exactly one polling bot. Measure restored write access. From activation onwards apply only the post-activation recovery path.

```bash
curl --fail --silent --show-error --output /dev/null --write-out '%{http_code}\\n' https://fb.ikeniborn.ru/health
ssh framework 'docker ps --filter label=com.docker.compose.project=familybudget-prod --format "{{.Names}} {{.Image}} {{.Status}}"'
```

### Task 12. Prove recovery and reconcile the result (R1–R7)

**Files and interfaces:** Use the release journal, backup receipts, host probes and private runbook evidence. Update the linked task, architecture and explicit specification pages. Keep the evidence redacted.

- [ ] **12.1 Verify recovery direction.** Reconcile the two rehearsal records from 9.3 with the live decision. On a real failure in Task 11, inspect the durable phase with the command below. Before activation, keep Framework fenced and use the unchanged cloud data with the fixed bot. After activation, quiesce Framework and keep the cloud fenced. **HUMAN CHECKPOINT:** Obtain approval for a separate reverse window. Restore the newest frozen set to separate cloud storage. Require matching audits and exclusive ownership before reversing traffic. If uncertain, keep both writers stopped and escalate. Never run a live rollback merely to demonstrate success.

```bash
ssh framework 'sudo -n python3 -c "import json; print(json.load(open(\"/opt/familybudget-prod/release-state/release.json\"))[\"phase\"])"'
```

- [ ] **12.2 Accept the production flows. HUMAN CHECKPOINT:** With separate owner approval, start and verify backups during acceptance to avoid missing the nightly run. Keep boot recovery and release polling disabled until acceptance. The owner uses an existing passkey, opens the Mini App, checks the bot and records a controlled transaction. Require one durable record, a matching balance on reload and a live second-session update. Compare desktop, tablet and phone behavior. Repeat the R2 baseline and require unchanged shared services and no Traefik restart.

```bash
ssh minipc 'docker inspect minipc-platform-traefik-1 --format "{{.State.StartedAt}} {{.RestartCount}}"'
ssh framework 'systemctl show familybudget-prod-backup.timer familybudget-prod-resume.service familybudget-prod-deploy.timer -p Id -p ActiveState -p UnitFileState'
```

- [ ] **12.3 Enable operations after acceptance.** Enable recovery for the next boot. Take a current backup and ensure the backup timer is active. Verify the latest completed backup from both locations. Require the authorized SHA and running containers to remain unchanged during a repeated poll. Then enable the deploy timer. Verify the bot and successful reporting independently. Confirm the retained cloud writers remain off. Record the recovery expiry and owner. Keep retirement with the owner.

```bash
ssh framework 'systemctl list-timers --all "familybudget-prod-*" --no-pager'
ssh framework 'systemctl show familybudget-prod-deploy.service familybudget-prod-backup.service -p Result -p ExecMainStatus'
```

- [ ] **12.4 Perform the separate final integration review.** Reconcile each requirement, changed path and observed result against the checked artifacts. Confirm the code graph state and scenario bindings or record graph_unavailable. Update iwiki, run lint and inspect the task history. Run check-chain result against this plan with the original test base as the comparison. Require no missing outcome, unsafe rollback or pending approval. Preserve pending status until all live checks pass. Use the following diff for evidence.

```bash
git diff --stat 98a8ac0363a428b360ad230f63931d6b906890a4 HEAD
```
