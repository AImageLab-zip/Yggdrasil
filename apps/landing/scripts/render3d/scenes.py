"""The landing hero's two scenes: a public scan opens as one 2D slice, becomes 3D, and its
segmentations arrive in three beats (automatic, an agent, a reader's clicks) while the head turns
once, by at most 180 degrees (VTK, off-screen).

    python scenes.py prep <scene> <work dir>      # the volumes and masks, cached as .npz
    python scenes.py run <scene> <work dir> [--test N]
    python scenes.py poster <work dir>            # the first frame (the first scene's slice)
    python scenes.py index <out dir>              # scenes.json: lengths and captions

<scene> is `maxillo` (ToothFairy3, case ToothFairy3F_009, CBCT) or `brain` (UPENN-GBM, case
UPENN-GBM-00003, MRI). For a scene, `run` writes into <work dir>/<scene>/ the frames (f-000.png
...), final.png (the end state, 1600 x 1068) and track.json (the pointer per frame); the shell
script encodes them (`render_scenes.sh`).

What is real: the scans, every voxel of every mask. Maxillofacial: the masks are the dataset's
own reference labels (teeth, inferior alveolar canals, both jaws). Brain: the dataset
publishes this case without masks here, so the masks are computed for this page from the scan by
intensity thresholds and connected components (`brain_masks`), no model involved. What is staged:
who draws which mask (the automatic step, the agent and the reader's clicks are a storyboard, not
runs), the pace, the growth (cells appear in order of their distance from a seed) and the camera.

Inputs: YGG_TF3 (the ToothFairy3 folder, with imagesTr/ and labelsTr/) and YGG_UPENN (the case's
DICOM folder, with t1/, t1post/, flair/). Run one render at a time (EGL, off-screen).
"""

import argparse
import glob
import json
import math
import os
from pathlib import Path

os.environ.setdefault("VTK_DEFAULT_OPENGL_WINDOW", "vtkEGLRenderWindow")

import nibabel as nib
import numpy as np
import vtk
from PIL import Image
from scipy import ndimage as ndi
from vtk.util import numpy_support as ns

FPS = 20
SIZE = (1200, 800)
SSAA = 2
STILL = (1600, 1068)
TF3 = Path(os.environ.get("YGG_TF3", "/terra/datasets/ToothFairy3"))
UPENN = Path(
    os.environ.get("YGG_UPENN", "~/Lab/ygg-demo-data/mr-brain/UPENN-GBM-00003")
).expanduser()

# The storyboard (seconds), the same for both scenes.
SLICE_END = 1.6  # the 2D slice alone
DEVELOP_END = 3.6  # the slice gives way to the 3D volume
AUTO = (3.6, 8.4)  # the automatic segmentation grows
AGENT = (8.6, 11.6)  # an agent draws one structure
READER = (11.8, 15.2)  # a reader clicks, each click grows a structure
END = 17.0
TURN = 150.0  # degrees, at most 180: from the left profile (the face toward the page's text)
ELEVATION = 8.0

# Annotation label colours (packages/ui/src/tokens.css, --ygg-label-N).
LABEL = {
    1: "#e5484d",
    2: "#0091ff",
    3: "#ffb224",
    4: "#8e4ec6",
    7: "#e93d82",
    10: "#5eb0ef",
    12: "#7ce2fe",
}

CAPTIONS = {
    "maxillo": [
        (
            0.0,
            "A CBCT scan as it was uploaded: one slice.",
            "Una CBCT come è stata caricata: una sezione.",
        ),
        (SLICE_END, "The same scan, in 3D.", "La stessa scansione, in 3D."),
        (
            AUTO[0],
            "Automatic segmentation: all 32 teeth.",
            "Segmentazione automatica: tutti i 32 denti.",
        ),
        (
            AGENT[0],
            "An agent traces both inferior alveolar canals.",
            "Un agente traccia i due canali alveolari inferiori.",
        ),
        (
            READER[0],
            "A reader clicks twice: the lower and upper jaws.",
            "Un lettore clicca due volte: mandibola e mascella.",
        ),
        (READER[1] + 0.2, "Ready for review.", "Pronto per la revisione."),
    ],
    "brain": [
        (
            0.0,
            "A brain MRI after contrast: one slice.",
            "Una RM cerebrale con contrasto: una sezione.",
        ),
        (SLICE_END, "The same scan, in 3D.", "La stessa scansione, in 3D."),
        (AUTO[0], "Automatic segmentation: the oedema.", "Segmentazione automatica: l'edema."),
        (AGENT[0], "An agent outlines the tumour.", "Un agente delinea il tumore."),
        (
            READER[0],
            "A reader clicks twice: the ventricles.",
            "Un lettore clicca due volte: i ventricoli.",
        ),
        (READER[1] + 0.2, "Ready for review.", "Pronto per la revisione."),
    ],
}
TITLES = {
    "maxillo": ("Maxillofacial CBCT", "CBCT maxillo-facciale"),
    "brain": ("Brain MRI", "RM cerebrale"),
}


def rgb(hexcode: str) -> tuple[float, float, float]:
    return tuple(int(hexcode[i : i + 2], 16) / 255 for i in (1, 3, 5))


# --- Data -----------------------------------------------------------------------------------------
# Arrays are [k, j, i]; world (mm) is x = i * sx (toward the patient's left), y = j * sy
# (posterior), z = k * sz (head): both cases are stored that way (LPS).


def blocks(mask: np.ndarray, f: int) -> np.ndarray:
    """`mask` on a grid `f` times coarser: a cell is on when at least half its voxels are."""
    k, j, i = (n // f * f for n in mask.shape)
    m = mask[:k, :j, :i].reshape(k // f, f, j // f, f, i // f, f)
    return m.mean(axis=(1, 3, 5)) >= 0.5


def prep_maxillo(work: Path) -> None:
    case = "ToothFairy3F_009"
    img = nib.load(TF3 / "imagesTr" / f"{case}_0000.nii.gz")
    # The files' header says LPS, but their voxels run toward the patient's right (i) and feet (k):
    # turning them 180 degrees about the front-back axis makes them LPS (no mirroring).
    lab = np.asarray(nib.load(TF3 / "labelsTr" / f"{case}.nii.gz").dataobj).transpose(2, 1, 0)
    lab = lab[::-1, :, ::-1]
    vol = np.asarray(img.dataobj).transpose(2, 1, 0).astype(np.float32)[::-1, :, ::-1]
    sp = float(img.header.get_zooms()[0])
    f = 2  # 0.6 mm cubes and a 0.6 mm grid for the bone surface
    small = vol[: vol.shape[0] // f * f, : vol.shape[1] // f * f, : vol.shape[2] // f * f]
    small = small.reshape(
        small.shape[0] // f, f, small.shape[1] // f, f, small.shape[2] // f, f
    ).mean(axis=(1, 3, 5))

    def tooth_colour(t: int) -> str:
        n = t % 10  # FDI: 1-2 incisors, 3 canine, 4-5 premolars, 6-8 molars
        return LABEL[10] if n <= 2 else LABEL[3] if n == 3 else LABEL[7] if n <= 5 else LABEL[12]

    teeth = sorted(int(t) for t in np.unique(lab) if 11 <= t <= 48)
    structures = {}
    for t in teeth:
        structures[f"tooth-{t}"] = (blocks(lab == t, f), tooth_colour(t), 1.0, "auto")
    structures["canal-left"] = (blocks(lab == 3, f), LABEL[1], 1.0, "agent")
    structures["canal-right"] = (blocks(lab == 4, f), LABEL[1], 1.0, "agent")
    # The reader's two clicks: the lower jaw, then the upper (the sinuses would be the obvious
    # pick, but this scan's field of view stops at their floors).
    structures["mandible"] = (blocks(lab == 1, f), LABEL[4], 0.5, "reader")
    structures["maxilla"] = (blocks(lab == 2, f), LABEL[2], 0.5, "reader")
    # The 2D slice: sagittal, through the midline between the upper central incisors.
    ci = int(np.argwhere((lab == 11) | (lab == 21))[:, 2].mean())
    save(
        work / "maxillo.npz",
        context=small,
        context_spacing=sp * f,
        context_level=900.0,
        cube=sp * f,
        slice=vol[:, :, ci],
        slice_spacing=sp,
        slice_x=ci * sp,
        window=(-600.0, 2400.0),
        structures=structures,
    )


def dicom_series(folder: Path):
    import pydicom

    ds = sorted(
        (pydicom.dcmread(p) for p in glob.glob(str(folder / "*.dcm"))),
        key=lambda d: float(d.ImagePositionPatient[2]),
    )
    vol = np.stack([d.pixel_array.astype(np.float32) for d in ds])
    ps = [float(v) for v in ds[0].PixelSpacing]  # row spacing (j), column spacing (i)
    dz = abs(float(ds[1].ImagePositionPatient[2]) - float(ds[0].ImagePositionPatient[2]))
    origin = np.array([float(v) for v in ds[0].ImagePositionPatient])
    ori = np.array([float(v) for v in ds[0].ImageOrientationPatient])
    return vol, (dz, ps[0], ps[1]), origin, ori, [float(d.ImagePositionPatient[2]) for d in ds]


def brain_masks(t1, t1c, flair, sp):
    """Masks computed from this case for the page, by thresholds and connected components only:
    the tumour (the dark necrotic core and the bright rim after contrast around it), the oedema
    (bright on FLAIR around the tumour) and the ventricles (dark on T1 near the middle)."""
    k_, j_, i_ = t1.shape
    head = t1 > np.percentile(t1, 40)
    head = np.stack([ndi.binary_fill_holes(h) for h in ndi.binary_closing(head, iterations=2)])
    # The lesion: the darkest spot after contrast near where it was found by eye on the slices.
    seed = np.array([122, 150, 78])
    box = t1c[seed[0] - 6 : seed[0] + 7, seed[1] - 10 : seed[1] + 11, seed[2] - 10 : seed[2] + 11]
    m = np.unravel_index(np.argmin(ndi.uniform_filter(box, 5)), box.shape)
    seed = seed + np.array(m) - np.array([6, 10, 10])
    zz, yy, xx = np.ogrid[:k_, :j_, :i_]
    dist = np.sqrt(
        ((zz - seed[0]) * sp[0]) ** 2
        + ((yy - seed[1]) * sp[1]) ** 2
        + ((xx - seed[2]) * sp[2]) ** 2
    )
    near = t1c[(dist < 40) & head]
    core = (t1c < 0.8 * np.percentile(near, 25)) & (dist < 20)
    core = ndi.binary_opening(core, iterations=1)
    lab, _ = ndi.label(core)
    core = lab == lab[tuple(seed)]
    core = ndi.binary_fill_holes(ndi.binary_closing(core, iterations=2))
    rim = (t1c > np.percentile(near, 82)) & ndi.binary_dilation(core, iterations=6) & ~core
    lab, n = ndi.label(rim)
    rim = lab == (np.argmax(ndi.sum(rim, lab, range(1, n + 1))) + 1)
    tumour = ndi.binary_closing(core | rim, iterations=1)
    around = flair[(dist < 60) & head]
    oedema = (ndi.gaussian_filter(flair, 1) > np.percentile(around, 88)) & (dist < 45)
    lab, _ = ndi.label(oedema | tumour)
    oedema = (lab == lab[tuple(seed)]) & ~tumour
    oedema = ndi.binary_opening(oedema, iterations=1)
    smooth = ndi.gaussian_filter(t1, 0.7)
    csf = (smooth < 0.55 * np.percentile(t1[head & (t1 > 50)], 75)) & (smooth > 40) & head
    csf &= ~ndi.binary_dilation(tumour, iterations=3)
    middle = np.zeros_like(csf)
    middle[85:135, 90:180, 60:135] = True
    lab, n = ndi.label(csf & middle)
    vent = lab == (np.argmax(ndi.sum(csf & middle, lab, range(1, n + 1))) + 1)
    return tumour, oedema, vent, head


def prep_brain(work: Path) -> None:
    t1, sp, origin, ori, _ = dicom_series(UPENN / "t1")
    t1c, *_ = dicom_series(UPENN / "t1post")
    fl, fsp, forigin, _, fz = dicom_series(UPENN / "flair")
    # FLAIR onto the T1 grid (both axial, the same direction cosines).
    row, col = ori[:3], ori[3:]
    kk, jj, ii = np.meshgrid(*(np.arange(n) for n in t1.shape), indexing="ij")
    wx = origin[0] + ii * sp[2] * row[0] + jj * sp[1] * col[0]
    wy = origin[1] + ii * sp[2] * row[1] + jj * sp[1] * col[1]
    wz = origin[2] + kk * sp[0]
    dx, dy = wx - forigin[0], wy - forigin[1]
    coords = [
        (wz - fz[0]) / fsp[0],
        (dx * col[0] + dy * col[1]) / fsp[1],
        (dx * row[0] + dy * row[1]) / fsp[2],
    ]
    flair = ndi.map_coordinates(fl, coords, order=1, cval=0).astype(np.float32)
    del kk, jj, ii, wx, wy, wz, dx, dy, coords
    tumour, oedema, vent, head = brain_masks(t1, t1c, flair, sp)
    # The head's skin, from a 2 mm grid; the 2D slice: sagittal through the tumour, after contrast.
    f = 2
    shp = [n // f * f for n in t1.shape]
    # The skin only: everything above the background noise (about 20), holes filled, so the inner
    # boundaries (CSF) do not show through.
    skin = ndi.binary_fill_holes(ndi.binary_closing(t1 > 90, iterations=2)).astype(np.float32)
    skin = np.stack([ndi.binary_fill_holes(s) for s in skin]).astype(np.float32)
    small = (
        skin[: shp[0], : shp[1], : shp[2]]
        .reshape(shp[0] // f, f, shp[1] // f, f, shp[2] // f, f)
        .mean(axis=(1, 3, 5))
    )
    ci = int(np.argwhere(tumour)[:, 2].mean())
    cube = float(np.mean(sp))
    save(
        work / "brain.npz",
        context=small,
        context_spacing=cube * f,
        context_level=0.5,
        cube=cube,
        slice=t1c[:, :, ci],
        slice_spacing=cube,
        slice_x=ci * cube,
        window=tuple(float(v) for v in np.percentile(t1c[head], [1, 99.7])),
        structures={
            "oedema": (oedema, LABEL[3], 0.38, "auto"),
            "tumour": (tumour, LABEL[1], 1.0, "agent"),
            "ventricles": (vent, LABEL[2], 1.0, "reader"),
        },
    )


def save(path: Path, structures: dict, **fields) -> None:
    out = dict(fields)
    meta = []
    for n, (name, (mask, colour, opacity, beat)) in enumerate(structures.items()):
        out[f"m{n}"] = mask
        meta.append(dict(name=name, colour=colour, opacity=opacity, beat=beat))
    out["meta"] = json.dumps(meta)
    path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(path, **out)
    print(path, {m["name"]: int(out[f"m{n}"].sum()) for n, m in enumerate(meta)})


# --- Geometry ------------------------------------------------------------------------------------


def image(array: np.ndarray, spacing: float) -> vtk.vtkImageData:
    im = vtk.vtkImageData()
    im.SetDimensions(array.shape[2], array.shape[1], array.shape[0])
    im.SetSpacing(spacing, spacing, spacing)
    im.GetPointData().SetScalars(
        ns.numpy_to_vtk(np.ascontiguousarray(array, np.float32).ravel(), deep=True)
    )
    return im


def context_surface(volume: np.ndarray, spacing: float, level: float) -> vtk.vtkPolyData:
    """The scan's own surface (bone in the CBCT, skin in the MRI): its large pieces (at least a
    twentieth of the largest), smoothed."""
    field = ndi.gaussian_filter(volume, 0.8)
    lab, _ = ndi.label(field >= level)
    sizes = np.bincount(lab.ravel())[1:]
    keep = np.isin(lab, np.flatnonzero(sizes >= sizes.max() / 20) + 1)
    near = ndi.binary_dilation(keep, iterations=2)
    field = np.where(near, field, min(float(field.min()), level - 1)).astype(np.float32)
    fe = vtk.vtkFlyingEdges3D()
    fe.SetInputData(image(field, spacing))
    fe.SetValue(0, level)
    fe.Update()
    sm = vtk.vtkWindowedSincPolyDataFilter()
    sm.SetInputData(fe.GetOutput())
    sm.SetNumberOfIterations(20)
    sm.SetPassBand(0.05)
    sm.NonManifoldSmoothingOn()
    sm.NormalizeCoordinatesOn()
    sm.Update()
    nr = vtk.vtkPolyDataNormals()
    nr.SetInputData(sm.GetOutput())
    nr.SplittingOff()
    nr.Update()
    return nr.GetOutput()


CORNERS = {
    0: [(0, 0, 0), (0, 1, 0), (0, 1, 1), (0, 0, 1)],
    1: [(0, 0, 0), (0, 0, 1), (1, 0, 1), (1, 0, 0)],
    2: [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)],
}


def faces(cells: np.ndarray, origin: np.ndarray, cube: float) -> vtk.vtkPolyData | None:
    """Every face between a cell in `cells` (a [k, j, i] crop at `origin`) and one outside it."""
    if not cells.any():
        return None
    m = np.pad(cells, 1)
    pts, normals = [], []
    for arr_axis, world_axis in ((2, 0), (1, 1), (0, 2)):
        for side in (-1, 1):
            k, j, i = np.nonzero(m & ~np.roll(m, -side, axis=arr_axis))
            base = np.stack([i - 1, j - 1, k - 1], axis=1).astype(np.float64)
            if side == 1:
                base[:, world_axis] += 1
            c = np.array(CORNERS[world_axis], np.float64)
            if side == -1:
                c = c[::-1]
            quad = (base[:, None, :] + c[None] + origin[None, None, ::-1] - 0.5) * cube
            pts.append(quad.reshape(-1, 3))
            nrm = np.zeros(3)
            nrm[world_axis] = side
            normals.append(np.repeat(nrm[None], len(k), axis=0))
    pts = np.concatenate(pts)
    nq = len(pts) // 4
    poly = vtk.vtkPolyData()
    p = vtk.vtkPoints()
    p.SetData(ns.numpy_to_vtk(pts, deep=True))
    poly.SetPoints(p)
    conn = np.hstack([np.full((nq, 1), 4), np.arange(nq * 4).reshape(nq, 4)]).astype(np.int64)
    cells_ = vtk.vtkCellArray()
    cells_.SetCells(nq, ns.numpy_to_vtkIdTypeArray(conn.ravel(), deep=True))
    poly.SetPolys(cells_)
    poly.GetCellData().SetNormals(ns.numpy_to_vtk(np.concatenate(normals), deep=True))
    return poly


class Structure:
    """One mask on its cube grid, cropped to its box, with the time each cell appears."""

    def __init__(self, mask, meta, cube):
        self.name, self.colour = meta["name"], meta["colour"]
        self.opacity, self.beat = meta["opacity"], meta["beat"]
        lo = np.argwhere(mask).min(axis=0)
        hi = np.argwhere(mask).max(axis=0) + 1
        self.origin = lo
        self.cells = mask[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]]
        self.cube = cube
        self.order = np.full(self.cells.shape, np.inf, np.float32)
        self.span = (0.0, 0.0)
        self.seeds: list[np.ndarray] = []

    def world(self, cell) -> np.ndarray:
        k, j, i = np.asarray(cell, float) + self.origin
        return np.array([i, j, k]) * self.cube

    def centre_cell(self) -> np.ndarray:
        """The cell of the mask nearest its centroid."""
        idx = np.argwhere(self.cells)
        return idx[np.argmin(((idx - idx.mean(axis=0)) ** 2).sum(axis=1))]

    def grow_from(self, seeds: list[np.ndarray], start: float, end: float) -> None:
        """Cells appear between `start` and `end`, in order of their distance from the seeds."""
        self.seeds = seeds
        far = np.ones(self.cells.shape, bool)
        for s in seeds:
            far[tuple(s)] = False
        d = ndi.distance_transform_edt(far)
        d = d[self.cells]
        frac = d / max(float(d.max()), 1e-6)
        # Ease out: fast at first, slow at the edges, so the front settles.
        self.order[self.cells] = start + (end - start) * (1 - (1 - frac) ** 1.6)
        self.span = (start, end)

    def at(self, t: float) -> vtk.vtkPolyData | None:
        return faces(self.cells & (self.order <= t), self.origin, self.cube)


# --- Rendering -----------------------------------------------------------------------------------


def window(width: int, height: int):
    rw = vtk.vtkRenderWindow()
    rw.SetOffScreenRendering(1)
    rw.SetSize(width, height)
    rw.SetMultiSamples(0)
    ren = vtk.vtkRenderer()
    ren.SetBackground(0, 0, 0)
    ren.SetUseDepthPeeling(1)
    ren.SetMaximumNumberOfPeels(12)
    ren.SetOcclusionRatio(0.0)
    rw.AddRenderer(ren)
    ren.RemoveAllLights()
    kit = vtk.vtkLightKit()
    kit.SetKeyLightIntensity(0.95)
    kit.SetKeyToFillRatio(2.6)
    kit.SetKeyToHeadRatio(3.2)
    kit.SetKeyToBackRatio(2.4)
    kit.SetKeyLightElevation(48)
    kit.SetKeyLightAzimuth(18)
    kit.AddLightsToRenderer(ren)
    return rw, ren


def ease(u: float) -> float:
    u = min(1.0, max(0.0, u))
    return u * u * (3 - 2 * u)


class Scene:
    def __init__(self, name: str, work: Path, width: int, height: int):
        self.name = name
        d = np.load(work / f"{name}.npz", allow_pickle=False)
        meta = json.loads(str(d["meta"]))
        self.cube = float(d["cube"])
        self.structures = [Structure(d[f"m{n}"], m, self.cube) for n, m in enumerate(meta)]
        self.storyboard()
        self.rw, self.ren = window(width, height)
        self.width, self.height = width, height
        # The context surface: dim and translucent, so the masks read inside it.
        surf = context_surface(d["context"], float(d["context_spacing"]), float(d["context_level"]))
        self.context = self.actor(surf, (0.62, 0.61, 0.58), 0.0)
        self.context.GetProperty().SetSpecular(0.1)
        b = surf.GetBounds()
        self.centre = np.array([(b[0] + b[1]) / 2, (b[2] + b[3]) / 2, (b[4] + b[5]) / 2])
        self.extent = np.array([b[1] - b[0], b[3] - b[2], b[5] - b[4]])
        self.slice = self.slice_actor(d)
        self.ren.AddActor(self.context)
        self.ren.AddActor(self.slice)
        self.mask_actors = {}

    def storyboard(self) -> None:
        by = {b: [s for s in self.structures if s.beat == b] for b in ("auto", "agent", "reader")}
        # Automatic: every structure at once, each from its own centre.
        for s in by["auto"]:
            s.grow_from([s.centre_cell()], *AUTO)
        # The agent: its structures one after the other, each from its centre.
        n = len(by["agent"])
        step = (AGENT[1] - AGENT[0]) / max(n, 1)
        for k, s in enumerate(by["agent"]):
            s.grow_from([s.centre_cell()], AGENT[0] + k * step + 0.35, AGENT[0] + (k + 1) * step)
        # The reader: one click per structure (or two clicks on one), each growing from the click.
        clicks = []
        if len(by["reader"]) == 1:
            s = by["reader"][0]
            idx = np.argwhere(s.cells)
            # Two clicks: the mask's two halves along its longest axis.
            ax = int(np.argmax(idx.max(axis=0) - idx.min(axis=0)))
            mid = np.median(idx[:, ax])
            halves = [idx[idx[:, ax] >= mid], idx[idx[:, ax] < mid]]
            seeds = [h[np.argmin(((h - h.mean(axis=0)) ** 2).sum(axis=1))] for h in halves]
            mid_t = (READER[0] + READER[1]) / 2
            s.grow_from(seeds, READER[0] + 0.5, READER[1])
            clicks = [(seeds[0], s, READER[0] + 0.5), (seeds[1], s, mid_t)]
            # The second click's half grows from its own time.
            far = np.ones(s.cells.shape, bool)
            far[tuple(seeds[1])] = False
            d2 = ndi.distance_transform_edt(far)
            far[tuple(seeds[1])] = True
            far[tuple(seeds[0])] = False
            d1 = ndi.distance_transform_edt(far)
            second = (d2 < d1) & s.cells
            for sel, t0 in ((~second & s.cells, READER[0] + 0.5), (second, mid_t + 0.1)):
                d = np.where(second, d2, d1)[sel]
                frac = d / max(float(d.max()), 1e-6)
                s.order[sel] = t0 + (READER[1] - 0.3 - t0) * (1 - (1 - frac) ** 1.6)
        else:
            step = (READER[1] - READER[0]) / len(by["reader"])
            for k, s in enumerate(by["reader"]):
                t0 = READER[0] + k * step + 0.5
                seed = s.centre_cell()
                s.grow_from([seed], t0, READER[0] + (k + 1) * step)
                clicks.append((seed, s, t0))
        self.clicks = clicks

    def actor(self, poly, colour, opacity) -> vtk.vtkActor:
        mapper = vtk.vtkPolyDataMapper()
        mapper.SetInputData(poly)
        mapper.ScalarVisibilityOff()
        a = vtk.vtkActor()
        a.SetMapper(mapper)
        p = a.GetProperty()
        p.SetColor(*colour)
        p.SetOpacity(opacity)
        p.SetSpecular(0.15)
        p.SetSpecularPower(20)
        return a

    def slice_actor(self, d) -> vtk.vtkActor:
        sl = np.asarray(d["slice"], np.float32)  # [k, j]
        lo, hi = (float(v) for v in d["window"])
        grey = (np.clip((sl - lo) / (hi - lo), 0, 1) * 255).astype(np.uint8)
        tex_img = vtk.vtkImageData()
        tex_img.SetDimensions(grey.shape[1], grey.shape[0], 1)
        tex_img.GetPointData().SetScalars(
            ns.numpy_to_vtk(np.ascontiguousarray(grey).ravel(), deep=True)
        )
        tex = vtk.vtkTexture()
        tex.SetInputData(tex_img)
        tex.InterpolateOn()
        sp = float(d["slice_spacing"])
        x = float(d["slice_x"])
        plane = vtk.vtkPlaneSource()
        plane.SetOrigin(x, 0, 0)
        plane.SetPoint1(x, grey.shape[1] * sp, 0)  # texture u: j, posterior
        plane.SetPoint2(x, 0, grey.shape[0] * sp)  # texture v: k, head
        mapper = vtk.vtkPolyDataMapper()
        mapper.SetInputConnection(plane.GetOutputPort())
        a = vtk.vtkActor()
        a.SetMapper(mapper)
        a.SetTexture(tex)
        a.GetProperty().LightingOff()
        self.slice_size = (grey.shape[1] * sp, grey.shape[0] * sp)
        return a

    def camera(self, t: float) -> float:
        """Place the camera for time t; returns the azimuth. Azimuth 0 looks from the patient's
        left, so the face points toward the frame's left; it turns toward the front."""
        u = ease((t - SLICE_END) / (END - SLICE_END))
        az = TURN * u
        a, e = math.radians(az), math.radians(ELEVATION * ease((t - SLICE_END) / 3))
        # From +x (patient's left) toward -y (anterior).
        d = np.array([math.cos(a) * math.cos(e), -math.sin(a) * math.cos(e), math.sin(e)])
        view_angle = 18.0
        # The page covers a narrower box with the frame and fades its left part under the text:
        # the subject fits the clear part, about 0.6 of the frame wide, centred at 0.6 of the width.
        height = max(self.extent[2] * 1.3, max(self.extent[0], self.extent[1]) * 1.1)
        dist = (height / 2) / math.tan(math.radians(view_angle / 2))
        right = np.array([math.sin(a), math.cos(a), 0.0])  # the screen's right, in the world
        focal = self.centre - right * 0.15 * height
        cam = self.ren.GetActiveCamera()
        cam.SetViewAngle(view_angle)
        cam.SetFocalPoint(*focal)
        cam.SetPosition(*(focal + dist * d))
        cam.SetViewUp(0, 0, 1)
        cam.OrthogonalizeViewUp()
        self.ren.ResetCameraClippingRange()
        return az

    def project(self, world) -> list[float] | None:
        self.ren.SetWorldPoint(*world, 1.0)
        self.ren.WorldToDisplay()
        x, y, _ = self.ren.GetDisplayPoint()
        u, v = x / self.width, 1 - y / self.height
        return [round(u, 4), round(v, 4)] if 0 <= u <= 1 and 0 <= v <= 1 else None

    def state(self, t: float) -> None:
        # The slice alone, then the volume fades in around it while the slice fades out.
        dev = ease((t - SLICE_END) / (DEVELOP_END - SLICE_END))
        self.context.GetProperty().SetOpacity(0.32 * dev)
        self.slice.GetProperty().SetOpacity(1.0 - 0.85 * dev if t < DEVELOP_END + 1.5 else 0.0)
        self.slice.SetVisibility(t < DEVELOP_END + 1.5)
        for s in self.structures:
            if t < s.span[0]:
                continue
            poly = s.at(t)
            old = self.mask_actors.pop(s.name, None)
            if old is not None:
                self.ren.RemoveActor(old)
            if poly is None:
                continue
            a = self.actor(poly, rgb(s.colour), s.opacity)
            a.GetProperty().SetInterpolationToFlat()
            if s.opacity < 1:
                a.GetProperty().BackfaceCullingOn()
            self.ren.AddActor(a)
            self.mask_actors[s.name] = a

    def pointer(self, t: float) -> tuple[list[float] | None, str | None, bool]:
        """Where the agent's or the reader's pointer is, who it is, and whether it clicks now."""
        agents = [s for s in self.structures if s.beat == "agent"]
        if AGENT[0] <= t <= AGENT[1] + 0.3:
            for s in agents:
                if t <= s.span[1] + 0.1:
                    return self.project(s.world(s.seeds[0])), "agent", False
            return self.project(agents[-1].world(agents[-1].seeds[0])), "agent", False
        if READER[0] <= t <= READER[1] + 0.3:
            shown = None
            for seed, s, t0 in self.clicks:
                if t >= t0 - 0.5:
                    shown = (seed, s, t0)
            if shown is None:
                return None, None, False
            seed, s, t0 = shown
            return self.project(s.world(seed)), "reader", abs(t - t0) < 0.3
        return None, None, False

    def render(self, t: float, path: Path, size: tuple[int, int], ssaa: int) -> None:
        self.state(t)
        self.camera(t)
        self.rw.Render()
        grab = vtk.vtkWindowToImageFilter()
        grab.SetInput(self.rw)
        grab.SetInputBufferTypeToRGB()
        grab.ReadFrontBufferOff()
        grab.Update()
        out = grab.GetOutput()
        w, h, _ = out.GetDimensions()
        arr = ns.vtk_to_numpy(out.GetPointData().GetScalars()).reshape(h, w, 3)[::-1]
        Image.fromarray(arr).resize(size, Image.LANCZOS).save(path)


def run(name: str, work: Path, test: int | None) -> None:
    out = work / name
    out.mkdir(parents=True, exist_ok=True)
    w, h = SIZE
    scene = Scene(name, work, w * SSAA, h * SSAA)
    frames = round(END * FPS)
    track = []
    todo = range(frames) if test is None else range(0, frames, max(1, frames // test))
    for f in todo:
        t = f / FPS
        scene.render(t, out / f"f-{f:03d}.png", SIZE, SSAA)
        point, who, click = scene.pointer(t)
        track.append([point, who, click])
        print(f"{name} {f}/{frames}", flush=True)
    if test is None:
        (out / "track.json").write_text(
            json.dumps({"fps": FPS, "frames": frames, "pointer": track}, separators=(",", ":"))
        )
    still = Scene(name, work, STILL[0] * SSAA, STILL[1] * SSAA)
    still.render(END, out / f"final-{name}.png", STILL, SSAA)


def poster(work: Path) -> None:
    scene = Scene("maxillo", work, STILL[0] * SSAA, STILL[1] * SSAA)
    scene.render(0.0, work / "poster.png", STILL, SSAA)


def index(out: Path) -> None:
    scenes = []
    for name in ("maxillo", "brain"):
        en, it = TITLES[name]
        scenes.append(
            dict(
                token=name,
                title={"en": en, "it": it},
                duration=END,
                captions=[dict(t=t, en=e, it=i) for t, e, i in CAPTIONS[name]],
            )
        )
    (out / "scenes.json").write_text(
        json.dumps({"scenes": scenes}, indent=1, ensure_ascii=False) + "\n"
    )


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["prep", "run", "poster", "index"])
    ap.add_argument("args", nargs="+")
    ap.add_argument("--test", type=int)
    o = ap.parse_args()
    if o.what == "prep":
        (prep_maxillo if o.args[0] == "maxillo" else prep_brain)(Path(o.args[1]))
    elif o.what == "run":
        run(o.args[0], Path(o.args[1]), o.test)
    elif o.what == "poster":
        poster(Path(o.args[0]))
    else:
        index(Path(o.args[0]))


if __name__ == "__main__":
    main()
