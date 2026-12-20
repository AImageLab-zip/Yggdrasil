"""The real data of the hero renderings, and the geometry derived from it (cached as .vtp files).

The CT is HCC-TACE-Seg case HCC_054 (TCIA, CC BY 4.0); the masks are the final masks the agent
committed in its run on that case (Claude Haiku 5.5, `ygg.agent-replay@1`). The replay is read with
the replay tooling's own loader (`../replays/common.py`).

World coordinates are the scan's voxel grid in millimetres, in the file's own axes: x = column i
(toward the patient's left), y = row j (toward the posterior), z = slice k (toward the head).
"""

import os
import sys
from base64 import b64decode
from pathlib import Path

import nibabel as nib
import numpy as np
import vtk
from scipy import ndimage as ndi
from vtk.util import numpy_support as ns

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "replays"))
from common import LABELS, load_replay, require

# The study's work folder (not in the repository): `data/` and `cases/HCC_054/` (README.md).
WORK = Path(os.environ.get("YGG_REPLAY_WORK", "work")).expanduser()
REPLAY = "cases/HCC_054/agent-replay-liver-haiku-01a1ccbc-aff3.json.gz"
VOLUME = "data/HCC_054_0000.nii.gz"
CACHE = Path(
    os.environ.get("YGG_RENDER3D_CACHE", Path.home() / ".cache" / "ygg-render3d")
).expanduser()

AIR = -1024.0  # the scanner's padding outside the field of view (-2048) is set to air
BONE_HU = 250.0  # bone iso-surface
# The scan has positive oral contrast: the stomach and bowel are as dense as bone at 250 HU. A
# connected piece (26-connected) of the >= 250 HU region is kept as bone only if its 95th percentile
# is >= BONE_P95 HU (here the contrast-filled pieces reach at most 400 HU, the bony ones 450 and
# more) and it has at least BONE_MIN_VOXELS voxels.
BONE_P95 = 450.0
BONE_MIN_VOXELS = 100
# Surface extraction and smoothing (VTK FlyingEdges3D, then WindowedSincPolyDataFilter). The mask
# smoothing is 3D Slicer's default for segmentations (smoothing factor 0.5: pass band 10^-2).
MASK_LEVEL = 0.5
# Before extraction the binary mask is blurred by a Gaussian of these sigmas (mm, along z, y, x):
# one slice thickness along z, one pixel in-plane, so the 2.5 mm slices do not show as terraces.
MASK_SIGMA_MM = (2.5, 0.78125, 0.78125)
SMOOTH = {"mask": (20, 0.01), "bone": (20, 0.05)}  # (iterations, pass band)
COLOURS = {"liver": LABELS[0], "tumour": LABELS[1], "portal-vein": LABELS[2]}


def mask_volume(mask: dict, shape: tuple[int, int, int]) -> np.ndarray:
    """A committed mask as a whole [axis0, axis1, axis2] bool volume (as `mask_plane` reads it)."""
    out = np.zeros(shape, bool)
    (l0, h0), (l1, h1), (l2, h2) = mask["bbox"]
    n = (h0 - l0) * (h1 - l1) * (h2 - l2)
    bits = np.unpackbits(np.frombuffer(b64decode(mask["bits"]), np.uint8), count=n)
    out[l0:h0, l1:h1, l2:h2] = bits.reshape(h0 - l0, h1 - l1, h2 - l2).astype(bool)
    return out


class Case:
    def __init__(self, work: Path = WORK):
        self.replay = load_replay(work / REPLAY)
        img = nib.load(work / VOLUME)
        self.spacing = tuple(float(s) for s in img.header.get_zooms())  # (x, y, z) mm
        # The agent's array is the file's [i, j, k] array transposed to [k, j, i].
        ct = np.asarray(img.dataobj).transpose(2, 1, 0).astype(np.float32)
        require(list(ct.shape) == self.replay["grid"]["shape"], "the CT is not the replay's grid")
        ct[ct < AIR] = AIR
        self.ct = ct
        steps = self.replay["steps"]
        names = {i: o["name"] for i, o in enumerate(self.replay["objects"])}
        last = {}
        for n, step in enumerate(steps):
            if step["kind"] == "commit":
                last[step["object"]] = n
        # (step number as the replay counts it, from 1; name; mask), in the order of their commits.
        self.commits = [
            (n + 1, names[o], mask_volume(steps[n]["mask"], ct.shape))
            for o, n in sorted(last.items(), key=lambda kv: kv[1])
        ]

    def image(self, array: np.ndarray, pad: int = 0, fill: float = 0) -> vtk.vtkImageData:
        """A [k, j, i] array as vtkImageData (x fastest), optionally padded by `pad` voxels."""
        if pad:
            array = np.pad(array, pad, constant_values=fill)
        im = vtk.vtkImageData()
        im.SetDimensions(array.shape[2], array.shape[1], array.shape[0])
        im.SetSpacing(*self.spacing)
        im.SetOrigin(*(-pad * s for s in self.spacing))
        im.GetPointData().SetScalars(
            ns.numpy_to_vtk(np.ascontiguousarray(array).ravel(), deep=True)
        )
        return im

    @property
    def centre(self) -> np.ndarray:
        k, j, i = self.ct.shape
        return (
            np.array(
                [(i - 1) * self.spacing[0], (j - 1) * self.spacing[1], (k - 1) * self.spacing[2]]
            )
            / 2
        )


def smooth(poly: vtk.vtkPolyData, iterations: int, passband: float) -> vtk.vtkPolyData:
    f = vtk.vtkWindowedSincPolyDataFilter()
    f.SetInputData(poly)
    f.SetNumberOfIterations(iterations)
    f.SetPassBand(passband)
    f.BoundarySmoothingOff()
    f.FeatureEdgeSmoothingOff()
    f.NonManifoldSmoothingOn()
    f.NormalizeCoordinatesOn()
    f.Update()
    n = vtk.vtkPolyDataNormals()
    n.SetInputData(f.GetOutput())
    n.SetFeatureAngle(80)
    n.SplittingOff()
    n.ConsistencyOn()
    n.AutoOrientNormalsOff()
    n.Update()
    return n.GetOutput()


def iso(image: vtk.vtkImageData, level: float) -> vtk.vtkPolyData:
    fe = vtk.vtkFlyingEdges3D()
    fe.SetInputData(image)
    fe.SetValue(0, level)
    fe.ComputeNormalsOff()
    fe.Update()
    return fe.GetOutput()


def _cached(name: str, build) -> vtk.vtkPolyData:
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / f"{name}.vtp"
    if not path.exists():
        w = vtk.vtkXMLPolyDataWriter()
        w.SetFileName(str(path))
        w.SetInputData(build())
        w.SetDataModeToBinary()
        w.Write()
    r = vtk.vtkXMLPolyDataReader()
    r.SetFileName(str(path))
    r.Update()
    return r.GetOutput()


def mask_surface(case: Case, name: str) -> vtk.vtkPolyData:
    mask = next(m for _, n, m in case.commits if n == name)

    def build():
        field = mask.astype(np.float32)
        if MASK_SIGMA_MM:
            sigma = [s / d for s, d in zip(MASK_SIGMA_MM, case.spacing[::-1], strict=False)]
            field = ndi.gaussian_filter(np.pad(field, 4), sigma)[4:-4, 4:-4, 4:-4]
        poly = iso(case.image(field, pad=2), MASK_LEVEL)
        return smooth(poly, *SMOOTH["mask"])

    tag = "-".join(f"{v:g}" for v in (*SMOOTH["mask"], *MASK_SIGMA_MM))
    return _cached(f"mask-{name}-{tag}", build)


def bone_pieces(case: Case) -> np.ndarray:
    """The voxels of the bone: the >= BONE_HU pieces that pass the density and size rule."""
    lab, n = ndi.label(case.ct >= BONE_HU, structure=np.ones((3, 3, 3)))
    sizes = np.bincount(lab.ravel())[1:]
    p95 = ndi.labeled_comprehension(
        case.ct, lab, np.arange(1, n + 1), lambda v: np.percentile(v, 95), float, 0
    )
    keep = np.flatnonzero((p95 >= BONE_P95) & (sizes >= BONE_MIN_VOXELS)) + 1
    print(
        f"bone: {n} pieces >= {BONE_HU:.0f} HU, kept {len(keep)}:",
        sorted(sizes[keep - 1].tolist(), reverse=True),
    )
    return np.isin(lab, keep)


def bone_surface(case: Case) -> vtk.vtkPolyData:
    def build():
        # The iso-surface of the CT itself, around the kept pieces only (one voxel of margin).
        near = ndi.binary_dilation(bone_pieces(case), structure=np.ones((3, 3, 3)))
        ct = np.where(near, case.ct, AIR).astype(np.float32)
        return smooth(iso(case.image(ct, pad=1, fill=AIR), BONE_HU), *SMOOTH["bone"])

    return _cached(
        f"bone-{BONE_HU:.0f}-{BONE_P95:.0f}-{BONE_MIN_VOXELS}-{SMOOTH['bone'][0]}-{SMOOTH['bone'][1]}",
        build,
    )


def blocks(mask: np.ndarray, block: tuple[int, int, int]) -> np.ndarray:
    """The mask on a coarser grid aligned with the scan's: a block of (k, j, i) voxels is in the
    mask when at least half of its voxels are."""
    bk, bj, bi = block
    nk, nj, ni = (-(-n // b) * b for n, b in zip(mask.shape, block, strict=False))
    m = np.zeros((nk, nj, ni), np.float32)
    m[: mask.shape[0], : mask.shape[1], : mask.shape[2]] = mask
    share = m.reshape(nk // bk, bk, nj // bj, bj, ni // bi, bi).mean(axis=(1, 3, 5))
    return share >= 0.5


def voxel_faces(case: Case, name: str, block: tuple[int, int, int] = (1, 1, 1)) -> vtk.vtkPolyData:
    """The mask's own voxels (or blocks of voxels of the scan's grid) as boxes: every face between a
    cell in the mask and one outside it, one quad per cell face, with its own (flat) normal."""
    mask = next(m for _, n, m in case.commits if n == name)
    if block != (1, 1, 1):
        mask = blocks(mask, block)
    m = np.pad(mask, 1)
    sx, sy, sz = case.spacing
    pts, quads, normals = [], [], []
    # For each axis (array axis a -> world axis), faces toward -1 and +1.
    corner = {  # unit square corners in the plane of the face, per world axis of the normal
        0: [(0, 0, 0), (0, 1, 0), (0, 1, 1), (0, 0, 1)],
        1: [(0, 0, 0), (0, 0, 1), (1, 0, 1), (1, 0, 0)],
        2: [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)],
    }
    for arr_axis, world_axis in ((2, 0), (1, 1), (0, 2)):
        for side in (-1, 1):
            nb = np.roll(m, -side, axis=arr_axis)
            k, j, i = np.nonzero(m & ~nb)
            base = np.stack([i - 1, j - 1, k - 1], axis=1).astype(np.float64)
            if side == 1:
                base[:, world_axis] += 1
            c = np.array(corner[world_axis], np.float64)
            if side == -1:
                c = c[::-1]
            quad = base[:, None, :] + c[None, :, :]  # (n, 4, 3) in voxel units
            quad = (quad * np.array(block[::-1]) - 0.5) * np.array(
                [sx, sy, sz]
            )  # voxel centres on the grid
            pts.append(quad.reshape(-1, 3))
            nrm = np.zeros(3)
            nrm[world_axis] = side
            normals.append(np.repeat(nrm[None], len(k), axis=0))
            quads.append(len(k))
    pts = np.concatenate(pts)
    nq = sum(quads)
    poly = vtk.vtkPolyData()
    p = vtk.vtkPoints()
    p.SetData(ns.numpy_to_vtk(pts, deep=True))
    poly.SetPoints(p)
    conn = np.hstack([np.full((nq, 1), 4), np.arange(nq * 4).reshape(nq, 4)]).astype(np.int64)
    cells = vtk.vtkCellArray()
    cells.SetCells(nq, ns.numpy_to_vtkIdTypeArray(conn.ravel(), deep=True))
    poly.SetPolys(cells)
    poly.GetCellData().SetNormals(ns.numpy_to_vtk(np.concatenate(normals), deep=True))
    return poly
