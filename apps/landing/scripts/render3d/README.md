# render3d: the landing hero's 3D scenes

VTK renderings of five public scans for the home page's stage (`../../public/hero3d/`), each with the
reference labels its dataset publishes:

- `maxillo`: ToothFairy3, case `ToothFairy3F_009` (dental cone-beam CT, CC BY-NC-SA 4.0): the 32
  teeth, both inferior alveolar canals, the lower jaw.
- `brain`: Mindboggle-101, case `OASIS-TRT-20-1` (T1 MRI, CC BY 4.0): the DKT31 cortex regions
  (manual), the ventricles, deep nuclei and hippocampi (automatic FreeSurfer labels, as published).
- `spine`: VerSe 2020, `sub-verse631` (CT, CC BY-SA 4.0): C1 to L5 and an extra thoracic vertebra.
- `arteries`: TopCoW 2024, `topcow_mr_002` (MR angiography; open use with the source, commercial use
  with the data owner's permission): the segments of the Circle of Willis.
- `abdomen`: TotalSegmentator dataset, `s0011` (CT, CC BY 4.0): organs, large vessels, bones.

Each scene opens as a viewer does: one crisp slice with a crosshair. The camera then pulls back, the
slice stays in place as a cutting plane, and the anatomy grows out of it on both sides as two planes
move apart (the nearer one carries the scan's slice wherever it is). Then the labels fill in, one
structure after another: automatically, one step by an agent, one reader's click. Who draws which
label, the order and the pace are a storyboard; every label is the dataset's own. `origin.txt`
records every parameter and the file sizes.

- `stage3d.py`: the engine. Smooth surfaces from masks, their light, the cutting planes, the camera.
- `scenes.py`: the five scenes. `prep` (surfaces and volumes, cached), `run` (frames, stills and the
  pointer track, or a contact sheet with `--sheet`), `index` (`scenes.json`: titles, tabs, captions).
- `render_scenes.sh`: everything, then the AV1 and H.264 encodes and the stills (`encode_stills.py`).

## Inputs (not in the repository)

Only the derived renders are committed, never a volume. The files are untrusted data: the scripts
read them with `python -I`.

- `YGG_TF3`: the ToothFairy3 folder (`imagesTr/`, `labelsTr/`).
- `YGG_HERO_DATA`: a folder with
  - `1_mindboggle101/OASIS-TRT-20-1/`: `t1weighted_brain.nii.gz`, `labels.DKT31.manual+aseg.nii.gz`
    (`OASIS-TRT-20_volumes.tar.gz` of <https://osf.io/9ahyp/>);
  - `2_verse/`: `sub-verse631_ct.nii.gz`, `sub-verse631_seg-vert_msk.nii.gz` (<https://osf.io/4skx2/>);
  - `3_topcow/`: `topcow_mr_002_0000.nii.gz`, `topcow_mr_002.nii.gz`
    (<https://doi.org/10.5281/zenodo.15692630>);
  - `4_totalsegmentator/`: `ct.nii.gz`, and `labels_merged.nii.gz` with `labels_merged_table.json`
    (the case's 104 masks of <https://doi.org/10.5281/zenodo.6802614> merged into one volume, the
    first class in alphabetical order winning where two overlap; the table maps value to class).

## Environment

```bash
uv venv --python 3.12 <venv>
VIRTUAL_ENV=<venv> uv pip install vtk nibabel numpy scipy pillow pydicom
export PYTHON=<venv>/bin/python
```

Off-screen through EGL on the GPU (no display needed). ffmpeg encodes the videos (libsvtav1, libx264).

## Re-run

```bash
WORK_DIR=/tmp/hero ./render_scenes.sh         # every scene -> apps/landing/public/hero3d/ (reuses WORK_DIR)
WORK_DIR=/tmp/hero ./render_scenes.sh spine   # one scene
FRAMING=square WORK_DIR=/tmp/hero ./render_scenes.sh   # only the square framing (public/hero3d/square/)
$PYTHON -I scenes.py run spine /tmp/hero --sheet 0,2.3,3,5,8,11   # a contact sheet, after `prep`
```
