#!/usr/bin/env bash
# Smoke test of the production stack: builds the images, starts deploy/compose.yml with
# fresh secrets, Mailpit for email, the bundled export worker (on by default) and
# self-signed TLS on *.ygg.localhost and ygg-data.localhost (storage), seeds the demo project
# through the stack and exports part of it with the bundled worker (scripts/export.ts; the
# downloads with curl, one link protected with a code), then runs the Playwright suite in apps/web/e2e-prod (security headers,
# SRI, inert storage downloads, and a member who signs in, uploads files and views them under the
# production CSP). Tears everything down at the end.
#
#   deploy/smoke.sh                 # needs Docker, pnpm install and Playwright's Chromium
#   YGG_SMOKE_KEEP=1 deploy/smoke.sh   # leave the stack running afterwards
#   YGG_SMOKE_BUILD=0 deploy/smoke.sh  # use the yggdrasil-{api,web}:local images as they are
#   YGG_SMOKE_IPV6=1 deploy/smoke.sh   # with deploy/compose.ipv6.yml (IPv6 on the proxy network)
#   YGG_SMOKE_S3=garage deploy/smoke.sh      # on Garage through compose.garage.yml
#   YGG_SMOKE_S3=seaweedfs deploy/smoke.sh   # on SeaweedFS through compose.external-s3.yml
#                                            # (default: rustfs, the bundled store)
#   YGG_SMOKE_BEHIND_PROXY=1 deploy/smoke.sh # behind a stock Caddy that owns the ports and
#                                            # terminates TLS, through compose.behind-proxy.yml
#
# Ports (127.0.0.1 only): HTTPS 8443, HTTP 8080, Mailpit 18025; override with YGG_SMOKE_*.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
https_port="${YGG_SMOKE_HTTPS_PORT:-8443}"
http_port="${YGG_SMOKE_HTTP_PORT:-8080}"
mailpit_port="${YGG_SMOKE_MAILPIT_PORT:-18025}"
work="$(mktemp -d)"
behind_proxy="${YGG_SMOKE_BEHIND_PROXY:-0}"
# Behind a proxy: the outer Caddy (a container of its own, as on a host where another project
# runs it) and its network, which the stack joins as an external network.
edge_network=ygg-smoke-edge
edge_proxy=ygg-smoke-edge-proxy
edge_proxy_ip="${YGG_SMOKE_EDGE_PROXY_IP:-172.30.39.10}"
# Where the client probe reaches the outer proxy, on the smoke network `client`.
edge_proxy_client_ip="${YGG_SMOKE_EDGE_PROXY_CLIENT_IP:-172.30.38.20}"
# The stock image, the same Caddy release as the web image's (deploy/docker/web.Dockerfile).
edge_image="caddy:2.11-alpine@sha256:1a81ac3d1a49b2b385a5bfafb8bd39fb40fa1d717461d825ee0d65df91a6e97b"
env_file="$work/smoke.env"
secrets_dir="$work/secrets"

"$root/deploy/init-env.sh" "$env_file" "$secrets_dir" >/dev/null
app_url="https://app.ygg.localhost:$https_port"
# Storage on a domain of its own, as the install guide asks: not under the RP ID.
s3_url="https://ygg-data.localhost:$https_port"
site_url="https://www.ygg.localhost:$https_port"
# Replaces the example's values (the last definition would win anyway; this keeps one).
set_env() {
  sed -i "/^$1=/d" "$env_file"
  printf '%s=%s\n' "$1" "$2" >> "$env_file"
}
set_env YGG_APP_URL "$app_url"
set_env YGG_S3_URL "$s3_url"
set_env YGG_SITE_URL "$site_url"
set_env YGG_WEBAUTHN_RP_ID app.ygg.localhost
set_env YGG_SMTP_HOST mailpit
set_env YGG_SMTP_PORT 1025
set_env YGG_SMTP_SECURITY none
set_env YGG_SMTP_FROM '"Yggdrasil smoke test <no-reply@ygg.localhost>"'
if [[ "$behind_proxy" == "1" ]]; then
  # The outer proxy publishes the ports; Yggdrasil's Caddy listens on port 80 of the edge network
  # only, and takes X-Forwarded-For from the outer proxy's address alone.
  set_env YGG_EDGE_NETWORK "$edge_network"
  set_env YGG_TRUSTED_PROXIES "$edge_proxy_ip"
  set_env YGG_SMOKE_PROBE_TARGET_IP "$edge_proxy_client_ip"
else
  set_env YGG_HTTP_PORT "$http_port"
  set_env YGG_HTTPS_PORT "$https_port"
  set_env YGG_BIND_ADDRESS 127.0.0.1
fi
set_env YGG_PROXY_SUBNET "${YGG_SMOKE_SUBNET:-172.30.37.0/24}"
set_env YGG_SMOKE_MAILPIT_PORT "$mailpit_port"
set_env YGG_VERSION 0.0.0-smoke
set_env YGG_COMMIT "$(git -C "$root" rev-parse HEAD)"
set_env SOURCE_DATE_EPOCH "$(git -C "$root" log -1 --format=%ct)"
# The hosting server's export worker runs by default (an owner decision): nothing to set.
# Small archive parts, so that the demo patient's export comes in several (each a complete zip).
set_env YGG_EXPORT_PART_MAX_ENTRIES 16

compose=(docker compose -p ygg-smoke --env-file "$env_file" -f "$root/deploy/compose.yml")
if [[ "${YGG_SMOKE_IPV6:-0}" == "1" ]]; then
  set_env YGG_PROXY_SUBNET6 "${YGG_SMOKE_SUBNET6:-fd59:6767:3037::/64}"
  compose+=(-f "$root/deploy/compose.ipv6.yml")
fi
if [[ "$behind_proxy" == "1" ]]; then
  compose+=(-f "$root/deploy/compose.behind-proxy.yml")
fi
compose+=(-f "$root/deploy/compose.smoke.yml")
# The bundled RustFS; Garage through compose.garage.yml; or an external S3 service
# (SeaweedFS) through compose.external-s3.yml. `store` is the bundled service checked below, with
# its S3 port and the ports that must stay unreachable (RustFS's console; Garage's RPC and admin).
storage="${YGG_SMOKE_S3:-rustfs}"
external_s3=0
store=rustfs store_port=9000 closed_ports=(9001)
if [[ "$storage" == garage ]]; then
  store=garage store_port=3900 closed_ports=(3901 3903)
  set_env YGG_S3_REGION garage
  compose+=(-f "$root/deploy/compose.garage.yml")
elif [[ "$storage" == seaweedfs ]]; then
  external_s3=1
  set_env YGG_S3_ENDPOINT http://seaweedfs:8333
  set_env YGG_S3_UPSTREAM seaweedfs:8333
  set_env YGG_S3_REGION us-east-1
  key_id="$(sed -n 's/^YGG_S3_ACCESS_KEY_ID=//p' "$env_file" | tail -n 1)"
  node -e 'const [id, secret] = process.argv.slice(1); console.log(JSON.stringify({identities:
    [{name: "ygg", credentials: [{accessKey: id, secretKey: secret}],
      actions: ["Admin", "Read", "Write", "List", "Tagging"]}]}))' -- \
    "$key_id" "$(<"$secrets_dir/s3_secret_access_key")" > "$work/seaweedfs-s3.json"
  chmod 644 "$work/seaweedfs-s3.json"
  set_env YGG_SMOKE_SEAWEEDFS_CONFIG "$work/seaweedfs-s3.json"
  compose+=(-f "$root/deploy/compose.external-s3.yml" -f "$root/deploy/compose.smoke-seaweedfs.yml")
elif [[ "$storage" != rustfs ]]; then
  echo "smoke: YGG_SMOKE_S3 is rustfs, garage or seaweedfs" >&2
  exit 2
fi

cleanup() {
  status=$?
  if [[ $status -ne 0 ]]; then
    "${compose[@]}" logs --no-color --tail 80 >&2 || true
    if [[ "$behind_proxy" == "1" ]]; then docker logs --tail 40 "$edge_proxy" >&2 || true; fi
  fi
  if [[ "${YGG_SMOKE_KEEP:-0}" == "1" ]]; then
    echo "smoke: stack left running: ${compose[*]}"
  else
    # The outer proxy first: while it is attached to the stack's `client` network, `down`
    # cannot remove that network.
    if [[ "$behind_proxy" == "1" ]]; then docker rm -f "$edge_proxy" >/dev/null 2>&1 || true; fi
    "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
    if [[ "$behind_proxy" == "1" ]]; then
      docker network rm "$edge_network" >/dev/null 2>&1 || true
    fi
    rm -rf "$work"
  fi
  exit $status
}
trap cleanup EXIT

# The outer proxy: a stock Caddy with the install guide's site blocks ("Behind an existing reverse
# proxy"), on a network the stack does not create, publishing the ports and terminating TLS
# (certificates from its own local CA for the .localhost names). Its Caddyfile is one
# bind-mounted file, as the guide describes.
start_edge_proxy() {
  docker rm -f "$edge_proxy" >/dev/null 2>&1 || true
  docker network rm "$edge_network" >/dev/null 2>&1 || true
  docker network create --subnet "${YGG_SMOKE_EDGE_SUBNET:-172.30.39.0/24}" "$edge_network" >/dev/null
  mkdir -p "$work/edge"
  cat > "$work/edge/Caddyfile" <<CADDY
{
	http_port $http_port
	https_port $https_port
}

(yggdrasil) {
	header {
		-Server
		-Via
	}
	reverse_proxy yggdrasil:80
}

app.ygg.localhost {
	import yggdrasil
}

ygg-data.localhost {
	import yggdrasil
}

www.ygg.localhost {
	import yggdrasil
}
CADDY
  chmod 644 "$work/edge/Caddyfile"
  docker run -d --name "$edge_proxy" --network "$edge_network" --ip "$edge_proxy_ip" \
    -p "127.0.0.1:$http_port:$http_port" -p "127.0.0.1:$https_port:$https_port" \
    -v "$work/edge/Caddyfile:/etc/caddy/Caddyfile:ro" "$edge_image" >/dev/null
}
if [[ "$behind_proxy" == "1" ]]; then start_edge_proxy; fi

if [[ "${YGG_SMOKE_BUILD:-1}" == "1" ]]; then
  "${compose[@]}" build
fi
"${compose[@]}" up -d --wait --wait-timeout 300

# Behind the outer proxy: Yggdrasil's Caddy publishes nothing, the outer proxy reloads its
# configuration in place (as the guide tells operators to), and it joins the client network,
# where the client probe below reaches it.
if [[ "$behind_proxy" == "1" ]]; then
  if [[ -n "$(docker port "$("${compose[@]}" ps --quiet caddy)")" ]]; then
    echo "smoke: behind a proxy, Caddy publishes ports: $(docker port "$("${compose[@]}" ps --quiet caddy)")" >&2
    exit 1
  fi
  docker exec "$edge_proxy" caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 \
    || { echo "smoke: the outer proxy did not reload its Caddyfile" >&2; exit 1; }
  docker network connect --ip "$edge_proxy_client_ip" ygg-smoke_client "$edge_proxy"
  echo "smoke: behind a stock Caddy on $edge_network: no published port, the outer proxy reloaded"
fi

# Review finding L17, unconfirmed item 11: every service runs with the least it needs.
# No secret in what `docker inspect` shows (environment, command), read-only root filesystems,
# no capabilities, no privilege gain, Caddy not root and without its admin API, and nothing of
# the bundled store but its S3 port reachable from the proxy network (Caddy's).
check_hardening() {
  local failed=0 service id shown value uid port
  local -a secrets=()
  fail() { echo "smoke: hardening: $*" >&2; failed=1; }
  if [[ -d "$secrets_dir" ]]; then
    for value in "$secrets_dir"/*; do
      [[ -s "$value" ]] && secrets+=("$(<"$value")")
    done
  fi
  # The variables that held them before secrets moved to files.
  for value in POSTGRES_PASSWORD YGG_AUTH_PEPPER GARAGE_RPC_SECRET GARAGE_ADMIN_TOKEN \
    YGG_S3_SECRET_ACCESS_KEY; do
    value="$(sed -n "s/^$value=//p" "$env_file" | tail -n 1)"
    [[ -n "$value" ]] && secrets+=("$value")
  done
  (( ${#secrets[@]} >= 5 )) || fail "found ${#secrets[@]} secrets to look for, expected 5 or more"
  local -a services=(caddy api worker migrate postgres export-worker)
  (( external_s3 )) || services+=("$store")
  for service in "${services[@]}"; do
    id="$("${compose[@]}" ps --all --quiet "$service")"
    if [[ -z "$id" ]]; then fail "$service has no container"; continue; fi
    shown="$(docker inspect --format \
      '{{json .Config.Env}} {{json .Config.Cmd}} {{json .Config.Entrypoint}} {{json .Args}}' "$id")"
    for value in "${secrets[@]}"; do
      if [[ "$shown" == *"$value"* ]]; then
        fail "$service: docker inspect shows a secret (${value:0:4}…) in its environment or command"
      fi
    done
    [[ "$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$id")" == true ]] \
      || fail "$service: the root filesystem is writable"
    [[ "$(docker inspect --format '{{json .HostConfig.CapDrop}}' "$id")" == '["ALL"]' ]] \
      || fail "$service: capabilities are not all dropped"
    [[ "$(docker inspect --format '{{json .HostConfig.CapAdd}}' "$id")" == null ]] \
      || fail "$service: adds capabilities $(docker inspect --format '{{json .HostConfig.CapAdd}}' "$id")"
    [[ "$(docker inspect --format '{{json .HostConfig.SecurityOpt}}' "$id")" == *no-new-privileges:true* ]] \
      || fail "$service: may gain privileges (no no-new-privileges)"
  done
  uid="$("${compose[@]}" exec -T caddy awk '/^Uid:/ { print $2 }' /proc/1/status)"
  [[ -n "$uid" && "$uid" != 0 ]] || fail "caddy: runs as root (uid '$uid')"
  if [[ "$store" == rustfs ]] && (( ! external_s3 )); then
    uid="$("${compose[@]}" exec -T rustfs awk '/^Uid:/ { print $2 }' /proc/1/status)"
    [[ -n "$uid" && "$uid" != 0 ]] || fail "rustfs: runs as root (uid '$uid')"
  fi
  # Reachability from Caddy's container, on the proxy network; S3 is the control.
  if (( external_s3 )); then
    "${compose[@]}" exec -T caddy nc -z -w 3 seaweedfs 8333 \
      || fail "caddy: cannot reach the external S3 service"
  else
    if ! "${compose[@]}" exec -T caddy nc -z -w 3 "$store" "$store_port"; then
      fail "caddy: cannot reach $store's S3 port, so the checks below prove nothing"
    fi
    for port in "${closed_ports[@]}"; do
      if "${compose[@]}" exec -T caddy nc -z -w 3 "$store" "$port"; then
        fail "caddy: $store's port $port is reachable from the proxy network"
      fi
    done
  fi
  if "${compose[@]}" exec -T caddy nc -z -w 3 127.0.0.1 2019; then
    fail "caddy: its admin API listens on 127.0.0.1:2019"
  fi
  # The bundled export worker sees plaintext: it reaches the API and storage's S3 port only.
  uid="$("${compose[@]}" exec -T export-worker awk '/^Uid:/ { print $2 }' /proc/1/status 2>/dev/null \
    || "${compose[@]}" exec -T export-worker python -c \
      'print(open("/proc/1/status").read().split("Uid:")[1].split()[0])')"
  [[ -n "$uid" && "$uid" != 0 ]] || fail "export-worker: runs as root (uid '$uid')"
  reach() {
    "${compose[@]}" exec -T export-worker python -c "import socket, sys
try:
    socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=3).close()
except OSError:
    sys.exit(1)" "$1" "$2"
  }
  reach api 8000 || fail "export-worker: cannot reach the API, so the checks below prove nothing"
  local -a unreachable=(postgres:5432 caddy:443)
  if (( external_s3 )); then
    # With an external S3 service it joins `egress` (compose.external-s3.yml).
    reach seaweedfs 8333 || fail "export-worker: cannot reach the external S3 service"
  else
    reach "$store" "$store_port" || fail "export-worker: cannot reach $store's S3 port"
    for port in "${closed_ports[@]}"; do unreachable+=("$store:$port"); done
    unreachable+=(1.1.1.1:443)
  fi
  for target in "${unreachable[@]}"; do
    if reach "${target%:*}" "${target#*:}"; then fail "export-worker: reaches $target"; fi
  done
  if (( failed )); then return 1; fi
  if (( external_s3 )); then
    echo "smoke: hardening: no secrets in docker inspect, read-only roots, no capabilities," \
      "Caddy not root and without its admin API, the export worker not root and reaching the" \
      "API and the external S3 service, not the database"
    return 0
  fi
  echo "smoke: hardening: no secrets in docker inspect, read-only roots, no capabilities, Caddy" \
    "not root and without its admin API, $store's other ports (${closed_ports[*]}) unreachable" \
    "from Caddy, the export worker not root and reaching the API and $store's S3 port only"
}
check_hardening
# The API and the job worker hold the same key of open projects: without it the worker starts no
# automatic processor.
held() {
  "${compose[@]}" exec -T "$1" python -c 'from ygg_api.projects.escrow import public_key
from ygg_api.settings import get_settings
print((public_key(get_settings()) or b"").hex())'
}
api_key="$(held api)" worker_key="$(held worker)"
if [[ -z "$api_key" || "$api_key" != "$worker_key" ]]; then
  echo "smoke: the API and the job worker do not hold the same open_projects_key" >&2
  exit 1
fi
echo "smoke: the API and the job worker hold the same open_projects_key"
# Both can measure the disk the database is on (its volume, mounted read-only), and read nothing there.
for service in api worker; do
  "${compose[@]}" exec -T "$service" python -c "import os, sys
from ygg_api.instance.disk import measure
from ygg_api.settings import get_settings
settings = get_settings()
if measure(settings).status == 'unknown' or os.access(settings.database_disk_path, os.R_OK): sys.exit(1)" ||
    { echo "smoke: $service cannot measure the database's disk, or can read its files" >&2; exit 1; }
done
echo "smoke: the API and the job worker measure the database's disk"
# A second `migrate` (as every `up` runs it) finds the bucket (and on Garage the key) in place.
"${compose[@]}" run --rm --no-deps migrate >/dev/null
echo "smoke: migrate ran again (storage bootstrap is idempotent)"

# Caddy's local CA, so Node's requests verify the stack's certificates (behind a proxy, the
# outer proxy's, which issues them).
if [[ "$behind_proxy" == "1" ]]; then
  for tries in $(seq 1 30); do
    docker cp "$edge_proxy:/data/caddy/pki/authorities/local/root.crt" "$work/root.crt" \
      >/dev/null 2>&1 && break
    sleep 1
  done
  [[ -s "$work/root.crt" ]] || { echo "smoke: the outer proxy has no local CA" >&2; exit 1; }
else
  "${compose[@]}" cp caddy:/data/caddy/pki/authorities/local/root.crt "$work/root.crt"
fi
chmod 644 "$work/root.crt"

# Review finding L14: a client that reaches Caddy with its own address, on the smoke
# network `client`, signs in; the API must record that address's network, not Caddy's (the
# proxy network) nor the X-Forwarded-For the client sent itself. Behind a proxy, the client
# reaches the outer proxy, and the API must not record the outer proxy's network either.
probe_email="client-probe@ygg.localhost"
"${compose[@]}" exec -T api ygg-admin create-user "$probe_email" >/dev/null
seen="$(YGG_SMOKE_PROBE_CA="$work/root.crt" YGG_SMOKE_PROBE_EMAIL="$probe_email" \
  "${compose[@]}" --profile probe run --rm --no-deps client-probe | tail -n 1)"
if [[ "$seen" != "${YGG_SMOKE_CLIENT_SUBNET:-172.30.38.0/24}" ]]; then
  echo "smoke: the API recorded the client network '$seen', not the client's" >&2
  exit 1
fi
echo "smoke: the API sees the client address Caddy received ($seen)"

# The bundled export worker announced itself; an admin registers it, exports part of the
# demo project to the host, and anyone with the link downloads it with curl through /x/<token>
# on the app's host, redirected to the storage host's inert answers. The multi-part export's link
# is protected with a code (an owner decision): every request sends it in a header, and
# without it the link answers 403.
export_check() {
  local seed_env=(
    NODE_EXTRA_CA_CERTS="$work/root.crt"
    YGG_SEED_API_URL="$app_url"
    YGG_SEED_WEB_ORIGIN="$app_url"
    YGG_SEED_DIR="$work/seed"
    YGG_MAILPIT_API="http://127.0.0.1:$mailpit_port/api/v1"
    YGG_SEED_ADMIN="$(node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- \
      "${compose[@]}" exec -T api ygg-admin)"
  )
  local worker export link status tries parts part headers code protect
  mkdir -p "$work/seed" "$work/downloads"
  env "${seed_env[@]}" node "$root/scripts/seed.ts" | tail -n 1
  worker="$(env "${seed_env[@]}" node "$root/scripts/export.ts" register --bundled \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);
      if(r.deployment!=="bundled")process.exit(1);console.log(r.worker)})')"
  curl_tls=(curl -sS --cacert "$work/root.crt")
  # Two exports: the CT/MR patient (many entries: several archive parts) and the photo patient
  # (one part).
  for shape in multi single; do
    code=()
    if [[ "$shape" == multi ]]; then
      export="$(env "${seed_env[@]}" node "$root/scripts/export.ts" start --worker "$worker" \
        --patients 1 --link-out "$work/link-$shape" --protect --code-out "$work/code-$shape")"
      code=(-H "X-Ygg-Link-Code: $(<"$work/code-$shape")")
    else
      export="$(env "${seed_env[@]}" node "$root/scripts/export.ts" start --worker "$worker" \
        --skip 1 --patients 1 --link-out "$work/link-$shape")"
    fi
    grep -q '"operatorVisible": true' <<<"$export" \
      || { echo "smoke: export: not marked operator-visible: $export" >&2; return 1; }
    link="$(<"$work/link-$shape")"
    for tries in $(seq 1 120); do
      status="$("${curl_tls[@]}" "${code[@]}" -o /dev/null -w '%{http_code}' "$link?format=json")"
      [[ "$status" == 200 ]] && break
      sleep 1
    done
    [[ "$status" == 200 ]] || { echo "smoke: export ($shape) not ready: $status" >&2; return 1; }
    parts="$("${curl_tls[@]}" "${code[@]}" "$link?format=json" | node -e 'let s="";process.stdin.on("data",
      d=>s+=d).on("end",()=>console.log(JSON.parse(s).parts.length))')"
    rm -rf "$work/downloads/$shape" && mkdir -p "$work/downloads/$shape"
    if [[ "$shape" == multi ]]; then
      (( parts > 1 )) || { echo "smoke: export: $parts part, expected several" >&2; return 1; }
      # Protected: without the code, the link, the URL list and a part answer 403.
      for protect in "$link" "$link?format=txt" "$link/1"; do
        status="$("${curl_tls[@]}" -o /dev/null -w '%{http_code}' "$protect")"
        [[ "$status" == 403 ]] \
          || { echo "smoke: export: $protect answered $status without its code" >&2; return 1; }
      done
      # Every part under its own name, from the plain-text URL list, the code on every request.
      (cd "$work/downloads/$shape" \
        && "${curl_tls[@]}" "${code[@]}" -f -L --remote-name-all \
          $("${curl_tls[@]}" "${code[@]}" -f "$link?format=txt"))
      [[ "$(find "$work/downloads/$shape" -name 'export-*-part-*.zip' | wc -l)" == "$parts" ]] \
        || { echo "smoke: export: not every part downloaded" >&2; return 1; }
    else
      (( parts == 1 )) || { echo "smoke: export: $parts parts, expected one" >&2; return 1; }
      headers="$("${curl_tls[@]}" -f -L -D - -o "$work/downloads/$shape/export.zip" "$link")"
      # The redirect leaves the app's host for the storage host's inert answer.
      grep -qi '^location: https://ygg-data.localhost' <<<"$headers" \
        || { echo "smoke: export: no redirect to the storage host" >&2; return 1; }
      for header in 'content-type: application/octet-stream' 'content-disposition: attachment' \
        "content-security-policy: default-src 'none'; sandbox"; do
        grep -qi "^$header" <<<"$headers" \
          || { echo "smoke: export: the storage answer lacks '$header'" >&2; return 1; }
      done
    fi
    for part in "$work"/downloads/"$shape"/*.zip; do
      unzip -tq "$part" >/dev/null || { echo "smoke: export: $part is not a valid zip" >&2; return 1; }
    done
    echo "smoke: export ($shape): $parts part(s) downloaded with curl and valid" \
      "$( (( ${#code[@]} )) && echo '(protected link: refused without its code)')"
  done
}
export_check

cd "$root/apps/web"
NODE_EXTRA_CA_CERTS="$work/root.crt" \
  YGG_E2E_WEB_URL="$app_url" \
  YGG_E2E_API_URL="$app_url" \
  YGG_SMOKE_S3_URL="$s3_url" \
  YGG_SMOKE_SITE_URL="$site_url" \
  YGG_SMOKE_HTTP_URL="http://app.ygg.localhost:$http_port" \
  YGG_SMOKE_VERSION=0.0.0-smoke \
  YGG_MAILPIT_API="http://127.0.0.1:$mailpit_port/api/v1" \
  YGG_E2E_ADMIN="$(node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- \
    "${compose[@]}" exec -T api ygg-admin)" \
  pnpm exec playwright test -c playwright.prod.config.ts "$@"
