---
review:
  spec_hash: "3b5382ac3fbce515"
  last_run: 2026-12-12
  phases:
    structure: { status: passed }
    coverage: { status: passed }
    clarity: { status: passed }
    consistency: { status: passed }
  findings: []
chain:
  intent: docs/superpowers/intents/2026-12-12-framework-production-migration-intent.md
---
# FamilyBudget production on Framework

This design covers the transfer from the cloud and subsequent production releases. The [approved intent](../intents/2026-12-12-framework-production-migration-intent.md) defines the acceptance criteria. The cloud service remains authoritative until the approved switch.

## Acceptance (from intent)

- Users can open https://fb.ikeniborn.ru with trusted TLS, sign in with an existing passkey and use the Telegram Mini App.
- A user can record one transaction and see it once after reload. A second session receives the WebSocket update and shows the same balance.
- The production bot answers a controlled request. The backend can reach the Telegram Bot API. Both use the Mini PC outbound proxy. Operators can distinguish bot failure from successful deployment polling.
- Operators can promote the tested images to Framework after manual approval of a production revision. An unapproved or unverifiable release leaves production unchanged.
- Operators can restore the production database and uploads from either Framework local storage or Mini PC MinIO. They can recover on the cloud host without losing writes accepted on Framework.

Done when: users complete the production flows on Framework, health checks pass, an approved release succeeds and recovery evidence covers both sides of the first new write. Record the agreed cloud recovery window.

## R1. Runtime ownership and isolation

Run `familybudget-prod` under `/opt/familybudget-prod` on Framework. Use the existing four GHCR images by digest. Keep reviewed deployment files on the host. Fetch only Git metadata and image content during a release. Never run a server build or execute files from a fetched revision.

Use dedicated persistent PostgreSQL and Redis volumes. Keep their ports inside the project network. Publish the backend only on a reserved IPv4 loopback port. Give the bot the internal backend URL. Preserve writable uploads, local backups and logs. Preserve the production timezone, origin, WebAuthn settings, signing keys, Telegram identity, internal API credentials, VAPID keys and write-behind behavior. Keep the existing shared PostgreSQL service and all test resources separate.

Retain PostgreSQL 16, UTF8, C collation and character classification, 256 locks per transaction, pg_stat_statements and pg_trgm. Check available memory under representative load, free space for both restores, port ownership and network overlap before provisioning. Set explicit resource limits. Stop on a conflicting allocation.

Separate application settings from backup credentials. Restrict local configuration, temporary files, release state and evidence to the operator. Keep addresses, private keys, data and raw logs out of the public repository. Install system services independently of interactive logins. Disable automatic writer startup outside the recorded active state.

**Verify.** Render with synthetic values. Reject mutable image references, published database or cache ports, non-loopback backend publication and a missing proxy. Inspect runtime bindings, image identities, resource limits and volume ownership. Confirm data survives a restart and shared services keep their baseline.

## R2. Public ingress and Telegram egress

Keep Mini PC Traefik as the only public entry point. Add a namespaced dynamic file for the exact production hostname. Preserve the four routes in `traefik/conf.d/app.yml.tmpl`, including WebSocket timeouts, Telegram framing, static caching, compression and the request limit. Leave the test route, shared entry points and ACME store intact.

Use a separate stunnel service on Framework to forward the protected LAN connection to the loopback backend. Bind the TLS listener only to the reserved LAN address. The owner requires an open LAN and unchanged host firewall rules. LAN clients can reach the TCP listener. Pin the Mini PC client certificate in stunnel. Reject a missing or untrusted certificate before forwarding HTTP. Configure both Traefik transports with the client certificate, the trusted server certificate authority and a verified server name. Keep the existing stunnel service unchanged. Record certificate expiry and the rotation procedure.

The owner chose [HTTP-01](https://letsencrypt.org/docs/challenge-types/#http-01-challenge) after the A record changes and accepts an HTTPS interruption. Verify port 80, both authoritative answers and the absence of an unexpected AAAA record. Use the existing resolver and the permanent production router. The owner declined temporary forwarding to the cloud. Require trusted TLS and a gateway error while the tunnel is closed. Keep it closed through the private checks. On failure, hold traffic and apply R7. Do not copy the cloud key or edit ACME storage.

Set `TELEGRAM_PROXY_URL` for the backend and bot to the same operator-supplied Mini PC `outbound-proxy` LAN endpoint. Use the application-specific clients for all Bot API and file calls, including both bot request transports. Route the deployment reporter through that proxy too. Reject an empty or unexpected endpoint before launch. Avoid a global proxy setting. Preserve the separate Mini PC test bridge.

**Verify.** Check TLS chain and hostname, standard and Mini App headers, request size, WebSocket upgrade and cache behavior. Confirm an untrusted client cannot reach the backend. Compare Traefik start time, restart count and prior TLS and HTTP results for fbd, Homepass, Grafana, Jellyfin, MinIO, Nextcloud and iwiki. Use a disposable proxy to prove no direct retry on failure. Check both container paths without sending real rehearsal messages.

## R3. One manual release authorization

Keep the existing `test` build, scans, metadata commit and Mini PC deployment. Verify the exact scanned image and keep all referenced GHCR manifests. Two child manifests for the previous bot were unavailable after a cleanup run. Disable automatic registry deletion and verify that each release digest can be pulled. Preserve the cached recovery images. Replace SSH in `.github/workflows/deploy-prod.yml` with a manual authorization job on `prod`. Bind the successful job name to the exact production SHA. Limit dispatch to the repository owner. Report authorization only in Actions. Installation success comes from Framework.

Use a systemd timer on Framework. Poll the [public Actions API](https://docs.github.com/en/rest/actions/workflow-runs) every five minutes with a request timeout. Skip the remaining requests when the latest dispatch has already been processed. Serialize deployments, recovery and backups with one host lock. Store the last decision and both the current and previous image sets atomically in private state. A failed API call leaves the running release intact. Never infer authorization from a branch update, workflow display title or old cloud job.

1. Match the repository, workflow path, event, branch, owner, triggering actor, successful run and exact successful job attempt to the current production tip.
2. Verify that the tip is a merged same-repository `test` to `prod` PR. Match its second parent to the merged test revision.
3. Reuse the installed `deploy/minipc-test/release_metadata.py` verifier on that test revision. The production first-parent history omits the test metadata commit. Pass a read-only API client and compare both VERSION and IMAGE_VERSIONS.json with production.
4. Require the successful test build and attestation, a complete four-image manifest and forward release history. Reject stale, ambiguous, failed or mismatched evidence. Treat an applied revision as a no-op.
5. Pull by digest before the write freeze. Recheck the approved tip and running baseline before stopping any service. Keep the timer disabled until the first cutover passes.

**Verify.** Use real Git fixtures with merged histories and recorded API shapes. Reject a wrong actor, failed attempt, obsolete SHA, forged job name, altered manifest, unrelated parent and superseded release before any runtime change. Prove a single owner dispatch can apply once. Verify the timer can run without a logged-in user.

## R4. Bot handoff and deployment reporting

The legacy polling paths [discard pending updates](https://docs.python-telegram-bot.org/en/v21.10/telegram.ext.updater.html#telegram.ext.Updater.start_polling). Disable that discard in both startup paths. On SIGTERM or SIGINT, stop accepting updates, finish queued handlers and close the scheduler, application and API client once. Exit through the main coroutine. Keep the backend available until the bot has stopped. Refuse handoff if a handler could still be active. The old cloud process waits indefinitely even after cleanup. Signal it once and verify fresh updater, application and API shutdown evidence before stopping the idle container. Escalate if cleanup cannot be proved.

Rehearse baseline recovery with the current production digests. Ship the bot fix through the next patch release and validate it on test before production. Stage the verified corrected bot for both forward and reverse startup. Never start a second consumer with the production token. Suppress proxy credentials and Bot API tokens in logs.

**Verify.** Queue an update during a simulated pause. Verify processing after restart without a discard request. Exercise termination during an active handler. Check the container, polling start, backend health and proxied Telegram connectivity independently of the timer. Verify a controlled owner interaction after cutover. Report applied, failed or blocked state with the production SHA to the configured owner through the proxy. Preserve local evidence if notification fails. A reporting failure must never replay a migration.

## R5. Backup and rehearsal

Keep daily local SQL gzip files compatible with the existing backend health check. Include uploads and an integrity manifest with each recovery set. Record the image digests, Alembic revision, checksums, row counts, sequence state and per-account totals by record type. Keep financial detail only in protected storage.

Publish the completion marker last. Separate rehearsal, rollback and daily sets under the existing FamilyBudget MinIO prefix. Use `database.sql.gz` inside each remote set to avoid the legacy cloud cleanup filter for `backup_*.sql.gz`. Verify the downloaded bytes against the original checksums. Separate the local and MinIO success results. Keep the last good sets on failure and preserve the existing seven-day retention for completed daily sets. Never prune unrelated objects or the active rollback set.

The owner accepts the possibility of losing both copies in one site-wide incident. External S3 is excluded. The shared Framework database backup timer does not own FamilyBudget backups.

After plan approval, transfer the production snapshot over SSH into a restricted rehearsal directory. Use a [consistent PostgreSQL snapshot](https://www.postgresql.org/docs/16/app-pgdump.html) for data and audit queries. Check uploads before and after capture. If they change, repeat the capture. Verify sequences separately at the frozen boundary. Use separate networks, volumes and synthetic application secrets. Block external traffic and published ports for the rehearsal copy. Do not start a live bot, scheduler with external access or production notifications. Use synthetic fixtures for connectivity tests. Preserve the existing daily backup schedule in the source timezone across the move to UTC on Framework.

**Verify.** Restore the local and downloaded sets separately into clean isolated targets. Fail on SQL errors, an incomplete set, unsafe archive members or any unexplained difference. Check schema, extensions, all application tables, balances, uploads and sequence safety before enabling the application. Exercise a reverse restore with a synthetic post-activation record. Record timings and resource headroom. Stop for a new outage decision if the estimate exceeds 20 minutes.

## R6. First cutover

The registrar panel has no separate TTL control. The owner changed the A record before the write freeze and approved early certificate issuance. Preserve the original address. Record when both authorities confirm the reserved Mini PC address, the 86400-second TTL and no AAAA record. Publish the exact-host router and verify R2 with the tunnel closed. Keep the cloud as the only writer during this step. Do not repeat the DNS change.

Until activation, clients on the new address receive a gateway error. After the freeze, clients with the old address can lose access for the remaining cache lifetime. A DNS reversal carries the same delay. Obtain separate owner approval for the write outage, remaining DNS risk, rollback conditions and a 7 to 14 day cloud recovery period. Report the DNS disruption separately from the measured write outage. Start the outage clock at the write freeze.

1. Verify the candidate, recovery evidence and operator authorization. Freeze competing deployments and backup jobs. Record the original [cloud restart policies](https://docs.docker.com/engine/containers/start-containers-automatically/) and disable automatic writer restarts. Stop public traffic to the old backend and drain the bot.
2. Wait for write-behind processing. The worker takes a Redis lock before removing a queue item. An empty list alone cannot prove completion. Acquire the same lock with a unique, expiring maintenance owner only with empty pending and failed queues. Check for in-flight transactions and retries. Keep ownership through backend shutdown. Recheck ownership, queues and database sessions after shutdown. Stop on lost ownership or uncertain work.
3. Capture final PostgreSQL and uploads with all writers stopped. Verify both backup locations. Restore into clean production storage. Keep the rehearsal copy separate. Start Redis with no outstanding jobs. Compare frozen source and destination before migrations. Run Alembic for the authorized images and verify the resulting revision.
4. Recheck the approved revision, both authoritative answers and trusted public TLS with the tunnel closed. Confirm the cloud remains fenced. Check elapsed time against the agreed rollback point. Record the activation boundary durably before starting the backend. Its scheduler can write before a browser connects.
5. Verify private health and database and Redis readiness. Open the protected ingress and check the public origin. Start exactly one fixed bot. Check the production flows and health metrics from the intent. Record the time when writes resume. Enable subsequent deployment polling after acceptance.

**Verify.** Rehearse a busy worker, a failed queue, a missing lock, a stale source, TLS failure and a reboot with the old writers fenced. Require at most one writable site throughout. Check for unexpected duplicate records and validate the first accepted write across sessions.

## R7. Recovery and later releases

Before backend activation, leave the original cloud database and uploads untouched. On an approved rollback, fence Framework and confirm that it never started a writer. Revive the cloud application with the corrected bot. Confirm health and exclusive writer ownership before asking the owner to restore the previous A record. Verify both authorities and account for cached answers. Withdraw only the production router under the approved rollback. Never enable temporary cloud forwarding.

From the activation boundary onwards, assume Framework has accepted writes. Stop intake, keep the cloud fenced and obtain a separate reverse-transfer window. Repeat the drain and transfer the latest verified database and files back to separate cloud storage. Use compatible verified images. Reconcile both sides before enabling cloud writers or routing traffic back. Preserve the existing cloud volumes. If source state or recovery integrity is uncertain, keep writes closed and escalate. A DNS change alone cannot recover new writes.

For later approved releases, close the tunnel, drain writers, capture a backup and run the same migration and activation checks locally. Use durable phases for quiescing, backup, migration, activation, active and blocked states. Before activation, recover a failed migration from the matching verified backup and previous images. After activation, preserve new writes and block automatic restoration. On restart, resume only an unambiguous active release. Leave interrupted transitions blocked for reconciliation. Require a fresh owner decision to retry a failed candidate. An unchanged, already applied release must stay live.

**Verify.** Inject failure before and after migration, before and after the activation boundary, during notification and across service restart. Confirm rollback preserves the latest committed data. Perform a separate final integration review. Retain the cloud deployment with writers stopped for the agreed window. Leave retirement to the operator.
