#!/bin/bash
# The landing hero's runs (`runs.py`): each agent's masks growing as voxel cubes over the CT's
# skeleton, in the order and from the prompts of its own trace, while the view turns once. Writes into
# public/hero3d/:
#   poster.{avif,webp}, poster-800.*      the neutral start frame (the skeleton alone), 1600 x 1068
#   turn-<token>.{webm,mp4}               each run, one full turn, 1200 x 800, 20 fps, muted
#   final-<token>.{avif,webp}, -800.*     each run's end state at the start view, 1600 x 1068
#   run-<token>.json                      the agent's pointer per frame of the video
#   runs.json                             the runs, their lengths and captions (read at build time)
# One render at a time, each under an 8 GB memory cap. Usage: ./render_runs.sh [<token> ...]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../../public/hero3d"
py="${PYTHON:-python3}"  # the venv of README.md: PYTHON=<venv>/bin/python
work="${WORK_DIR:-$(mktemp -d)}"
FPS=20
TOKENS=("$@")
if [ ${#TOKENS[@]} -eq 0 ]; then
  TOKENS=(opus fable haiku gpt-6.1-sol gpt-6-luna deepseek-v4.1-flash qwen4-max)
fi
mkdir -p "$out"
cap() { systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 "$@"; }
# Full-range RGB to limited-range BT.709 explicitly, so black decodes as black.
vf="scale=out_color_matrix=bt709:out_range=tv,format=yuv420p"
colour=(-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv)

cap "$py" "$here/runs.py" poster "$work"
"$py" "$here/encode_stills.py" "$work/poster.png" "$out"
cap "$py" "$here/runs.py" index "$out" --fps "$FPS"

for token in "${TOKENS[@]}"; do
  # Frames already rendered into WORK_DIR are reused.
  [ -f "$work/$token/run.json" ] || cap "$py" "$here/runs.py" run "$token" "$work" --fps "$FPS"
  frames="$work/$token/f-%03d.png"
  # Each file stays well under 2 MB. DeepSeek's run (its first prompts fill the frame) needs one
  # notch more compression.
  crf_vp9=47 crf_264=32
  if [ "$token" = deepseek-v4.1-flash ]; then crf_vp9=50 crf_264=34; fi
  ffmpeg -y -loglevel error -framerate "$FPS" -i "$frames" -vf "$vf" \
    -c:v libvpx-vp9 -b:v 0 -crf "$crf_vp9" -row-mt 1 -deadline good -cpu-used 2 -g 100 -an "${colour[@]}" \
    "$out/turn-$token.webm"
  ffmpeg -y -loglevel error -framerate "$FPS" -i "$frames" -vf "$vf" \
    -c:v libx264 -crf "$crf_264" -preset veryslow -tune animation -profile:v high -g 100 -an -movflags +faststart \
    "${colour[@]}" "$out/turn-$token.mp4"
  "$py" "$here/encode_stills.py" "$work/$token/final-$token.png" "$out"
  cp "$work/$token/run.json" "$out/run-$token.json"
done
ls -l "$out"
