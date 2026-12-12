# FamilyBudget production on Framework

Use this guide for the [approved transfer](superpowers/specs/2026-12-12-framework-production-migration-design.md) and later production releases. Track execution in the private task ledger. The repository describes the procedure. Check the current writer and DNS before every operation.

## Operating boundaries

- Run the Bash blocks from a private operator shell at the reviewed repository root. Keep the same shell for dependent steps. Use a shell without tracing. Use pinned SSH host keys and passwordless operator sudo. Never display rendered Compose settings, credentials, raw application logs or financial audits.
- Keep the existing cloud deployment authoritative until the owner approves the transfer. Keep at most one writer site and one polling bot. A backend can write at startup.
- Use only verified GHCR digests. Never build on a host. Never remove Docker volumes. Preserve the existing test project and shared PostgreSQL, Traefik, stunnel and firewall settings.
- Give Framework and Mini PC stable LAN reservations. Resolve any conflicting address. Check the reserved ports, account for existing routes and record current CPU, available memory and disk headroom under representative load. Allow space for both copies, all three restores and the retained release.
- Check every exit status. Stop on any failed check or unknown queue, transaction, release, ownership or recovery state. Keep acknowledged data intact. Use the recovery section for the current phase. Escalate an expected outage over 20 minutes or an incomplete estimate to the owner.

## Baselines

Record the current cloud revision, image identities, DNS A, AAAA and TTL answers. Record Mini PC Traefik start time and restart count. From its existing routes, record the status code and trusted TLS result for fbd, Homepass, Grafana, Jellyfin, MinIO, Nextcloud and iwiki. Preserve redirects and authentication challenges. Require the same results after each change. Keep host-specific addresses and measurements in private evidence.

```bash
git status --short
git diff --check origin/test
ssh framework 'free -h && df -h /opt && docker compose version && ip -4 route && ss -lnt'
ssh framework 'docker ps --filter name=framework-database-postgresql --format "{{.Names}} {{.Status}}"'
ssh minipc 'docker inspect minipc-platform-traefik-1 --format "{{.State.StartedAt}} {{.RestartCount}}"'
ssh ikenibornbudget 'docker ps --filter name=familybudget --format "{{.Names}} {{.Image}} {{.Status}}"'
for ns in ns1.reg.ru ns2.reg.ru; do
dig @"$ns" +norecurse +noall +answer fb.ikeniborn.ru A
dig @"$ns" +norecurse +noall +answer fb.ikeniborn.ru AAAA
done
date -u +%FT%TZ
```

## Inactive installation

Require a clean checkout, matching baseline manifest, unused private directories, Python 3.12, Git, Compose v2, requests, PyYAML, boto3, jq and stunnel. Install only reviewed files. Keep the system units and the router inactive. SSH streams keep the production snapshot off the operator disk. The cloud helper only exports a snapshot until a separately approved freeze.

```bash
set -euo pipefail
umask 077
stage=$(mktemp -d)
mkdir "$stage/bin"
cp deploy/framework-prod/*.py deploy/framework-prod/audit.sql deploy/minipc-test/release_metadata.py "$stage/bin/"
cp deploy/framework-prod/{compose.yaml,env.example,stunnel.conf.in} IMAGE_VERSIONS.json "$stage/"
cp -r deploy/framework-prod/systemd "$stage/"
(cd "$stage" && sha256sum bin/* compose.yaml env.example stunnel.conf.in IMAGE_VERSIONS.json systemd/* > SHA256SUMS)
ssh framework 'sudo -n mkdir -m 700 /opt/familybudget-prod'
tar -C "$stage" -cf - bin compose.yaml env.example stunnel.conf.in IMAGE_VERSIONS.json systemd SHA256SUMS | ssh framework 'sudo -n tar -xf - --no-same-owner -C /opt/familybudget-prod'
ssh framework 'sudo -n bash -c "cd /opt/familybudget-prod && sha256sum --quiet -c SHA256SUMS && install -d -m 700 release-state backups data logs tls"'
ssh ikenibornbudget 'sudo -n mkdir -m 700 /var/tmp/familybudget-transfer'
(cd "$stage" && sha256sum bin/{backup.py,audit.sql,runtime.py,drain.py,release_metadata.py} > CLOUD-SHA256SUMS)
tar -C "$stage" -cf - bin/{backup.py,audit.sql,runtime.py,drain.py,release_metadata.py} CLOUD-SHA256SUMS | ssh ikenibornbudget 'sudo -n tar -xf - --no-same-owner -C /var/tmp/familybudget-transfer'
ssh ikenibornbudget 'sudo -n bash -c "cd /var/tmp/familybudget-transfer && sha256sum --quiet -c CLOUD-SHA256SUMS"'
printf 'Reviewed files installed. Private staging directory %s\n' "$stage"
```

Copy only the current Mini PC backup credentials and prefix into root-only storage. Keep these out of the application. This migration excludes external S3. A site-wide failure can destroy both copies.

```bash
set -euo pipefail
ssh ikenibornbudget 'sudo -n python3 -' <<'PY' | ssh framework 'sudo -n python3 -c "import json, os, sys; os.umask(0o077); data=json.load(sys.stdin); json.dump(data, open(\"/opt/familybudget-prod/minio.json\", \"x\"))"'
import json, shlex, subprocess
from pathlib import Path
info, = json.loads(subprocess.check_output(["docker", "inspect", "familybudget-backend"]))
env = dict(v.split("=", 1) for v in info["Config"]["Env"])
values = {k: env[k] for k in ("S3_ENDPOINT_URL", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET_NAME", "S3_REGION")}
line, = [line for line in Path("/opt/budget/.env").read_text().splitlines() if line.startswith("S3_PATH_PREFIX=")]
values["S3_PATH_PREFIX"], = shlex.split(line.split("=", 1)[1], comments=True)
if not all(values.values()) or values["S3_ENDPOINT_URL"].rstrip("/") != "https://s3.ikeniborn.ru":
    raise SystemExit("Unexpected backup destination")
print(json.dumps(values))
PY
ssh framework 'sudo -n python3 -B -' <<'PY'
import sys
sys.path.insert(0, "/opt/familybudget-prod/bin")
import backup
store = backup.Minio(backup.ROOT / "minio.json")
store.keys("rehearsal/")
print("Mini PC namespace readable")
PY
```

## Isolated rehearsal

1. Allocate a new private project. Confirm three PostgreSQL containers on one internal network. Require no published ports or external routes. An exposed image port without a host binding is private. Never start the live bot, application server or scheduler in this project.

```bash
set -euo pipefail
KEY="rehearsal/$(date -u +%Y%m%d_%H%M%S)-$(openssl rand -hex 4)"
ssh framework "sudo -n python3 -B - '$KEY'" <<'PY'
import json, os, secrets, subprocess, sys, yaml
from pathlib import Path
os.umask(0o077)
root = Path("/opt/familybudget-prod")
sys.path.insert(0, str(root / "bin"))
import backup
from release_metadata import validate_manifest
key = sys.argv[1]
if not backup.KEY.fullmatch(key) or not key.startswith("rehearsal/"):
    raise SystemExit("Unsafe rehearsal key")
path = root / key
path.mkdir(parents=True)
project = "familybudget-rehearsal"
label = "label=com.docker.compose.project=" + project
if any(subprocess.check_output(["docker", *args, "--filter", label]).strip()
       for args in (["ps", "-aq"], ["network", "ls", "-q"])):
    raise SystemExit("Rehearsal project already exists")
images = validate_manifest(json.loads((root / "IMAGE_VERSIONS.json").read_text()))
pg = yaml.safe_load((root / "compose.yaml").read_text())["services"]["postgres"]
pg.update(image=images["postgresql"], restart="no", cpus=1, mem_limit="1g")
pg["environment"]["POSTGRES_PASSWORD"] = secrets.token_hex(24)
services = {name: dict(pg, volumes=[f"./{name}/postgres:/var/lib/postgresql/data"]) for name in ("local","remote","reverse")}
config = {"name": project, "services": services, "networks": {"default": {"internal": True}}}
(path / "compose.yaml").write_text(yaml.safe_dump(config))
subprocess.run(["docker", "compose", "up", "-d", "--wait", "--wait-timeout", "120", "--no-build"], cwd=path, check=True)
network, = json.loads(subprocess.check_output(["docker", "network", "inspect", project + "_default"]))
ids = [f"{project}-{s}-1" for s in services]
containers = json.loads(subprocess.check_output(["docker", "inspect", *ids]))
if not network["Internal"] or len(network["Containers"]) != 3:
    raise SystemExit("Unexpected rehearsal network")
for info in containers:
    if (info["HostConfig"]["PortBindings"] or list(info["NetworkSettings"]["Networks"]) != [project + "_default"]
            or info["Config"]["Image"] != images["postgresql"] or info["HostConfig"]["RestartPolicy"]["Name"] != "no"
            or any(m["Type"] != "bind" or not Path(m["Source"]).is_relative_to(path) for m in info["Mounts"])):
        raise SystemExit("Unsafe rehearsal container")
print("Private PostgreSQL targets ready", key)
PY
ssh framework 'docker ps --filter label=com.docker.compose.project=familybudget-rehearsal --format "{{.Names}} {{.Ports}} {{.Status}}"'
```

2. Check that the source and four digests have not changed. Record the snapshot ID, timings and separate local and remote results. The source checks the exported snapshot and upload tree. Repeat a changed capture with a fresh key. Keep the failed set separate. The completion receipt covers the manifest and both files.

```bash
set -euo pipefail
time ssh ikenibornbudget 'sudo -n python3 -B /var/tmp/familybudget-transfer/bin/backup.py --root /var/tmp/familybudget-transfer export' | ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py receive '$KEY'"
time ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py publish '$KEY'"
RECEIPT=$(ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py verify '$KEY'" | jq -er .receipt)
time ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py fetch '$KEY' '$RECEIPT'"
```

3. Restore the two sets into separate empty targets. Require exact audit equality, including schema, extensions, Alembic revision, sequences, counts, per-account totals and file checksums. The AI settings singleton uses an explicit ID. Preserve its unused sequence.

```bash
set -euo pipefail
time ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py restore '$KEY' familybudget-rehearsal-local-1"
time ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py restore '$KEY' familybudget-rehearsal-remote-1 --fetched"
ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py compare '$KEY' familybudget-rehearsal-local-1"
ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py compare '$KEY' familybudget-rehearsal-remote-1 --fetched"
```

4. Verify reverse recovery after a synthetic write on the local copy. Preserve the remote restore for the candidate check. The synthetic table must remain exclusive to the disposable rehearsal.

```bash
time ssh framework "sudo -n python3 -B - '$KEY'" <<'PY'
import os, sys
from pathlib import Path
os.umask(0o077)
sys.path.insert(0, "/opt/familybudget-prod/bin")
import backup
key = sys.argv[1]
if not backup.KEY.fullmatch(key) or not key.startswith("rehearsal/"):
    raise SystemExit("Unsafe rehearsal key")
path = backup.ROOT / key
source = "familybudget-rehearsal-local-1"
target = "familybudget-rehearsal-reverse-1"
with backup.lock(backup.ROOT / "release-state"):
    original = backup.verify_set(backup.ROOT / "backups" / key)
    if backup.target_uploads(source) != path / "local/uploads" or backup.target_uploads(target) != path / "reverse/uploads":
        raise SystemExit("Unexpected rehearsal bind")
    backup.sql(source, "CREATE TABLE public.fb_rehearsal_probe(id bigint PRIMARY KEY); INSERT INTO public.fb_rehearsal_probe VALUES (1);")
    latest = backup.capture(path / "latest", original["images"], source=source, uploads=path / "local/uploads")
    backup.restore(latest, target)
    if backup.sql(target, "SELECT count(*) FROM public.fb_rehearsal_probe WHERE id = 1") != "1":
        raise SystemExit("Missing reverse write")
    print("Reverse transfer verified with exactly one new row")
PY
```

5. Measure available resources again. Keep the private copies for the review. After checking the candidate, stop only this rehearsal project. The bind directories remain available.

```bash
ssh framework "sudo -n docker compose -f '/opt/familybudget-prod/$KEY/compose.yaml' down --timeout 30"
ssh framework 'docker ps -a --filter label=com.docker.compose.project=familybudget-rehearsal --format "{{.Names}}"'
ssh framework 'free -h && df -h /opt'
```

## Test and release

1. Open a PR into test. Require green PR checks and the owner's review and merge. Require the VERSION-changing test push, security scan, exact attestation and all four matching test digests. Check that the bot is healthy, has started polling and handles the owner's test interaction. Check the shutdown and queued-update tests.
2. Use the retained remote rehearsal target. If the source or candidate has changed, repeat the isolated rehearsal from fresh storage. Run only Alembic in the backend image on the internal network. Require matching current and head revisions. This release has no schema changes. Stop on any audit difference.

```bash
set -euo pipefail
git fetch origin test
gh run list --workflow build-and-push.yml --branch test --limit 3 --json headSha,status,conclusion,databaseId
CANDIDATE=$(PYTHONPATH=deploy/framework-prod python3 - <<'PY'
from authorize import git, github, verified_release
import json
release = verified_release(".", git(".", "rev-parse", "origin/test"), api=github)
if not release:
    raise SystemExit("Unverified test candidate")
print(json.dumps(release))
PY
)
ssh minipc 'docker ps --filter label=com.docker.compose.project=familybudget-test --format "{{.Names}} {{.Image}} {{.Status}}"'
curl -fsS https://fbd.ikeniborn.ru/health | jq -e --arg v "$(jq -er .version <<<"$CANDIDATE")" '.status=="healthy" and .version==$v'
IMAGE=$(jq -er .images.backend <<<"$CANDIDATE")
ssh framework "sudo -n python3 -B - '$IMAGE'" <<'PY'
import json, os, re, subprocess, sys
image = sys.argv[1]
if not re.fullmatch(r"ghcr\.io/ikeniborn/familybudget-backend@sha256:[0-9a-f]{64}", image):
    raise SystemExit("Invalid image")
subprocess.run(["docker", "pull", "--quiet", image], check=True)
info, = json.loads(subprocess.check_output(["docker", "inspect", "familybudget-rehearsal-remote-1"]))
net, = json.loads(subprocess.check_output(["docker", "network", "inspect", "familybudget-rehearsal_default"]))
if not net["Internal"] or info["HostConfig"]["PortBindings"]:
    raise SystemExit("Missing isolation")
password = dict(v.split("=", 1) for v in info["Config"]["Env"])["POSTGRES_PASSWORD"]
env = dict(os.environ, DATABASE_URL=f"postgresql+asyncpg://familybudget:{password}@remote:5432/familybudget", ADMIN_TELEGRAM_ID="1")
cmd = ["docker", "run", "--rm", "--network", "familybudget-rehearsal_default", "--pull", "never",
       "-e", "DATABASE_URL", "-e", "ADMIN_TELEGRAM_ID", image, "-m", "alembic",
       "-c", "backend/db/migrations/alembic.ini"]
for args in (["upgrade", "head"], ["current"], ["heads"]):
    result = subprocess.run(cmd + args, env=env, capture_output=True, timeout=300)
    if result.returncode:
        raise SystemExit("Candidate migration check failed")
    if args[0] != "upgrade":
        print(result.stdout.decode().split()[0])
PY
ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py compare '$KEY' familybudget-rehearsal-remote-1 --fetched"
```

3. Confirm that the corrected bot image can start in the cloud on rollback. Confirm the estimate with the owner. Have the owner promote the reviewed test tip through a protected PR into prod. The owner must run **Authorize Framework production release** on prod. A successful authorization does not indicate installation.
4. Reserve the reviewed subnet and loopback port. Check each allocation on Framework first. Copy the application identity only over SSH. Generate fresh database and cache passwords on Framework. The application-specific Telegram proxy must use the Mini PC LAN address on port 18888. Keep the test bridge unchanged. Stop if the live values require different literal encoding.

```bash
set -euo pipefail
FRAMEWORK_IP=$(ssh -G framework 2>/dev/null | awk '$1=="hostname" {print $2}')
MINIPC_IP=$(ssh minipc "ip -j route get '$FRAMEWORK_IP'" | jq -er '.[0].prefsrc')
LAN_IFACE=$(ssh framework "ip -j route get '$MINIPC_IP'" | jq -er '.[0].dev')
TLS_PORT=18443
BACKEND_PORT=18080
ssh framework "ip -4 route; sudo -n ss -H -ltn | awk '{print \$4}' | grep -E ':($BACKEND_PORT|$TLS_PORT)$' || true"
ssh framework 'docker network ls -q | xargs docker network inspect -f "{{range .IPAM.Config}}{{.Subnet}} {{end}}"'
read -r -p "Unused private Docker subnet in CIDR notation: " PROD_SUBNET
python3 -c 'from ipaddress import IPv4Network; import sys; assert IPv4Network(sys.argv[1]).is_private' "$PROD_SUBNET"
ssh ikenibornbudget 'sudo -n python3 -' <<'PY' | ssh framework 'sudo -n bash -c "set -eC; umask 077; cat > /opt/familybudget-prod/identity.env"'
import json, subprocess
info, = json.loads(subprocess.check_output(["docker", "inspect", "familybudget-backend"]))
env = dict(v.split("=", 1) for v in info["Config"]["Env"])
names = "JWT_SECRET JWT_ALGORITHM JWT_EXPIRE_DAYS API_INTERNAL_KEY ADMIN_TELEGRAM_ID ADMIN_EMAIL ADMIN_PASSWORD TELEGRAM_BOT_TOKEN TELEGRAM_BOT_USERNAME VAPID_PRIVATE_KEY VAPID_PUBLIC_KEY VAPID_CONTACT_EMAIL SYSTEM_TIMEZONE WORKERS WRITE_BEHIND_ENABLED WEBAUTHN_RP_NAME".split()
if not all(env[k] and not any(c in env[k] for c in ("'", "\n", "\r", "\\")) for k in names):
    raise SystemExit("Review literal encoding privately")
for name in names:
    print(name + "='" + env[name] + "'")
PY
ssh framework "sudo -n python3 -B - '$MINIPC_IP' '$PROD_SUBNET' '$BACKEND_PORT'" <<'PY'
import os, secrets, sys
from pathlib import Path
os.umask(0o077)
root = Path("/opt/familybudget-prod")
with (root / ".env").open("x") as output:
    output.write((root / "identity.env").read_text())
    for key, value in zip(("MINIPC_LAN_IP","PROD_SUBNET","BACKEND_PORT"), sys.argv[1:]):
        print(f"{key}={value}", file=output)
    for key in ("POSTGRES_PASSWORD","REDIS_PASSWORD"):
        print(f"{key}={secrets.token_hex(32)}", file=output)
(root / "identity.env").unlink()
PY
```

5. Verify the untouched production tip, both merge parents, approved attempt and tested metadata. Stage the four images and the corrected cloud bot without starting writers. Preserve the exact release and SHA in the private record. The mirror is bare. Never execute files from it.

```bash
set -euo pipefail
RELEASE=$(ssh framework 'sudo -n python3 -B /opt/familybudget-prod/bin/deploy.py --check')
SHA=$(jq -er .prod_sha <<<"$RELEASE")
BOT_IMAGE=$(jq -er .images.bot <<<"$RELEASE")
ssh framework 'sudo -n python3 -B /opt/familybudget-prod/bin/deploy.py --stage'
ssh ikenibornbudget "docker pull --quiet '$BOT_IMAGE'"
ssh ikenibornbudget "sudo -n python3 - '$BOT_IMAGE'" <<'PY'
from pathlib import Path
import json, os, re, sys
os.umask(0o077)
image = sys.argv[1]
if not re.fullmatch(r"ghcr\.io/ikeniborn/familybudget-bot@sha256:[a-f0-9]{64}", image):
    raise SystemExit("Unexpected bot reference")
target = Path("/var/tmp/familybudget-transfer/fixed-bot.yaml")
with target.open("x") as output:
    json.dump({"services":{"bot":{"image":image,"restart":"no"}}}, output)
PY
```

## Private ingress

Obtain explicit approval for the specific source, destination, interface and TCP port before changing UFW. Confirm default deny and no broader allowance. Keep existing services unchanged. Use the reviewed [Traefik transports](https://doc.traefik.io/traefik/v3.3/routing/services/) and [stunnel peer verification](https://www.stunnel.org/manual.html). Generate the two private keys on their respective hosts. Keep the client files and router outside the watched directory.

```bash
set -euo pipefail
ssh framework "sudo -n ufw allow in on '$LAN_IFACE' proto tcp from '$MINIPC_IP' to '$FRAMEWORK_IP' port '$TLS_PORT' comment 'FamilyBudget Mini PC mTLS'"
ssh framework 'sudo -n bash -s' <<'SH'
set -euC
umask 077
cd /opt/familybudget-prod/tls
test ! -e issuer.key && test ! -e fb-server.key || exit 1
openssl req -x509 -newkey rsa:3072 -nodes -days 730 -subj /CN=FamilyBudgetIssuer -keyout issuer.key -out fb-ca.pem
openssl req -new -newkey rsa:3072 -nodes -subj /CN=familybudget.internal -keyout fb-server.key -out server.csr
printf '%s\n' 'subjectAltName=DNS:familybudget.internal' 'extendedKeyUsage=serverAuth' 'basicConstraints=CA:FALSE' > server.ext
openssl x509 -req -in server.csr -CA fb-ca.pem -CAkey issuer.key -CAcreateserial -days 365 -extfile server.ext -out fb-server.pem
openssl verify -verify_hostname familybudget.internal -CAfile fb-ca.pem fb-server.pem
openssl x509 -enddate -noout -in fb-server.pem
SH
ssh minipc 'sudo -n bash -s' <<'SH'
set -eu
umask 077
mkdir -m 700 /opt/minipc-traefik/.fb-prod
cd /opt/minipc-traefik/.fb-prod
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj /CN=FamilyBudgetMiniPC -addext extendedKeyUsage=clientAuth -keyout fb-client.key -out fb-client.pem
openssl x509 -enddate -noout -in fb-client.pem
SH
ssh framework 'sudo -n cat /opt/familybudget-prod/tls/fb-ca.pem' | ssh minipc 'sudo -n install -m 600 /dev/stdin /opt/minipc-traefik/.fb-prod/fb-ca.pem'
ssh minipc 'sudo -n cat /opt/minipc-traefik/.fb-prod/fb-client.pem' | ssh framework 'sudo -n install -m 600 /dev/stdin /opt/familybudget-prod/tls/fb-client.pem'
python3 deploy/framework-prod/render_ingress.py traefik/conf.d/app.yml.tmpl "$FRAMEWORK_IP" "$TLS_PORT" | ssh minipc 'sudo -n install -m 600 /dev/stdin /opt/minipc-traefik/.fb-prod/fb-prod.yml'
ssh framework "sudo -n bash -s -- '$FRAMEWORK_IP' '$TLS_PORT' '$BACKEND_PORT'" <<'SH'
set -eu
umask 077
cd /opt/familybudget-prod
sed -e "s/@FRAMEWORK_IP@/$1/g" -e "s/@TLS_PORT@/$2/g" -e "s/@BACKEND_PORT@/$3/g" stunnel.conf.in > stunnel.conf
install -m 644 systemd/familybudget-prod-* /etc/systemd/system/
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/familybudget-prod-*
SH
```

Use a temporary empty HTTP server on loopback. A trusted client must succeed. An anonymous client must fail. Confirm that the dedicated listener is inactive afterwards. Never enable the ingress service at boot.

```bash
set -euo pipefail
ssh framework "sudo -n systemd-run --unit=familybudget-prod-probe --property=RuntimeMaxSec=120 --property=PrivateTmp=yes --property=DynamicUser=yes --property=WorkingDirectory=/tmp /usr/bin/python3 -m http.server '$BACKEND_PORT' --bind 127.0.0.1"
trap 'ssh framework "sudo -n systemctl stop familybudget-prod-ingress.service familybudget-prod-probe.service"' EXIT
ssh framework 'sudo -n systemctl start familybudget-prod-ingress.service'
ssh minipc "sudo -n bash -s -- '$FRAMEWORK_IP' '$TLS_PORT'" <<'SH'
set -eu
cd /opt/minipc-traefik/.fb-prod
url="https://familybudget.internal:$2/"
resolve="familybudget.internal:$2:$1"
curl -fsS --noproxy '*' --resolve "$resolve" --cacert fb-ca.pem --cert fb-client.pem --key fb-client.key "$url" -o /dev/null
if curl -fsS --noproxy '*' --resolve "$resolve" --cacert fb-ca.pem "$url" -o /dev/null; then exit 1; fi
SH
ssh framework 'sudo -n systemctl stop familybudget-prod-ingress.service familybudget-prod-probe.service'
trap - EXIT
ssh framework 'systemctl show familybudget-prod-ingress.service -p ActiveState'
```

Record both expiry dates. Rotate before the first expiry. Generate new client and server credentials in separate private staging directories. Verify the issuer, hostname and client pin. During an approved window, stop this tunnel, switch the two credential sets together, reload only the production file and repeat both client checks. Retain the old pair until public acceptance. Keep the existing ACME store and shared Traefik process intact.

## First cutover

1. Obtain explicit approval before lowering TTL. Confirm the reserved public address from the router and external reachability of ports 80 and 443. Save the original address. Change only the A-record TTL to 300. Require both authoritative servers to agree. Check AAAA and stop on an unexpected address. Wait at least 86400 seconds after the last authority changes. Use any larger previously advertised TTL.

```bash
for ns in ns1.reg.ru ns2.reg.ru; do
dig @"$ns" +norecurse +noall +answer fb.ikeniborn.ru A
dig @"$ns" +norecurse +noall +answer fb.ikeniborn.ru AAAA
done
date -u +%FT%TZ
```

2. Obtain explicit approval for the outage, A-record change, rollback conditions and a 7 to 14 day cloud recovery period. Include the measured rehearsal time and DNS and HTTP-01 uncertainty. The owner accepts a temporary HTTPS outage during certificate issuance. Repeat the baseline. Freeze other deployment paths. Check for active backup and scheduled jobs. Record the start of the write freeze in UTC.
3. Save and suspend only the FamilyBudget backup line. Fence writer and ingress restarts. Stop the cloud entry point and bot first. The legacy bot needs fresh evidence of completed handler and API shutdown before terminating its idle process. Require an exclusive expiring lock, no queued or failed work, paired write receipts and no pending database transaction. Never clear or bypass a queue. Require all three processes stopped with restart disabled.

```bash
set -euo pipefail
test "$(ssh framework 'sudo -n python3 -B /opt/familybudget-prod/bin/deploy.py --check' | jq -er .prod_sha)" = "$SHA"
ssh ikenibornbudget 'sudo -n bash -s' <<'SH'
set -euC
umask 077
cd /var/tmp/familybudget-transfer
if pgrep -f '^(/bin/)?(ba)?sh .*[/]scripts/backup.sh' >/dev/null; then exit 1; fi
crontab -l > cron.before
test "$(grep -c '^[^#].*/opt/budget/.*backup' cron.before)" -eq 1
sed '/^[^#].*\/opt\/budget\/.*backup/s/^/# familybudget freeze /' cron.before > cron.fenced
crontab cron.fenced
crontab -l | cmp - cron.fenced
python3 -B bin/drain.py --cloud-freeze /var/tmp/familybudget-transfer/release-state
SH
ssh ikenibornbudget 'docker inspect familybudget-backend familybudget-bot familybudget-traefik --format "{{.Name}} {{.State.Running}} {{.HostConfig.RestartPolicy.Name}}"'
KEY="rollback/$(date -u +%Y%m%d_%H%M%S)-$(openssl rand -hex 4)"
```

4. **Keep the new rollback key.** Repeat step 2 of the isolated rehearsal with this key. Require the frozen local and independently fetched sets to agree. Leave the cloud files and databases intact. Use a fresh production generation. The initial operation compares the two sets, restores the local set and runs Alembic. Require phase `prepared` and the same approval.

```bash
time ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/deploy.py --prepare-initial '$SHA' '$KEY'"
ssh framework 'sudo -n jq -er .phase /opt/familybudget-prod/release-state/release.json'
ssh framework 'sudo -n python3 -B /opt/familybudget-prod/bin/deploy.py --check'
```

5. Recheck elapsed time against the agreed rollback point. Set HOME_IP from the reserved public ingress. Update only the approved A record. Repeat both authoritative checks. Install the exact-host router only after both point to Mini PC. Verify [HTTP-01](https://letsencrypt.org/docs/challenge-types/#http-01-challenge) from outside the LAN. Keep ingress closed during issuance. Never copy the cloud key or edit ACME storage.
6. Stop if the certificate is missing, untrusted or for a different hostname. Check the origin from Framework. Require a gateway error through the closed tunnel. The activation command persists the write boundary before starting the scheduler. From that point onwards, use the post-activation path even if a browser has not connected.

```bash
set -euo pipefail
ssh minipc 'sudo -n bash -s' <<'SH'
set -eu
cd /opt/minipc-traefik
test ! -e conf.d/fb-prod.yml
install -m 600 .fb-prod/fb-client.pem .fb-prod/fb-client.key .fb-prod/fb-ca.pem conf.d/
install -m 600 .fb-prod/fb-prod.yml .fb-prod/activate.yml
mv .fb-prod/activate.yml conf.d/fb-prod.yml
SH
openssl s_client -connect "$HOME_IP:443" -servername fb.ikeniborn.ru -verify_hostname fb.ikeniborn.ru -verify_return_error </dev/null
```

Wait for a trusted certificate. Repeat only the certificate probe while the approved window permits. Confirm the tunnel remains closed.

```bash
ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/deploy.py --activate-initial '$SHA'"
ssh framework 'sudo -n jq "{phase,decision,notified}" /opt/familybudget-prod/release-state/release.json'
curl -fsS https://fb.ikeniborn.ru/ready | jq -e '.ready and .checks.database and .checks.redis'
curl -fsS https://fb.ikeniborn.ru/health | jq -e '.status == "healthy"'
ssh framework 'docker ps --filter label=com.docker.compose.project=familybudget-prod --format "{{.Names}} {{.Status}} {{.Ports}}"'
```

7. Record restored write access in UTC. Require healthy private and public responses, a single polling consumer and successful proxied Bot API probes from both application containers. Check framing, static caching, WebSocket upgrade and the 20 MiB request limit. Verify that fbd and all shared routes retain the original responses and Traefik has not restarted.
8. Have the owner sign in using an existing passkey, open the Telegram Mini App, request a bot response and record one controlled transaction. Require one durable record and an identical balance after reload. Require a live update in the second session. Check mobile, tablet and desktop views.
9. Only after acceptance, enable unattended recovery, backup and polling. Require two verified backup locations, an unchanged active SHA after the duplicate poll, and an independent Telegram report. Check the stopped cloud writers and record the recovery deadline and responsible owner.

```bash
ssh framework 'sudo -n bash -s' <<'SH'
set -eu
systemctl enable familybudget-prod-resume.service
systemctl enable --now familybudget-prod-backup.timer familybudget-prod-deploy.timer
systemctl start familybudget-prod-backup.service
systemctl start familybudget-prod-deploy.service
systemctl list-timers --all 'familybudget-prod-*' --no-pager
systemctl show familybudget-prod-deploy.service familybudget-prod-backup.service -p Result -p ExecMainStatus
jq '{phase,sha:.current.prod_sha,last,decision,notified}' /opt/familybudget-prod/release-state/release.json
SH
```

## Daily operation

- The system timer checks the latest owner dispatch every five minutes. A processed decision skips the remaining GitHub requests. Application monitoring continues. A new approved attempt is required to retry a failed release. Check the private journal even when notifications fail.
- Backups run at 02:00 Europe/Amsterdam. Each recovery set contains database.sql.gz, uploads.tar, manifest.json and a final COMPLETE receipt. Keep receipts private. Only complete managed daily sets older than seven days are rotated after a successful replacement. Keep rollback and rehearsal sets separate. The backend reads health-compatible files through its read-only backup mount.
- If a local or remote backup fails, retain the prior good sets. Inspect host unit status and the separate local and MinIO success messages. Resolve the cause and run the backup service. Use the original local receipt to verify an independent download into fresh storage. Never reuse an occupied restore target.
- For a failed migration before activation, the controller restores the matching set and previous images in a new generation. An interrupted or uncertain phase requires operator reconciliation. On reboot only a durable active release can resume. Do not edit the journal to force a transition.

## Recovery

Inspect the durable phase, failed phase, starting release and current release. Treat an unreadable or uncertain activation boundary as potentially writable. Stop both sites if exclusive ownership cannot be proved. Never use a DNS change alone to recover writes.

```bash
ssh framework 'sudo -n jq "{phase,failed_phase,starting:.starting.prod_sha,current:.current.prod_sha,generation,backup_key}" /opt/familybudget-prod/release-state/release.json'
```

### Before the first activation

Require an approved backout. Confirm Framework has never started its backend on the new generation. Stop the dedicated ingress and keep both timers and writers disabled. Withdraw only the production router and restore the previous A record if changed. Require the original cloud database, uploads and cache to be healthy. If the freeze was partial, reconcile actual processes before issuing any start command. Never start a second bot.

```bash
ssh ikenibornbudget 'sudo -n bash -s' <<'SH'
set -eu
cd /opt/budget
docker start familybudget-backend
curl --fail --silent --show-error --retry 20 --retry-connrefused --retry-delay 2 http://127.0.0.1:8000/ready | jq -e '.ready and .checks.database and .checks.redis'
docker compose -p budget -f docker-compose.yml -f /etc/familybudget/compose.redis-local.yml -f /var/tmp/familybudget-transfer/fixed-bot.yaml up -d --no-deps --no-build --pull never --wait bot
docker start familybudget-traefik
docker inspect familybudget-backend familybudget-bot familybudget-traefik --format '{{.Name}} {{.State.Health.Status}} {{.Config.Image}}'
SH
```

Require the fixed bot digest and fresh polling evidence. Verify cloud TLS, readiness, Telegram and data. Compare the saved root crontab with the fenced version before restoring it. Restore the recorded restart policies only after confirming exclusive cloud ownership.

```bash
ssh ikenibornbudget 'sudo -n bash -s' <<'SH'
set -eu
cd /var/tmp/familybudget-transfer
crontab -l | cmp - cron.fenced
crontab cron.before
for service in backend bot traefik; do
policy=$(jq -er --arg name "$service" '.policies[$name].Name' release-state/cloud-fence.json)
docker update --restart="$policy" "familybudget-$service"
done
SH
```

### After activation

1. Obtain approval for the reverse outage. Select the SHA of the actual writer, including a failed activating candidate. Stop scheduled jobs, close ingress, repeat the drain and verify the newest snapshot in both locations. Require phase `fenced`. Keep both sets of writers closed on any ambiguous outcome.

```bash
set -euo pipefail
ssh framework 'sudo -n systemctl disable --now familybudget-prod-deploy.timer familybudget-prod-backup.timer'
ssh framework 'sudo -n systemctl disable familybudget-prod-resume.service'
ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/deploy.py --reverse '$SHA'"
LATEST=$(ssh framework 'sudo -n jq -er "select(.phase == \"fenced\") | .backup_key" /opt/familybudget-prod/release-state/release.json')
ssh framework "sudo -n python3 -B /opt/familybudget-prod/bin/backup.py send '$LATEST'" | ssh ikenibornbudget "sudo -n python3 -B /var/tmp/familybudget-transfer/bin/backup.py --root /var/tmp/familybudget-transfer receive '$LATEST'"
ssh framework 'sudo -n jq -ce "select(.phase == \"fenced\") | .reversing | {version,images,prod_sha}" /opt/familybudget-prod/release-state/release.json' | ssh ikenibornbudget 'sudo -n bash -c "umask 077; set -C; cat > /var/tmp/familybudget-transfer/reverse-release.json"'
```

2. Verify sufficient cloud disk and memory. Require the original writers to remain stopped. Build a separate Compose configuration from the installed cloud settings with the verified Framework digests. Preserve the existing cloud data volumes. Stop the old database and cache to free memory only under the approved rollback. Restore the latest snapshot to empty bind mounts. Require exact audit equality.

```bash
ssh ikenibornbudget "sudo -n python3 -B - '$LATEST'" <<'PY'
from pathlib import Path
import json, os, subprocess, sys
os.umask(0o077)
root = Path("/var/tmp/familybudget-transfer")
sys.path.insert(0, str(root / "bin"))
import backup
key = sys.argv[1]
if not backup.KEY.fullmatch(key) or not key.startswith("rollback/"):
    raise SystemExit("Unsafe recovery path")
data = backup.verify_set(root / "backups" / key)
release = json.loads((root / "reverse-release.json").read_text())
if release["images"] != data["images"]:
    raise SystemExit("Recovery image mismatch")
base = json.loads(subprocess.check_output(["docker", "compose", "config", "--format", "json"], cwd="/opt/budget"))
path = root / "recovery"
path.mkdir()
result = {"name":"familybudget-cloud-recovery", "services":{}}
for name in ("postgres","redis","backend","bot"):
    item = base["services"][name]
    for field in ("container_name","networks","profiles","ports"):
        item.pop(field, None)
    item.update(image=data["images"]["postgresql" if name == "postgres" else name], restart="no")
    item["volumes"] = [f"./{Path(m['target']).name}:{m['target']}" for m in item["volumes"]]
    if name == "postgres":
        item["volumes"] = ["./postgres:/var/lib/postgresql/data"]
    if name == "backend":
        (path / "backups").mkdir()
        os.link(root / "backups" / key / "database.sql.gz", path / "backups" / ("backup_" + key.split("/")[1][:15] + ".sql.gz"))
        item["ports"] = ["127.0.0.1:8000:8000"]
        item["environment"]["VERSION"] = release["version"]
    result["services"][name] = item
(path / "compose.yaml").write_text(json.dumps(result).replace("$", "$$"))
PY
ssh ikenibornbudget 'sudo -n bash -s' <<'SH'
set -eu
cd /var/tmp/familybudget-transfer/recovery
docker compose pull
docker update --restart=no familybudget-postgres familybudget-redis
docker stop --timeout 90 familybudget-redis familybudget-postgres
docker compose up -d --no-build --pull never --wait postgres redis
SH
ssh ikenibornbudget "sudo -n python3 -B /var/tmp/familybudget-transfer/bin/backup.py --root /var/tmp/familybudget-transfer restore '$LATEST' familybudget-cloud-recovery-postgres-1"
```

3. Verify that the recorded application and schema are compatible. Compare the restored set with the frozen source. Require Framework writers and the tunnel to remain stopped. Use the fresh cloud project and attach the existing cloud ingress to its isolated application network. Check only one backend alias and one bot are active.

```bash
ssh ikenibornbudget 'sudo -n bash -s' <<'SH'
set -eu
cd /var/tmp/familybudget-transfer/recovery
docker compose up -d --no-deps --no-build --pull never --wait backend
curl -fsS http://127.0.0.1:8000/ready | jq -e '.ready and .checks.database and .checks.redis'
docker start familybudget-traefik
docker network connect familybudget-cloud-recovery_default familybudget-traefik
docker compose up -d --no-deps --no-build --pull never --wait bot
SH
```

4. Verify the cloud origin with its trusted certificate and the latest accepted records before routing users back. Restore the approved A record and withdraw only fb-prod.yml. Recheck both authorities, HTTPS, WebSocket delivery and polling. Point backup operations at the fresh recovery project. Keep the old scheduled job disabled until its target matches the active generation. Preserve the recovery sets and original volumes for the owner. Never retire the cloud automatically.
