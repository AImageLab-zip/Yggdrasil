#!/usr/bin/env bash
# Restore drill: proves that a backup taken as the install guide says ("Backups") brings
# an instance back that members can read, and that it holds no export archive.
#
#  1. Starts the production stack (deploy/compose.yml with the smoke overlay: Mailpit, self-signed
#     TLS on *.ygg.localhost and ygg-data.localhost), seeds the demo project and exports a patient
#     with the bundled export worker, so the bucket holds an archive under exports/.
#  2. A member's project with a photo and an annotation (apps/web/e2e-prod/restore.spec.ts, phase
#     `before`): the member signs in, unlocks and sees both.
#  3. Backs up as the guide does: `ygg-admin backup` into a directory (twice, the second copying
#     nothing), which must hold no exports/.
#  4. Destroys the stack, volumes included, and starts a fresh one with the same deploy/.env and
#     secrets; stops the API, the worker and the export worker, runs `ygg-admin restore` (which
#     also runs the export sweep), and starts everything again.
#  5. Checks: no object under exports/; the export made in step 1 is expired and purged, and its
#     link answers 410 instead of redirecting to a missing archive; the member signs in on the
#     restored instance with a browser that holds their device key and opens the photo (pixels
#     checked) and the annotation (phase `after`).
#
#   deploy/restore-drill.sh                  # needs Docker, pnpm install and Playwright's Chromium
#   YGG_SMOKE_BUILD=0 deploy/restore-drill.sh   # use the yggdrasil-*:local images as they are
#   YGG_SMOKE_KEEP=1 deploy/restore-drill.sh    # leave the restored stack running
#
# Same names and ports as deploy/smoke.sh (YGG_SMOKE_* overrides them), so run one at a time.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
https_port="${YGG_SMOKE_HTTPS_PORT:-8443}"
http_port="${YGG_SMOKE_HTTP_PORT:-8080}"
mailpit_port="${YGG_SMOKE_MAILPIT_PORT:-18025}"
work="$(mktemp -d)"
env_file="$work/drill.env"
secrets_dir="$work/secrets"
backup="$work/backup"
mkdir -p "$backup" "$work/seed"

"$root/deploy/init-env.sh" "$env_file" "$secrets_dir" >/dev/null </dev/null
app_url="https://app.ygg.localhost:$https_port"
s3_url="https://ygg-data.localhost:$https_port"
set_env() {
  sed -i "/^$1=/d" "$env_file"
  printf '%s=%s\n' "$1" "$2" >> "$env_file"
}
set_env YGG_APP_URL "$app_url"
set_env YGG_S3_URL "$s3_url"
set_env YGG_SITE_URL "https://www.ygg.localhost:$https_port"
set_env YGG_SMTP_HOST mailpit
set_env YGG_SMTP_PORT 1025
set_env YGG_SMTP_SECURITY none
set_env YGG_SMTP_FROM '"Yggdrasil restore drill <no-reply@ygg.localhost>"'
set_env YGG_HTTP_PORT "$http_port"
set_env YGG_HTTPS_PORT "$https_port"
set_env YGG_BIND_ADDRESS 127.0.0.1
set_env YGG_PROXY_SUBNET "${YGG_SMOKE_SUBNET:-172.30.37.0/24}"
set_env YGG_SMOKE_MAILPIT_PORT "$mailpit_port"
set_env YGG_VERSION 0.0.0-drill
set_env YGG_COMMIT "$(git -C "$root" rev-parse HEAD)"
set_env SOURCE_DATE_EPOCH "$(git -C "$root" log -1 --format=%ct)"
bucket="$(sed -n 's/^YGG_S3_BUCKET=//p' "$env_file" | tail -n 1)"
bucket="${bucket:-ygg}"
key_id="$(sed -n 's/^YGG_S3_ACCESS_KEY_ID=//p' "$env_file" | tail -n 1)"

project=ygg-drill
compose=(docker compose -p "$project" --env-file "$env_file" -f "$root/deploy/compose.yml"
  -f "$root/deploy/compose.smoke.yml")

cleanup() {
  status=$?
  if [[ $status -ne 0 ]]; then "${compose[@]}" logs --no-color --tail 80 >&2 || true; fi
  if [[ "${YGG_SMOKE_KEEP:-0}" == "1" ]]; then
    echo "drill: stack left running: ${compose[*]}"
  else
    "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
    rm -rf "$work" || true
  fi
  exit "$status"
}
trap cleanup EXIT

# rclone with the API's key, over the proxy network (RustFS's S3 port): an independent look at
# the bucket's exports/ prefix.
rclone() {
  docker run --rm --user "$(id -u):$(id -g)" --network "${project}_proxy" -e HOME=/tmp \
    -e RCLONE_CONFIG_YGG_TYPE=s3 -e RCLONE_CONFIG_YGG_PROVIDER=Other \
    -e RCLONE_CONFIG_YGG_ENDPOINT=http://rustfs:9000 -e RCLONE_CONFIG_YGG_REGION=us-east-1 \
    -e RCLONE_CONFIG_YGG_ACCESS_KEY_ID="$key_id" \
    -e RCLONE_CONFIG_YGG_SECRET_ACCESS_KEY="$(<"$secrets_dir/s3_secret_access_key")" \
    rclone/rclone:1.75.1@sha256:45401ad7410db1d67ffdb58e19059ad20b0d8e0285a60e38bbec55cc1019c7a5 \
    "$@"
}

ca() {
  "${compose[@]}" cp caddy:/data/caddy/pki/authorities/local/root.crt "$work/root.crt"
  chmod 644 "$work/root.crt"
}

admin_json="$(node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- \
  "${compose[@]}" exec -T api ygg-admin)"
seed_env=(
  NODE_EXTRA_CA_CERTS="$work/root.crt"
  YGG_SEED_API_URL="$app_url"
  YGG_SEED_WEB_ORIGIN="$app_url"
  YGG_SEED_DIR="$work/seed"
  YGG_MAILPIT_API="http://127.0.0.1:$mailpit_port/api/v1"
  YGG_SEED_ADMIN="$admin_json"
)

browser_phase() {
  (cd "$root/apps/web" && env NODE_EXTRA_CA_CERTS="$work/root.crt" \
    YGG_E2E_WEB_URL="$app_url" \
    YGG_E2E_API_URL="$app_url" \
    YGG_SMOKE_S3_URL="$s3_url" \
    YGG_SMOKE_SITE_URL="https://www.ygg.localhost:$https_port" \
    YGG_SMOKE_HTTP_URL="http://app.ygg.localhost:$http_port" \
    YGG_SMOKE_VERSION=0.0.0-drill \
    YGG_MAILPIT_API="http://127.0.0.1:$mailpit_port/api/v1" \
    YGG_E2E_ADMIN="$admin_json" \
    YGG_DRILL_PHASE="$1" \
    YGG_DRILL_STATE="$work/drill.json" \
    pnpm exec playwright test -c playwright.prod.config.ts restore.spec.ts)
}

# --- 1. The instance, with data and an export ------------------------------------------------
if [[ "${YGG_SMOKE_BUILD:-1}" == "1" ]]; then
  "${compose[@]}" build
fi
"${compose[@]}" up -d --wait --wait-timeout 300
ca
env "${seed_env[@]}" node "$root/scripts/seed.ts" | tail -n 1
worker="$(env "${seed_env[@]}" node "$root/scripts/export.ts" register --bundled \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).worker))')"
export_id="$(env "${seed_env[@]}" node "$root/scripts/export.ts" start --worker "$worker" \
  --skip 1 --patients 1 --link-out "$work/link" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).export))')"
link="$(<"$work/link")"
curl_tls=(curl -sS --cacert "$work/root.crt")
for _ in $(seq 1 120); do
  status="$("${curl_tls[@]}" -o /dev/null -w '%{http_code}' "$link?format=json")"
  [[ "$status" == 200 ]] && break
  sleep 1
done
[[ "$status" == 200 ]] || { echo "drill: the export is not ready: $status" >&2; exit 1; }
[[ -n "$(rclone lsf -R ygg:"$bucket"/exports/)" ]] \
  || { echo "drill: no archive under exports/ before the backup" >&2; exit 1; }
echo "drill: seeded, and export $export_id is ready with its archive under exports/"

# --- 2. A member's image and annotation ------------------------------------------------------
browser_phase before
echo "drill: a member's photo and annotation open before the backup"

# --- 3. The backup, as the install guide takes it ---------------------------------------------
# The guide's command, with this user's IDs so the directory stays readable by the drill.
admin_run=("${compose[@]}" run --rm --no-deps --user "$(id -u):$(id -g)" -v "$backup:/backup" api
  ygg-admin)
"${admin_run[@]}" backup /backup
again="$("${admin_run[@]}" backup /backup 2>/dev/null)"
grep -q ' 0 copied' <<<"$again" \
  || { echo "drill: the second backup copied objects again: $again" >&2; exit 1; }
objects="$(find "$backup/objects" -type f | wc -l)"
[[ ! -e "$backup/objects/exports" ]] || { echo "drill: the backup holds exports/" >&2; exit 1; }
(( objects > 0 )) || { echo "drill: the bucket backup is empty" >&2; exit 1; }
echo "drill: backed up the database ($(wc -c < "$backup/database.dump") bytes) and $objects objects"

# --- 4. A fresh instance, restored ------------------------------------------------------------
"${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1
"${compose[@]}" up -d --wait --wait-timeout 300
"${compose[@]}" stop api worker export-worker >/dev/null 2>&1
if "${admin_run[@]}" restore /backup 2>/dev/null; then
  echo "drill: restore ran without --yes" >&2
  exit 1
fi
"${admin_run[@]}" restore /backup --yes | tail -n 3
"${compose[@]}" up -d --wait --wait-timeout 300
ca
echo "drill: restored into a fresh stack"

# --- 5. What the restored instance holds -------------------------------------------------------
if [[ -n "$(rclone lsf -R ygg:"$bucket"/exports/)" ]]; then
  echo "drill: the restored bucket holds export archives" >&2
  exit 1
fi
restored="$(env "${seed_env[@]}" node "$root/scripts/export.ts" status --export "$export_id")"
node -e 'const r = JSON.parse(process.argv[1]);
  if (r.status !== "expired" || !r.purged) {
    console.error(`drill: the export is ${r.status}, purged ${r.purged}`); process.exit(1);
  }' "$restored"
status="$("${curl_tls[@]}" -o /dev/null -w '%{http_code}' "$link")"
[[ "$status" == 410 ]] || { echo "drill: the restored export's link answered $status" >&2; exit 1; }
echo "drill: no archive restored; the export shows as expired and purged, its link answers 410"
browser_phase after
echo "drill: a member opened the restored photo and annotation"
