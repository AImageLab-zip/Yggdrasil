#!/bin/bash
# Re-render every hero still, the staged sequence and the turntable, one render at a time, each
# under a memory cap. Usage: ./render_all.sh [<out dir>]   (needs the venv named in README.md)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$here/../../../../.impeccable/mocks/hero3d}"
py="${PYTHON:-python3}"  # the venv of README.md: PYTHON=<venv>/bin/python
mkdir -p "$out/turntable"
run() { systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 "$py" "$here/render.py" "$@"; }

run volume   "$out/look1-volume.png"
run volume   "$out/look1-volume-transparent.png" --transparent
run skeleton "$out/look2-skeleton.png"
run skeleton "$out/look2-skeleton-transparent.png" --transparent
run voxels   "$out/look3-voxels.png" --block 1,3,3
run voxels   "$out/look3-voxels-transparent.png" --block 1,3,3 --transparent
run voxels   "$out/look3-voxels-native.png"
for n in 1 2 3 4; do run volume "$out/stage-$n.png" --stage "$n"; done
run volume "$out/turntable/frame.png" --size 1200x800 --frames 48 --step 7.5
ffmpeg -y -loglevel error -framerate 12 -i "$out/turntable/frame-%03d.png" \
  -c:v libx264 -pix_fmt yuv420p -crf 16 -preset slow -movflags +faststart "$out/turntable.mp4"
ffmpeg -y -loglevel error -framerate 12 -i "$out/turntable/frame-%03d.png" \
  -c:v libvpx-vp9 -b:v 0 -crf 28 -pix_fmt yuv420p "$out/turntable.webm"
