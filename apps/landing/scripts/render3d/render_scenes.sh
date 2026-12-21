#!/bin/bash
# The landing hero's two scenes (`scenes.py`): a scan opens as one 2D slice, becomes 3D, and its
# masks arrive in three beats (automatic, an agent, a reader's clicks) while the head turns once.
# Writes into public/hero3d/:
#   poster.{avif,webp}, poster-800.*      the first frame of the first scene (its 2D slice), 1600 x 1068
#   turn-<scene>.{webm,mp4}               each scene, 17 s, 1200 x 800, 20 fps, muted
#   final-<scene>.{avif,webp}, -800.*     each scene's end state, 1600 x 1068
#   track-<scene>.json                    the pointer per frame: where, whose, and whether it clicks
#   scenes.json                           the scenes, their lengths and captions (read at build time)
# One render at a time, each under an 8 GB memory cap. Usage: ./render_scenes.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${OUT_DIR:-$here/../../public/hero3d}"
py="${PYTHON:-python3}"  # the venv of README.md: PYTHON=<venv>/bin/python
work="${WORK_DIR:-$(mktemp -d)}"
FPS=20
mkdir -p "$out"
cap() { systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 "$@"; }
# Full-range RGB to limited-range BT.709 explicitly, so black decodes as black.
vf="scale=out_color_matrix=bt709:out_range=tv,format=yuv420p"
colour=(-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv)

for scene in maxillo brain; do
  # Prepared volumes and rendered frames already in WORK_DIR are reused.
  [ -f "$work/$scene.npz" ] || cap "$py" "$here/scenes.py" prep "$scene" "$work"
  [ -f "$work/$scene/track.json" ] || cap "$py" "$here/scenes.py" run "$scene" "$work"
  frames="$work/$scene/f-%03d.png"
  ffmpeg -y -loglevel error -framerate "$FPS" -i "$frames" -vf "$vf" \
    -c:v libvpx-vp9 -b:v 0 -crf 44 -row-mt 1 -deadline good -cpu-used 2 -g 100 -an "${colour[@]}" \
    "$out/turn-$scene.webm"
  ffmpeg -y -loglevel error -framerate "$FPS" -i "$frames" -vf "$vf" \
    -c:v libx264 -crf 30 -preset veryslow -tune animation -profile:v high -g 100 -an -movflags +faststart \
    "${colour[@]}" "$out/turn-$scene.mp4"
  "$py" "$here/encode_stills.py" "$work/$scene/final-$scene.png" "$out"
  cp "$work/$scene/track.json" "$out/track-$scene.json"
done
[ -f "$work/poster.png" ] || cap "$py" "$here/scenes.py" poster "$work"
"$py" "$here/encode_stills.py" "$work/poster.png" "$out"
"$py" "$here/scenes.py" index "$out"
# The JSON as the repository's formatter writes it (biome checks it).
(cd "$here/../../../.." && pnpm exec biome format --write "$out"/*.json)
ls -l "$out"
