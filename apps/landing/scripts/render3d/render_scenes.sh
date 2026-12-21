#!/bin/bash
# The landing hero's five scenes (`scenes.py`): a scan opens as one slice, its anatomy grows out of it
# in 3D, and its reference labels fill in. Writes into public/hero3d/:
#   poster.{avif,webp}, poster-800.*      the first frame of the first scene, 1440 x 1200
#   turn-<scene>.{webm,mp4}               each scene, 1200 x 1000, 24 fps, muted (AV1; H.264 for the rest)
#   final-<scene>.{avif,webp}, -800.*     each scene's end state, 1440 x 1200
#   track-<scene>.json                    the pointer per frame: where, whose, and whether it clicks
#   scenes.json                           the scenes: lengths, titles, tabs, captions (read at build time)
# One render at a time, each under a 6 GB memory cap. Usage: ./render_scenes.sh [scene ...]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${OUT_DIR:-$here/../../public/hero3d}"
py="${PYTHON:-python3}"  # the venv of README.md: PYTHON=<venv>/bin/python
work="${WORK_DIR:-$(mktemp -d)}"
FPS=24
mkdir -p "$out"
cap() { systemd-run --user --scope -q -p MemoryMax=6G -p MemorySwapMax=0 "$@"; }
# Full-range RGB to limited-range BT.709 explicitly, so black decodes as black.
vf="scale=out_color_matrix=bt709:out_range=tv"
colour=(-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv)

scenes=("$@")
[ $# -gt 0 ] || scenes=(maxillo brain spine arteries abdomen)
for scene in "${scenes[@]}"; do
  # Prepared surfaces and rendered frames already in WORK_DIR are reused.
  [ -f "$work/$scene.pkl" ] || cap "$py" -I -B "$here/scenes.py" prep "$scene" "$work"
  [ -f "$work/$scene/final-$scene.png" ] || cap "$py" -I -B "$here/scenes.py" run "$scene" "$work"
  frames="$work/$scene/f-%03d.png"
  cap ffmpeg -y -loglevel error -framerate "$FPS" -i "$frames" -vf "$vf,format=yuv420p10le" \
    -c:v libsvtav1 -preset 3 -crf "${AV1_CRF:-52}" -g 300 -svtav1-params tune=0 -an "${colour[@]}" \
    "$out/turn-$scene.webm"
  cap ffmpeg -y -loglevel error -framerate "$FPS" -i "$frames" -vf "$vf,format=yuv420p" \
    -c:v libx264 -crf "${H264_CRF:-32}" -preset veryslow -tune animation -profile:v high -g 300 -an \
    -movflags +faststart "${colour[@]}" "$out/turn-$scene.mp4"
  "$py" -I -B "$here/encode_stills.py" "$work/$scene/final-$scene.png" "$out"
  cp "$work/$scene/track.json" "$out/track-$scene.json"
  if [ "$scene" = maxillo ]; then
    cp "$work/$scene/first-$scene.png" "$work/poster.png"
    "$py" -I -B "$here/encode_stills.py" "$work/poster.png" "$out"
  fi
done
"$py" -I -B "$here/scenes.py" index "$out"
# The JSON as the repository's formatter writes it (biome checks it).
(cd "$here/../../../.." && pnpm exec biome format --write "$out"/*.json)
ls -l "$out"
