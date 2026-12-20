# render3d: real 3D renderings for the landing hero

VTK renderings of one public CT (HCC-TACE-Seg HCC_054, TCIA, CC BY 4.0) with the masks the agent
committed in its run on it (Claude Haiku 5.5, job `01a1ccbc-aff3-7e96-90b3-37860e8be666`,
`ygg.agent-replay@1`). Geometry is extracted from the scan and the masks; nothing is painted,
generated or retouched.

- `scene.py` loads the CT and the replay (with `../replays/common.py`), and builds and caches the
  geometry: mask surfaces, the bone surface, the masks' voxel faces.
- `render.py` renders one look (`volume`, `skeleton`, `voxels`), one stage or a turntable.
- `render_all.sh` re-renders the comparison outputs (`.impeccable/mocks/hero3d/`), one at a time,
  each under an 8 GB memory cap.
- `runs.py`, `captions.py`, `render_runs.sh`: the landing hero (`../../public/hero3d/`). Seven agent
  runs on HCC_054 (GLM-5.3 Flash committed nothing and is left out): each run's masks grow as
  isotropic 1.6 mm voxel cubes over the CT's skeleton, in the order and from the prompts of the
  run's own trace, while the camera turns once (360 degrees) per run. `captions.py` holds the short caption of
  every shown step (condensed by hand from the trace, en + it) and the run list. Per run: a WebM and
  an MP4 (1200 x 800, 20 fps), the end state as AVIF and WebP stills (1600 and 800 wide, encoded by
  `encode_stills.py`) and `run-<token>.json` (the agent's pointer per frame); plus a neutral
  `poster` (the skeleton alone, every run's first frame) and `runs.json` (models, lengths, captions;
  read by the site at build time). `origin.txt` records every parameter and the file sizes.

## Inputs (not in the repository)

A work folder named by `YGG_REPLAY_WORK` (default `./work`; constant `WORK` in `scene.py`):
`data/HCC_054_0000.nii.gz` and `cases/HCC_054/agent-replay-liver-*.json.gz` (the eight runs on HCC_054).

## Environment

```bash
uv venv --python 3.12 <venv>
VIRTUAL_ENV=<venv> uv pip install vtk nibabel numpy scipy pillow
export PYTHON=<venv>/bin/python YGG_REPLAY_WORK=<work dir>
```

Off-screen through EGL on the GPU (no display needed). ffmpeg assembles the turntable.

## Re-run

```bash
WORK_DIR=/tmp/hero ./render_runs.sh  # -> apps/landing/public/hero3d/ (about 45 minutes; reuses frames in WORK_DIR)
./render_runs.sh haiku               # one run (plus the poster and runs.json)
./render_all.sh                      # -> .impeccable/mocks/hero3d/
python render.py volume out.png --size 1200x800 --ssaa 1     # a quick test
```

About 1.5 minutes on one GPU workstation for everything (stills at 2400x1600 rendered at 2x and downsampled,
48 turntable frames at 1200x800); the first run adds about 15 s to build the geometry cache
(`YGG_RENDER3D_CACHE`, default `~/.cache/ygg-render3d`; delete it after changing a geometry parameter
not in the cache file names).

## Parameters that matter

- Bone: iso-surface of the CT at 250 HU. The scan has positive oral contrast, as dense as bone at
  that level, so a connected piece of the >= 250 HU region is kept only if its 95th percentile is
  >= 450 HU and it has >= 100 voxels (contrast pieces here peak below 400 HU).
- Masks: Gaussian blur of the binary mask (sigma 2.5 mm along z, 0.78 mm in-plane), marching cubes
  (FlyingEdges3D) at 0.5, windowed-sinc smoothing 20 iterations, pass band 0.01.
- Volume look: transfer function `CT_OPACITY`, `CT_COLOUR`, `CT_GRADIENT` in `render.py`.
- Camera: the presets in `FRAMES` in `render.py` (`mocks`, the 3:2 comparison renders; `hero`, the
  landing hero), picked with `--frame`.
- Sway: `--frames N --sway AMP` renders a pendulum, azimuth + AMP sin(2 pi f / N), each distinct
  angle once; `--positions out.json` writes the masks' projected anchor points instead of images.

`origin.txt` here records the hero assets; the one next to the comparison images records those.
