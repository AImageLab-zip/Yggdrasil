#!/usr/bin/env bash
# Creates deploy/.env from .env.example, and deploy/secrets/ with fresh random secrets: the
# database password, the OTP pepper, the API's S3 secret key (the bundled RustFS's root key; the
# S3 access key ID, which every presigned URL shows, goes in .env), Garage's RPC secret and admin
# token (used with deploy/compose.garage.yml only) and the token of the hosting server's export
# worker (which runs by default; YGG_EXPORT_WORKER_REPLICAS=0 in .env
# turns it off). Empty smtp_password, metrics_token and llm_api_key files are created for the
# operator to fill in when needed. Refuses to overwrite an existing file, since the secrets of a running
# instance must not change (a new S3 key or database password would lock the API out of its own
# data).
#
# The secrets directory is mode 700 and its files mode 640, in a group the containers that read
# them join (`group_add`, YGG_SECRETS_GID in .env): the containers read the files (as Compose
# secrets) under their own users, and no other user of the host can. The group is the one the
# files have as the containers see them: the operator's own group (id -g); with rootless Docker,
# 0, as which it maps that group; run as root, 10000. YGG_SECRETS_GID in the environment chooses
# another (Docker as root only: the files are given that group).
#
#   deploy/init-env.sh [env-path] [secrets-dir]     # default deploy/.env and deploy/secrets
#   deploy/init-env.sh --missing [secrets-dir] [env-path]
#                                                   # after an upgrade (deploy/upgrade.sh runs it):
#                                                   # add the secrets a newer release needs, leave
#                                                   # the others as they are; secrets of a release
#                                                   # before the shared group (mode 644) get it
set -euo pipefail

deploy_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hex() { openssl rand -hex "$1"; }
write_secret() {
  printf '%s' "$2" > "$secrets/$1"
  chgrp "$host_gid" "$secrets/$1"
  chmod 640 "$secrets/$1"
}
# The containers' group for the secrets (YGG_SECRETS_GID), and the group the files get on the
# host: the same, but with rootless Docker, whose containers see the operator's group as 0.
rootless() { docker info --format '{{.SecurityOptions}}' 2>/dev/null | grep -q 'name=rootless'; }
choose_gid() { # [the value in .env]
  if [[ -n "${1:-}" ]]; then
    container_gid=$1
  elif [[ -n "${YGG_SECRETS_GID:-}" ]]; then
    container_gid=$YGG_SECRETS_GID
  elif rootless; then
    container_gid=0
  elif [[ "$(id -u)" == 0 ]]; then
    container_gid=10000
  else
    container_gid=$(id -g)
  fi
  if rootless; then host_gid=$(id -g); else host_gid=$container_gid; fi
  if [[ ! "$container_gid" =~ ^[0-9]+$ ]]; then
    echo "init-env: YGG_SECRETS_GID must be a number, not $container_gid" >&2
    exit 1
  fi
}
# Secrets added after the first release: written by --missing when absent.
added_secrets() {
  [[ -e "$secrets/export_worker_token" ]] || write_secret export_worker_token "$(hex 32)"
  # The API's and the worker's escrow key for open (not end-to-end encrypted) projects; empty: none.
  [[ -e "$secrets/open_projects_key" ]] || write_secret open_projects_key "$(hex 32)"
  # The LLM assistant's provider key, for the operator to fill in; empty: none.
  [[ -e "$secrets/llm_api_key" ]] || write_secret llm_api_key ""
}

if [[ "${1:-}" == "--missing" ]]; then
  secrets="${2:-$deploy_dir/secrets}"
  target="${3:-$deploy_dir/.env}"
  if [[ ! -d "$secrets" ]]; then
    echo "init-env: $secrets is not a directory; run init-env.sh without --missing first" >&2
    exit 1
  fi
  if [[ ! -f "$target" ]]; then
    echo "init-env: $target is not a file; run init-env.sh without --missing first" >&2
    exit 1
  fi
  umask 077
  recorded=$(sed -n 's/^YGG_SECRETS_GID=//p' "$target" | tail -n 1)
  # Without a recorded group, the one the secrets already share (unless root's), so that a
  # later `chmod 640` by their owner is all a manual fix needs.
  if [[ -z "$recorded" && -z "${YGG_SECRETS_GID:-}" ]] && ! rootless; then
    shared=$(find "$secrets" -maxdepth 1 -type f -printf '%G\n' | sort -u)
    [[ "$shared" =~ ^[1-9][0-9]*$ ]] && recorded=$shared
  fi
  choose_gid "$recorded"
  added_secrets
  # Secrets written before the shared group (mode 644, readable by every user of the host), or
  # copied from another host: the group and mode the containers expect. A file this user does
  # not own (or cannot change) stays as it is: at 644 the containers still read it, whatever
  # the group, and the operator who owns it converts it once by hand.
  left=0
  for file in "$secrets"/*; do
    [[ -f "$file" ]] || continue
    [[ "$(stat -c '%g %a' "$file")" == "$host_gid 640" ]] && continue
    if [[ "$(id -u)" != 0 && ! -O "$file" ]] ||
      ! { chgrp "$host_gid" "$file" && chmod 640 "$file"; } 2>/dev/null; then
      left=$((left + 1))
    fi
  done
  if ! grep -q '^YGG_SECRETS_GID=' "$target"; then
    printf 'YGG_SECRETS_GID=%s\n' "$container_gid" >> "$target"
    echo "init-env: YGG_SECRETS_GID=$container_gid in $target"
  fi
  if (( left > 0 )); then
    dir=$(cd "$secrets" && pwd)
    echo "init-env: warning: $left secret file(s) left as they were (not this user's to change);" \
      "their owner runs once: chgrp $host_gid $dir/* && chmod 640 $dir/*"
  fi
  echo "init-env: $secrets/ holds every secret this release needs"
  # The owner's decision of 22 Oct 2026: RustFS replaced Garage as the bundled store.
  if [[ -e "$secrets/garage_rpc_secret" ]]; then
    echo "init-env: RustFS is now the bundled object store. An instance that ran on Garage keeps" \
      "it: add -f deploy/compose.garage.yml to every docker compose command (install guide," \
      "Upgrades); without it, migrate refuses to start on an empty RustFS"
  fi
  # Since an owner decision, the export worker is no longer behind a profile.
  echo "init-env: the hosting server's export worker runs by default; to keep it off, set" \
    "YGG_EXPORT_WORKER_REPLICAS=0 in deploy/.env (COMPOSE_PROFILES=export-worker is no longer needed)"
  exit 0
fi

target="${1:-$deploy_dir/.env}"
secrets="${2:-$deploy_dir/secrets}"

for path in "$target" "$secrets"; do
  if [[ -e "$path" ]]; then
    echo "init-env: $path exists; not overwriting it" >&2
    exit 1
  fi
done

umask 077
choose_gid
# Whether the bundled privacy notice, a template under the GDPR, fits this operator. Asked at a
# terminal only; YGG_PRIVACY_EU in the environment answers it, and left empty it is still to do.
eu=${YGG_PRIVACY_EU:-}
if [[ -z "$eu" && -t 0 && -t 2 ]]; then
  read -r -p "Is the institution that runs this installation in the European Union? [yes/no, Enter: later] " eu
fi
case "${eu,,}" in
  y | yes | true) eu=yes ;;
  n | no | false) eu=no ;;
  "") ;;
  *) echo "init-env: answer yes or no, not $eu" >&2 && exit 1 ;;
esac
# Garage's key format (GK and 24 hex digits), which RustFS and other stores accept as well, so
# compose.garage.yml works with it too.
sed -e "s|^YGG_S3_ACCESS_KEY_ID=.*|YGG_S3_ACCESS_KEY_ID=GK$(hex 12)|" \
  -e "s|^YGG_PRIVACY_EU=.*|YGG_PRIVACY_EU=$eu|" "$deploy_dir/.env.example" > "$target"

mkdir -m 700 "$secrets"
write_secret postgres_password "$(hex 24)"
write_secret auth_pepper "$(hex 32)"
write_secret garage_rpc_secret "$(hex 32)"
write_secret garage_admin_token "$(hex 32)"
write_secret s3_secret_access_key "$(hex 32)"
write_secret smtp_password ""
write_secret metrics_token ""
added_secrets
if [[ "$secrets" != "$deploy_dir/secrets" ]]; then
  printf 'YGG_SECRETS_DIR=%s\n' "$(cd "$secrets" && pwd)" >> "$target"
fi
printf 'YGG_SECRETS_GID=%s\n' "$container_gid" >> "$target"
echo "init-env: wrote $target and $secrets/; now set the URLs, SMTP and images in $target"
if [[ "$eu" == no ]]; then
  echo "init-env: the bundled privacy notice is for operators in the European Union: publish your own" \
    "and set YGG_PRIVACY_URL in $target"
else
  echo "init-env: fill in the privacy notice's details (YGG_OPERATOR…, YGG_PRIVACY_…) in $target, or" \
    "set YGG_PRIVACY_URL to your own; it is not published before that"
fi
