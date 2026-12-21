# render3d: the landing hero's 3D scenes

VTK renderings of two public scans for the home page's stage (`../../public/hero3d/`):

- `maxillo`: ToothFairy3, case `ToothFairy3F_009` (dental cone-beam CT, CC BY-NC-SA 4.0), with the
  dataset's own reference labels: the 32 teeth, both inferior alveolar canals and both jaws.
- `brain`: UPENN-GBM, case `UPENN-GBM-00003` (MRI: T1, T1 after contrast, FLAIR; CC BY 4.0). This
  case has no masks here, so `scenes.py` computes them for the page by intensity thresholds and
  connected components (`brain_masks`): oedema, tumour, ventricles. No model is involved.

Each scene opens as one sagittal 2D slice, which gives way to the scan in 3D (a translucent bone or
skin surface); the masks then grow as small voxel cubes in three beats (an automatic segmentation,
an agent, a reader's clicks) while the head turns once, by 150 degrees, from facing the page's text.
Who draws which mask and the pace are a storyboard; every voxel of every mask is the dataset's or
the threshold's. `origin.txt` records every parameter and the file sizes.

- `scenes.py`: `prep` (volumes and masks, cached as `.npz`), `run` (frames, the end still and the
  pointer track), `poster` (the first scene's first frame), `index` (`scenes.json`).
- `render_scenes.sh`: everything, then the WebM/MP4 encodes and the stills (`encode_stills.py`).

## Inputs (not in the repository)

`YGG_TF3`: the ToothFairy3 folder (`imagesTr/`, `labelsTr/`); `YGG_UPENN`: the UPENN-GBM case's
DICOM folder (`t1/`, `t1post/`, `flair/`). Only the derived renders are committed, never a volume.

## Environment

```bash
uv venv --python 3.12 <venv>
VIRTUAL_ENV=<venv> uv pip install vtk nibabel numpy scipy pillow pydicom
export PYTHON=<venv>/bin/python
```

Off-screen through EGL on the GPU (no display needed). ffmpeg encodes the videos.

## Re-run

```bash
WORK_DIR=/tmp/hero ./render_scenes.sh   # -> apps/landing/public/hero3d/ (about 6 minutes; reuses WORK_DIR)
$PYTHON scenes.py run maxillo /tmp/hero --test 6   # a few frames, to check a change
```
