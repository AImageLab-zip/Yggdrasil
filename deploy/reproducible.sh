#!/usr/bin/env bash
# Reproducible images: builds each production image twice from this checkout, without
# cache, as release.yml builds it (the commit's time as SOURCE_DATE_EPOCH, layer timestamps
# rewritten to it), and compares the image manifests' digests. When they differ, it lists the
# files (and configuration fields) that differ, layer by layer (deploy/oci-diff.py), and fails.
# It also checks that the image and every ELF file in it are for the platform built: the
# Dockerfiles run programs only on the build machine's platform, so another platform's image
# (linux/arm64 on an amd64 machine) builds without emulation.
#
#   deploy/reproducible.sh                     # api, web and export-worker, linux/amd64
#   deploy/reproducible.sh web                 # one image
#   YGG_REPRO_PLATFORM=linux/arm64 deploy/reproducible.sh   # another platform (QEMU for RUN steps)
#
# A release: from its tag, with the version and the landing URLs its notes list, the printed
# digests are the release's per-platform image digests (its `<image>.platforms` files):
#
#   YGG_REPRO_VERSION=X.Y.Z YGG_SITE_URL=… YGG_APP_URL=… YGG_STATUS_URL=… deploy/reproducible.sh
#
# Needs Docker with buildx. It uses a builder of its own (driver docker-container, removed at the
# end) running the BuildKit release.yml pins, unless YGG_REPRO_BUILDER names one. Attestations
# (provenance, SBOM) are left out: they record when and where a build ran, so they never match;
# release.yml attaches them beside the image in its index, whose per-platform image manifests are
# what a rebuild reproduces (install guide, "Verify what you run").
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
platform="${YGG_REPRO_PLATFORM:-linux/amd64}"
images=("$@")
(( ${#images[@]} )) || images=(api web export-worker)
work="$(mktemp -d)"
builder="${YGG_REPRO_BUILDER:-}"
# The BuildKit of release.yml (docker/setup-buildx-action's driver-opts): layer compression may
# differ between versions.
buildkit=moby/buildkit:v0.33.1@sha256:cec9f139f45e93c5c69c60f8b07cfad9f43f4ef6b6a6cd917527fea5ff2e3dea
version="${YGG_REPRO_VERSION:-0.0.0-repro}"
own_builder=0

cleanup() {
  status=$?
  if (( own_builder )); then docker buildx rm --force "$builder" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

if [[ -z "$builder" ]]; then
  builder="ygg-repro-$$"
  docker buildx create --name "$builder" --driver docker-container \
    --driver-opt "image=$buildkit" >/dev/null
  own_builder=1
fi

python=(python3)
command -v python3 >/dev/null || python=(uv run --no-project python)

commit="$(git -C "$root" rev-parse HEAD)"
epoch="$(git -C "$root" log -1 --format=%ct)"
build() {
  local image="$1" out="$2"
  SOURCE_DATE_EPOCH="$epoch" docker buildx build --builder "$builder" --no-cache --quiet \
    --platform "$platform" \
    --file "$root/deploy/docker/$image.Dockerfile" \
    --build-arg YGG_VERSION="$version" \
    --build-arg YGG_COMMIT="$commit" \
    --build-arg YGG_SOURCE_URL="${YGG_SOURCE_URL:-https://github.com/AImageLab-zip/Yggdrasil}" \
    --build-arg SOURCE_DATE_EPOCH="$epoch" \
    --build-arg YGG_SITE_URL="${YGG_SITE_URL:-}" \
    --build-arg YGG_APP_URL="${YGG_APP_URL:-}" \
    --build-arg YGG_STATUS_URL="${YGG_STATUS_URL:-}" \
    --provenance=false --sbom=false \
    --output "type=oci,dest=$out,rewrite-timestamp=true" \
    "$root" >/dev/null
}

failed=0
for image in "${images[@]}"; do
  echo "reproducible: building $image ($platform) twice"
  build "$image" "$work/$image-1.tar"
  build "$image" "$work/$image-2.tar"
  first="$("${python[@]}" "$root/deploy/oci-diff.py" --digest "$work/$image-1.tar")"
  second="$("${python[@]}" "$root/deploy/oci-diff.py" --digest "$work/$image-2.tar")"
  # A stage on the build machine's platform must leave no binary of its own in another's image.
  "${python[@]}" "$root/deploy/oci-diff.py" --arch "$work/$image-1.tar" "${platform#linux/}" \
    || failed=1
  if [[ "$first" == "$second" ]]; then
    echo "reproducible: $image: both builds are $first"
  else
    echo "reproducible: $image: the builds differ ($first, $second):" >&2
    "${python[@]}" "$root/deploy/oci-diff.py" "$work/$image-1.tar" "$work/$image-2.tar" >&2 || true
    failed=1
  fi
done
exit $failed
