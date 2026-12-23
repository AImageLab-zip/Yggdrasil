#!/bin/bash
# Install or update this repository's self-hosted runners on a Linux host (run as root; see
# README.md). Idempotent: runners registered with REPO_URL are kept, scripts and units are
# reinstalled. A runner registered with another repository (this one moved in December 2026) is
# moved here: stopped, its old registration dropped from this machine, registered again under the
# same name. Stopped half way, run it again: it goes on from the first runner not moved yet.
#
#   deploy/runners/setup.sh [token-file]    one registration token per line (or one for all),
#                                           for runners not registered here yet (Settings →
#                                           Actions → Runners → New runner)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO_URL=https://github.com/AImageLab-zip/Yggdrasil
RUNNER_VERSION=2.338.2
PLAYWRIGHT_VERSION=1.63.0
# The CI runners' own Node (/opt/ygg4-node), as GitHub's images have one: actions such as
# pnpm/action-setup run before setup-node, and the distribution's is too old for them.
NODE_VERSION=v26.13.0
NODE_SHA256=d28a96af6c38596f6d9d97c0ee531c13d238d757742387d1928de822d959e997
CI_RUNNERS="1 2 3"
SUBID_BASE=600000
LIB=/usr/local/lib/ygg4-runners
[ "$(id -u)" = 0 ] || { echo "Run as root."; exit 1; }
say() { printf '\n== %s ==\n' "$*"; }
die() { echo "setup: $*" >&2; exit 1; }

# unit, user, directory, name, label
RUNNERS=$(
	for n in $CI_RUNNERS; do echo "ygg4-ci@$n ygg4-ci$n /var/lib/ygg4-ci/$n/runner $(hostname)-ci$n ygg"; done
	for s in dev live; do echo "ygg4-deploy@$s ygg4-deploy /var/lib/ygg4-deploy/$s $(hostname)-deploy-$s ygg-deploy-$s"; done
)
# `.runner`, which config.sh writes last, names the repository a runner is registered with.
registered_here() { grep -qiF "\"$REPO_URL\"" "$1/.runner" 2>/dev/null; }
# Moving a runner stops it: never in the middle of a job (an upgrade of the live stack, say).
idle() { ! pgrep -f "^$1/.*Runner\.Worker" >/dev/null || die "$2 is running a job; run this again when it ends."; }

# Everything a registration needs is checked before anything changes.
tokens=()
[ $# = 0 ] || mapfile -t tokens < <(grep . "$1")
while read -r _ _ dir name _; do
	registered_here "$dir" && continue
	[ ${#tokens[@]} -gt 0 ] || die "$name is not registered with $REPO_URL: give a file with a registration token."
	idle "$dir" "$name"
done <<<"$RUNNERS"

say "Packages: uidmap, slirp4netns, unzip, Playwright's Chromium dependencies"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq uidmap slirp4netns unzip >/dev/null

say "Node $NODE_VERSION in /opt/ygg4-node"
if [ "$(/opt/ygg4-node/bin/node --version 2>/dev/null)" != "$NODE_VERSION" ]; then
	archive=/var/cache/node-$NODE_VERSION-linux-x64.tar.xz
	curl -fsSL -o "$archive" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz"
	echo "$NODE_SHA256  $archive" | sha256sum -c --quiet
	rm -rf /opt/ygg4-node && mkdir /opt/ygg4-node
	tar -xJf "$archive" -C /opt/ygg4-node --strip-components=1 --no-same-owner
fi
PATH=/opt/ygg4-node/bin:$PATH npx -y "playwright@$PLAYWRIGHT_VERSION" install-deps chromium >/dev/null

say "Users"
getent group ygg4-ops >/dev/null || groupadd --system ygg4-ops
id ygg4-deploy >/dev/null 2>&1 ||
	useradd --system --home-dir /var/lib/ygg4-deploy --create-home --shell /usr/sbin/nologin ygg4-deploy
usermod -aG docker,ygg4-ops ygg4-deploy
install -d -m 755 /var/lib/ygg4-ci
for n in $CI_RUNNERS; do
	u=ygg4-ci$n
	id $u >/dev/null 2>&1 || useradd --system --home-dir /var/lib/ygg4-ci/$n --create-home --shell /usr/sbin/nologin $u
	for f in /etc/subuid /etc/subgid; do
		grep -q "^$u:" $f || echo "$u:$((SUBID_BASE + (n - 1) * 65536)):65536" >>$f
	done
	chmod 700 /var/lib/ygg4-ci/$n
done

say "Scripts and units"
install -d $LIB
install -m 755 "$HERE"/*.sh $LIB/
rm -f $LIB/setup.sh
install -m 644 "$HERE"/ygg4-ci.slice "$HERE"/ygg4-ci@.service "$HERE"/ygg4-ci-limits.service \
	"$HERE"/ygg4-deploy@.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable ygg4-ci-limits.service
systemctl restart ygg4-ci-limits.service
journalctl -u ygg4-ci-limits.service -n 1 --no-pager -o cat

say "Runners ($RUNNER_VERSION)"
tarball=/var/cache/actions-runner-$RUNNER_VERSION.tar.gz
[ -s "$tarball" ] || curl -fsSL -o "$tarball" \
	"https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/actions-runner-linux-x64-$RUNNER_VERSION.tar.gz"
i=0
register() { # unit user dir name labels
	local unit=$1 user=$2 dir=$3 name=$4 labels=$5
	if registered_here "$dir"; then echo "$name: registered"; return; fi
	install -d -o "$user" -g "$user" -m 750 "$dir"
	if [ -f "$dir/.runner" ]; then
		echo "$name: moving from $(grep -o 'https://github.com/[^"]*' "$dir/.runner" | head -n 1)"
		idle "$dir" "$name"
		systemctl stop "$unit"
		# On this machine only (no token of the old repository): its side is deleted there.
		runuser -u "$user" -- "$dir/config.sh" remove --local
	fi
	runuser -u "$user" -- tar -xzf "$tarball" -C "$dir"
	runuser -u "$user" -- "$dir/config.sh" --unattended --replace --url $REPO_URL \
		--token "${tokens[$i]:-${tokens[0]}}" \
		--name "$name" --labels "$labels" --no-default-labels --work _work
	i=$((i + 1))
}
# On descriptor 3: nothing a registration runs may read the list.
while read -r -u 3 unit user dir name label; do
	register "$unit" "$user" "$dir" "$name" "$label"
	systemctl enable "$unit"
	systemctl restart "$unit"
done 3<<<"$RUNNERS"
systemctl --no-pager --lines=0 status 'ygg4-ci@*' 'ygg4-deploy@*' | grep -E '●|Active'
