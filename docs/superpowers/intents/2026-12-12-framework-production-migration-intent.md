---
review:
  intent_hash: "aefd1cd2ea483a36"
  last_run: 2026-12-12
  phases:
    structure: { status: passed }
    completeness: { status: passed }
    clarity: { status: passed }
    consistency: { status: passed }
    alignment: { status: passed }
  findings: []
workflow:
  route: chain
  continuation: full
---
# Intent: Move FamilyBudget production to Framework

**Date:** 2026-12-12
**Status:** approved

## Objective

Move the production workload from the external cloud to Framework. Preserve the existing public origin, financial records and release controls. Keep the Mini PC test environment independent.

## Desired Outcomes

- Users can open https://fb.ikeniborn.ru with trusted TLS, sign in with an existing passkey and use the Telegram Mini App.
- A user can record one transaction and see it once after reload. A second session receives the WebSocket update and shows the same balance.
- The production bot answers a controlled request. The backend can reach the Telegram Bot API. Both use the Mini PC outbound proxy. Operators can distinguish bot failure from successful deployment polling.
- Operators can promote the tested images to Framework after manual approval of a production revision. An unapproved or unverifiable release leaves production unchanged.
- Operators can restore the production database and uploads from either Framework local storage or Mini PC MinIO. They can recover on the cloud host without losing writes accepted on Framework.

## Health Metrics

- Compare source and restored schema revision, table counts, financial totals by account and upload checksums at the same write boundary. Require zero unexplained differences.
- Require zero pending, failed and in-flight financial writes at final capture. Allow at most one writable production instance and one active production bot.
- Compare TLS and HTTP results for the test site and existing Mini PC routes before and after the change. Preserve Traefik start time and restart count.
- Measure downtime from the write freeze to restored write access. Use 10 to 20 minutes as an estimate. Reassess it after rehearsal.
- Require HTTPS health status 200 and a successful bot check. Verify a restore from each backup location. Record each result separately.
- Verify Telegram API access from both Framework containers through the Mini PC proxy. Require zero direct Telegram requests if the proxy fails.

## Strategic Context

- Interacts with: GitHub Actions, GHCR, Framework workloads, Mini PC Traefik, DNS, Telegram, web clients, WebAuthn, Framework local storage and Mini PC MinIO.
- Priority trade-off: protect financial data and recovery before reducing downtime or cloud cost.
- On 2026-12-12, the owner accepted that a site-wide failure could destroy both backups. External S3 is deferred.

## Constraints

### Steering

- Rehearse on the current production release. Measure restore time and check available memory under representative Framework load.
- Keep the existing cloud installation available for recovery for 7 to 14 days after cutover. Review stability and a subsequent release before any retirement decision.

### Hard

- Keep production PostgreSQL and Redis private to a dedicated Compose project. Preserve persistent storage and the existing shared PostgreSQL installation.
- Use Mini PC Traefik for HTTPS. Restrict cross-host backend access to this ingress. Preserve production route behavior, origin, credentials and signing keys.
- Route all server-side Telegram traffic on Framework through the existing Mini PC `outbound-proxy` LAN endpoint. Include polling, authentication, files, notifications and reminders. Keep other outbound traffic unchanged.
- Build only in CI. Pull all four images by verified digest. Preserve the test release checks, the test-to-prod PR and manual production authorization.
- Keep production data and secrets out of test, source control, logs and review artifacts. Block public ingress, real notifications and production consumers on the rehearsal stack.
- Keep backups on Framework and in Mini PC MinIO. Verify recovery from both before cutover. Exclude external S3 from this migration.
- Freeze new writes and drain outstanding operations before final capture. After Framework accepts writes, transfer and verify those writes before routing traffic back.

## Autonomy Zones

- Full autonomy: Read project sources and operational metadata. Prepare local artifacts, code and tests within the approved stage.
- Guarded: After design and plan approval, rehearse with a protected production copy on Framework. Verify isolation before transferring data. Record checks without private data.
- Proposal-first: Obtain separate approval before changing DNS, including TTL, or interrupting production. Agree on the cutover window and rollback conditions first.
- No autonomy: Leave manual production release approval and cloud retirement to the operator. Never delete existing Docker volumes or expose credentials.

## Stop Rules

- Halt if release identity, source data, queue state, restore integrity, isolation or exclusive writer ownership cannot be verified.
- Halt if TLS, bot access, rollback rehearsal, recovery from either backup location or the baseline checks fail.
- Escalate if the expected outage exceeds 20 minutes, a Telegram update could be silently discarded or a shared service needs a policy change.
- Done when: users complete the production flows on Framework, health checks pass, an approved release succeeds and recovery evidence covers both sides of the first new write. Record the agreed cloud recovery window.
