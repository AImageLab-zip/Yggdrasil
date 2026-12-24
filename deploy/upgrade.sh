#!/usr/bin/env bash
# Upgrade a running production stack to the checked-out commit, with a backup, a rehearsal on a
# copy of its database and automatic recovery. Run from the stack's checkout, whose deploy/.env
# names it; the working tree must be clean.
#
#   deploy/upgrade.sh                    build, back up, rehearse, go live; recovers on failure (a
#                                        stack never started: built and started)
#   deploy/upgrade.sh --window <id>      the same within a maintenance window: marked started
#                                        just before going live, finished (or failed) after
#   deploy/upgrade.sh --rehearse-only    build, back up, rehearse; the stack is not changed
#   deploy/upgrade.sh --rollback         previous images and the database as before the last upgrade
#   deploy/upgrade.sh --drill            an upgrade that then treats the migration as failed: tests
#                                        the recovery for real (brief downtime; ends on the previous
#                                        version)
#   deploy/upgrade.sh --admin <args>     `ygg-admin <args>` in the running API container
#
# Settings, in deploy/.env next to the stack's own:
#   YGG_UPGRADE_COMPOSE_FILES   the compose files under deploy/, in order (default compose.yml)
#   YGG_UPGRADE_REHEARSE        0: no rehearsal (a test stack); default 1
#   YGG_UPGRADE_CANARY_SUBNET   the rehearsal's proxy subnet (default 172.30.37.0/24)
#   YGG_UPGRADE_FREE_GB         free space a build needs, in GB (default 20); three times the
#                               database's size is added for its dump and copies
#   YGG_UPGRADE_BUILD_CACHE     what a finished upgrade keeps of Docker's build cache, the whole
#                               machine's (default 40GB)
# The checks reach YGG_APP_URL, YGG_SITE_URL and YGG_S3_URL through the host's own port
# (127.0.0.1, whatever DNS says); *.localhost names are checked without verifying the
# certificate (Caddy's local CA).
#
# 0. Room:      refused, with nothing changed, when Docker's disk or this checkout's has less free
#               space than the upgrade needs.
# 1. Build:     images tagged with the commit (<image>:<sha>, the names in deploy/.env); the
#               running ones keep serving.
# 2. Back up:   a dump of the database (.logs/backups/), checked readable.
# 3. Rehearse:  that dump restored into a throwaway stack (project <name>-canary): the new
#               migrations on real data, the API's readiness, the app, the landing site. No job
#               worker, no export worker, no edge network, no bucket changes. Removed after.
# 4. Go live:   current images become :previous, new ones :local; migrate, checked on its own,
#               then `compose up --wait` and the public URLs.
# 5. Recover:   if migrate, the start or the checks fail, the app stops, the database is
#               replaced by the dump of step 2, and the :previous images start again.
# 6. Clean up:  the last few builds and dumps stay, and a bounded build cache. Never volumes, nor
#               images in use.
#
# The only compose project `compose` commands touch is the stack's own, named in deploy/.env.
# The rehearsal is created with -p and removed by its label only, never with `compose down`:
# given a missing file, Compose ignores -p and takes the project from deploy/.env, the live stack.
set -euo pipefail

cd "$(dirname "$(readlink -f "$0")")/.."
[ -f deploy/.env ] || { echo "No deploy/.env: run from a stack's checkout."; exit 2; }

# One setting from deploy/.env (the last assignment; surrounding quotes removed).
setting() { # name default
	local value
	value=$(grep -E "^$1=" deploy/.env | tail -1 | cut -d= -f2-) || true
	value=${value#\"} value=${value%\"}
	echo "${value:-$2}"
}
host_of() { local u=${1#*://}; echo "${u%%/*}"; } # host[:port] of a URL
# The secrets a newer release needs, and the shared group the containers read them in (mode 640;
# a stack set up before it had them at 644): just before the containers are made again.
secrets_ready() {
	deploy/init-env.sh --missing "$(setting YGG_SECRETS_DIR "")" deploy/.env
}

PROJECT=$(setting COMPOSE_PROJECT_NAME yggdrasil)
F=()
for file in $(setting YGG_UPGRADE_COMPOSE_FILES compose.yml); do F+=(-f "deploy/$file"); done
STACK=(docker compose "${F[@]}")
REHEARSE=$(setting YGG_UPGRADE_REHEARSE 1)
CANARY_PROJECT=$PROJECT-canary
CANARY_SUBNET=$(setting YGG_UPGRADE_CANARY_SUBNET 172.30.37.0/24)
APP_HOST=$(host_of "$(setting YGG_APP_URL)")
SITE_HOST=$(setting YGG_SITE_URL) && SITE_HOST=${SITE_HOST:+$(host_of "$SITE_HOST")}
S3_HOST=$(host_of "$(setting YGG_S3_URL)")
[ "$(setting YGG_S3_UPSTREAM)" = none ] && S3_HOST=
APP_SERVICES=(caddy api worker export-worker)
# The image names come from deploy/.env: stacks on one host must not share them, or one stack's
# upgrade would retag the images another restarts from.
API_REPO=$(setting YGG_API_IMAGE yggdrasil-api:local) API_REPO=${API_REPO%:*}
WEB_REPO=$(setting YGG_WEB_IMAGE yggdrasil-web:local) WEB_REPO=${WEB_REPO%:*}
EXPORT_REPO=$(setting YGG_EXPORT_WORKER_IMAGE yggdrasil-export-worker:local) EXPORT_REPO=${EXPORT_REPO%:*}
REPOS=("$API_REPO" "$WEB_REPO" "$EXPORT_REPO")
for image in "$(setting YGG_API_IMAGE yggdrasil-api:local)" "$(setting YGG_WEB_IMAGE yggdrasil-web:local)" \
	"$(setting YGG_EXPORT_WORKER_IMAGE yggdrasil-export-worker:local)"; do
	# The stack runs <name>:local, which an upgrade retags (from :<sha>, the old one to :previous).
	[[ $image == *:local ]] || { echo "$image: set the images in deploy/.env to <name>:local."; exit 2; }
done
FREE_GB=$(setting YGG_UPGRADE_FREE_GB 20)
BUILD_CACHE=$(setting YGG_UPGRADE_BUILD_CACHE 40GB)
# Newer Docker's name for the option, which hides the older one.
KEEP_CACHE=--keep-storage
if docker builder prune --help 2>/dev/null | grep -q -- --max-used-space; then KEEP_CACHE=--max-used-space; fi
KEEP_BUILDS=3
KEEP_DUMPS=10
BACKUPS=.logs/backups

if [ "${1:-}" = --admin ]; then
	shift
	exec "${STACK[@]}" exec -T api ygg-admin "$@"
fi

mkdir -p .logs "$BACKUPS"
chmod 2770 "$BACKUPS"
LOG=.logs/upgrade-$(date +%Y%m%d-%H%M%S).log
exec > >(tee -a "$LOG") 2>&1
exec 9>.logs/upgrade.lock
flock -n 9 || { echo "Another upgrade is running."; exit 1; }

say() { printf '\n== %s ==\n' "$*"; }
# A URL through the host's own port, whatever DNS says.
public() { # host[:port] path
	local name=${1%%:*} port=443 insecure=()
	[[ $1 == *:* ]] && port=${1##*:}
	[[ $name == *.localhost ]] && insecure=(-k)
	curl -s -o /dev/null -w '%{http_code}' --max-time 20 "${insecure[@]}" \
		--resolve "$name:$port:127.0.0.1" "https://$1$2" || true
}
CHECKS=("$APP_HOST /v1/health/ready" "$APP_HOST /")
[ -n "$SITE_HOST" ] && CHECKS+=("$SITE_HOST /")

verify() {
	local ok=0 code check
	for check in "${CHECKS[@]}"; do
		set -- $check
		code=$(public "$1" "$2")
		echo "https://$1$2 -> $code"
		[ "$code" = 200 ] || ok=1
	done
	# Storage answers an anonymous request its own way; anything but a proxy error is fine.
	if [ -n "$S3_HOST" ]; then
		code=$(public "$S3_HOST" /)
		echo "https://$S3_HOST/ -> $code"
		case "$code" in 502 | 503 | 504 | 000) ok=1 ;; esac
	fi
	return $ok
}

retag() { # from-tag to-tag
	local repo
	for repo in "${REPOS[@]}"; do docker tag "$repo:$1" "$repo:$2"; done
}

# The maintenance window's state, through the running API; an API without the command (an
# upgrade from a version before maintenance windows) only gets a warning.
WINDOW=
window() { # begin|finish [--failed]
	[ -n "$WINDOW" ] || return 0
	"${STACK[@]}" exec -T api ygg-admin maintenance "$1" "$WINDOW" "${@:2}" ||
		echo "Warning: could not mark maintenance window $WINDOW ($*)."
}

# The database as a custom-format dump, checked by listing its contents.
dump_db() { # file
	local tmp=$1.part
	(umask 007 && "${STACK[@]}" exec -T postgres pg_dump -U ygg -d ygg -Fc >"$tmp")
	"${STACK[@]}" exec -T postgres pg_restore --list <"$tmp" >/dev/null
	mv "$tmp" "$1"
	echo "Database dump: $1 ($(du -h "$1" | cut -f1))"
}

# Replace a stack's database with a dump: drop and create it, then restore, so nothing a
# half-applied migration created is left over. The stack's postgres must be running.
restore_db() { # file compose-command...
	local file=$1
	shift
	"$@" exec -T postgres psql -U ygg -d postgres -v ON_ERROR_STOP=1 -q \
		-c 'DROP DATABASE IF EXISTS ygg WITH (FORCE)' -c 'CREATE DATABASE ygg OWNER ygg'
	"$@" exec -T postgres pg_restore -U ygg -d ygg --no-owner --exit-on-error <"$file"
}

migrate_ok() {
	local id code
	id=$("${STACK[@]}" ps -aq migrate)
	code=$(docker inspect -f '{{.State.ExitCode}}' "$id" 2>/dev/null || echo none)
	[ "$code" = 0 ]
}

# Back to the previous images and, given a dump, the database as it was.
recover() { # [dump]
	say "Recovering"
	local repo
	for repo in "${REPOS[@]}"; do
		docker image inspect "$repo:previous" >/dev/null 2>&1 || {
			echo "No $repo:previous: cannot go back. State: '${STACK[*]} ps'."
			exit 1
		}
	done
	"${STACK[@]}" stop "${APP_SERVICES[@]}" || true
	if [ -n "${1:-}" ]; then
		echo "Restoring the database from $1"
		"${STACK[@]}" up -d --wait postgres
		restore_db "$1" "${STACK[@]}"
	fi
	retag previous local
	"${STACK[@]}" up -d --wait --wait-timeout 300
	if verify; then
		echo "The previous version is live again."
		window finish --failed
	else
		echo "Still failing after recovery: check '${STACK[*]} logs'."
		exit 1
	fi
}

case "${1:-}" in
--rollback)
	last=$(ls -1t "$BACKUPS"/pre-*.dump 2>/dev/null | head -1 || true)
	[ -n "$last" ] || { echo "No dump in $BACKUPS."; exit 1; }
	echo "Rolling back to the :previous images and $last."
	echo "Everything written since that dump is lost. Type 'rollback' to go on:"
	read -r answer
	[ "$answer" = rollback ] || exit 1
	recover "$last"
	exit 0
	;;
--rehearse-only) MODE=rehearse ;;
--drill) MODE=drill ;;
--window)
	MODE=deploy
	WINDOW=${2:?a maintenance window id}
	;;
"") MODE=deploy ;;
*)
	sed -n '2,16p' "$0"
	exit 2
	;;
esac

SHA=$(git rev-parse --short HEAD)
say "Upgrading $PROJECT to $(git log -1 --format='%h %s')"
[ -z "$(git status --porcelain --untracked-files=no)" ] || {
	git status --short --untracked-files=no
	echo "The working tree has local changes: commit them, or check out a clean commit."
	exit 1
}
# A stack never started (no container at all) is installed: built and started, nothing to back
# up, rehearse or recover.
FRESH=0
if [ -z "$("${STACK[@]}" ps -aq)" ]; then
	[ "$MODE" = deploy ] || { echo "The stack was never started: nothing to $MODE."; exit 1; }
	FRESH=1
elif ! "${STACK[@]}" ps --status running -q postgres | grep -q .; then
	echo "The database is not running."
	exit 1
fi

# --- 0. Room ---------------------------------------------------------------------------------
# A full disk stops the running database too, so an upgrade that may fill it does not start.
need=$FREE_GB
if [ "$FRESH" = 0 ]; then
	# The dump, the rehearsal's copy and, should it come to that, the restored database.
	size=$("${STACK[@]}" exec -T postgres psql -U ygg -d ygg -Atc "SELECT pg_database_size('ygg')")
	need=$((need + 3 * size / 1000000000))
fi
for dir in "$(docker info -f '{{.DockerRootDir}}')" "$PWD"; do
	free=$(df -Pk "$dir" 2>/dev/null | awk 'NR == 2 { print int($4 * 1024 / 1000000000) }') || true
	if [ -z "$free" ]; then
		echo "Warning: cannot tell the free space of $dir."
	elif [ "$free" -lt "$need" ]; then
		echo "Not enough disk space: $dir has $free GB free, this upgrade needs $need GB."
		echo "Nothing was changed. What Docker holds: docker system df. Its build cache can go:"
		echo "docker builder prune --force $KEEP_CACHE $BUILD_CACHE"
		window finish --failed
		exit 1
	fi
done

# --- 1. Build --------------------------------------------------------------------------------
say "Building ${REPOS[*]} :$SHA"
YGG_COMMIT=$(git rev-parse HEAD)
SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
# The release this checkout follows (or is), and the commit.
VERSION=$(sed -n 's/^version = "\(.*\)"$/\1/p' apps/api/pyproject.toml)
export YGG_VERSION="$VERSION+$SHA" YGG_COMMIT SOURCE_DATE_EPOCH
YGG_API_IMAGE=$API_REPO:$SHA YGG_WEB_IMAGE=$WEB_REPO:$SHA YGG_EXPORT_WORKER_IMAGE=$EXPORT_REPO:$SHA \
	"${STACK[@]}" build

if [ "$FRESH" = 1 ]; then
	say "Installing (first start)"
	secrets_ready
	retag "$SHA" local
	"${STACK[@]}" up -d --wait --wait-timeout 300 || {
		"${STACK[@]}" ps -a
		"${STACK[@]}" logs --tail=60 migrate api caddy || true
		exit 1
	}
	verify || exit 1
	say "Installed: $(git log -1 --format='%h %s')  (log: $LOG)"
	exit 0
fi

# --- 2. Back up ------------------------------------------------------------------------------
say "Backing up the database"
DUMP=$BACKUPS/pre-$SHA-$(date +%Y%m%d-%H%M%S).dump
dump_db "$DUMP"

# --- 3. Rehearse -----------------------------------------------------------------------------
if [ "$REHEARSE" = 1 ]; then
	say "Rehearsing on a copy of the database ($CANARY_PROJECT)"
	OVERRIDE=$(mktemp --suffix=.yml)
	CANARY_FILES=()
	for file in $(setting YGG_UPGRADE_COMPOSE_FILES compose.yml); do
		# The edge network is the live stack's alone.
		[ "$file" = compose.behind-proxy.yml ] || CANARY_FILES+=(-f "deploy/$file")
	done
	CANARY=(env "YGG_PROXY_SUBNET=$CANARY_SUBNET" "YGG_API_IMAGE=$API_REPO:$SHA" "YGG_WEB_IMAGE=$WEB_REPO:$SHA"
		docker compose -p "$CANARY_PROJECT" "${CANARY_FILES[@]}" -f "$OVERRIDE")
	canary_down() {
		local label=label=com.docker.compose.project=$CANARY_PROJECT
		docker ps -aq --filter "$label" | xargs -r docker rm -f >/dev/null
		docker volume ls -q --filter "$label" | xargs -r docker volume rm >/dev/null
		docker network ls -q --filter "$label" | xargs -r docker network rm >/dev/null
	}
	trap 'canary_down; rm -f "$OVERRIDE"' EXIT
	cat >"$OVERRIDE" <<-'YAML'
		services:
		  caddy:
		    ports: !reset []
		    environment:
		      YGG_BEHIND_PROXY: "1"
		      YGG_TRUSTED_PROXIES: 127.0.0.1/32
		  migrate:
		    # Migrations only: the bucket's settings belong to the live stack.
		    command: ["ygg-admin", "migrate"]
		  worker:
		    profiles: [canary-off]
		  export-worker:
		    profiles: [canary-off]
	YAML
	canary_down
	"${CANARY[@]}" up -d --wait postgres
	restore_db "$DUMP" "${CANARY[@]}"
	echo "Dump restored into the rehearsal."
	rehearsal_failed() {
		"${CANARY[@]}" logs --tail=60 migrate api caddy || true
		echo "Rehearsal failed: the stack was not changed."
		window finish --failed
		exit 1
	}
	"${CANARY[@]}" up -d --wait --wait-timeout 300 migrate api caddy || rehearsal_failed
	for check in "${CHECKS[@]}"; do
		set -- $check
		if "${CANARY[@]}" exec -T caddy wget -q -O /dev/null --header "Host: ${1%%:*}" "http://127.0.0.1$2"; then
			echo "rehearsal http://$1$2 -> ok"
		else
			echo "rehearsal http://$1$2 -> FAILED"
			rehearsal_failed
		fi
	done
	docker run --rm --entrypoint ygg-export-worker "$EXPORT_REPO:$SHA" --help >/dev/null ||
		{ echo "The export worker image does not start."; rehearsal_failed; }
	canary_down
	echo "Rehearsal passed."
fi
if [ "$MODE" = rehearse ]; then
	say "Rehearsal only: the stack is unchanged"
	exit 0
fi

# --- 4. Go live ------------------------------------------------------------------------------
say "Going live"
secrets_ready
window begin
for repo in "${REPOS[@]}"; do
	docker image inspect "$repo:local" >/dev/null 2>&1 && docker tag "$repo:local" "$repo:previous"
done
retag "$SHA" local
# The migration alone first: the running version keeps serving while it runs.
if ! "${STACK[@]}" up --no-deps migrate || ! migrate_ok || [ "$MODE" = drill ]; then
	"${STACK[@]}" logs --tail=60 migrate || true
	if [ "$MODE" = drill ]; then echo "Drill: treating the migration as failed."; else echo "The migration failed."; fi
	recover "$DUMP"
	[ "$MODE" = drill ] && exit 0
	exit 1
fi
if ! "${STACK[@]}" up -d --wait --wait-timeout 300; then
	"${STACK[@]}" ps -a
	"${STACK[@]}" logs --tail=40 api caddy worker || true
	recover "$DUMP"
	exit 1
fi

say "Verifying"
if ! verify; then
	recover "$DUMP"
	exit 1
fi
"${STACK[@]}" ps --format 'table {{.Service}}\t{{.Status}}'
window finish

# Old builds and dumps: keep the last few.
for repo in "${REPOS[@]}"; do
	docker images "$repo" --format '{{.Tag}}' | grep -Ev '^(local|previous)$' | tail -n +$((KEEP_BUILDS + 1)) |
		while read -r tag; do docker image rm "$repo:$tag" >/dev/null || true; done
done
ls -1t "$BACKUPS"/pre-*.dump | tail -n +$((KEEP_DUMPS + 1)) | xargs -r rm -f
# Every build adds to the cache and Docker never empties it: without this it takes the disk.
docker builder prune --force "$KEEP_CACHE" "$BUILD_CACHE" | tail -1 ||
	echo "Warning: could not trim Docker's build cache."

say "Live: $(git log -1 --format='%h %s')  (log: $LOG)"
