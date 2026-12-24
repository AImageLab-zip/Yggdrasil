#!/bin/bash
# The CHANGELOG.md section of a version, for its release notes (.github/workflows/release.yml).
# Fails unless the version is the one in apps/api/pyproject.toml and it has a section.
#
#   scripts/release-notes.sh 4.0.0
set -euo pipefail
cd "$(dirname "$0")/.."
version=$1
set_in_code=$(sed -n 's/^version = "\(.*\)"$/\1/p' apps/api/pyproject.toml)
[ "$set_in_code" = "$version" ] || {
	echo "apps/api/pyproject.toml says $set_in_code, not $version." >&2
	exit 1
}
grep -qxF "## $version" CHANGELOG.md || {
	echo "CHANGELOG.md has no section '## $version'." >&2
	exit 1
}
awk -v head="## $version" '
	index($0, "## ") == 1 { on = $0 == head; next }
	on { print }
' CHANGELOG.md | sed -e '1{/^$/d}' \
	-e "s#](\(docs\|specs\)/#](https://github.com/AImageLab-zip/Yggdrasil/blob/v$version/\1/#g"
