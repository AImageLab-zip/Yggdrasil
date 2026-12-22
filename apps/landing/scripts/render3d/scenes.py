"""The landing hero's five scenes: a public scan opens as one slice in a viewer, its anatomy grows
out of the slice in 3D, and its reference labels fill in, structure by structure.

    python -I scenes.py prep <scene> <work dir>      # surfaces and volumes, cached
    python -I scenes.py run <scene> <work dir> [--square] [--sheet 0,2,5]
    python -I scenes.py index <out dir>              # scenes.json: lengths, titles, captions

<scene>: maxillo, brain, spine, arteries or abdomen. `run` writes into <work dir>/<scene>/ the
frames (f-000.png ...), the first and last as stills, and track.json (the pointer per frame); with
--sheet, the frames at the given seconds on one contact sheet instead. `render_scenes.sh` runs
everything and encodes it.

Two framings of the same scene: 6:5, which narrower windows show up to their edge, and with
--square (into <work dir>/<scene>-square/) 1:1, for windows wider than the page, where the picture
ends at the page's margin: there the camera keeps its angles, and steps back or in until the
scene's subject (`SUBJECT`) is whole in the frame.

What is real: the scans and every label. All labels are the datasets' own reference labels, used as
published; none was made for this page. What is staged: who draws which label (the automatic step,
the agent and the reader's click are a storyboard, not runs), the order, the pace and the camera.

Inputs, never in the repository: YGG_TF3 (the ToothFairy3 folder) and YGG_HERO_DATA (the four other
cases; README.md says which files). They are read as data, one render at a time.
"""

import argparse
import json
import os
import pickle
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I leaves the script's folder out

import nibabel as nib
import numpy as np
from PIL import Image
from scipy import ndimage as ndi
from scipy.spatial import cKDTree
from stage3d import (
    Beat,
    Grid,
    Part,
    Spec,
    Stage,
    at_vertices,
    fitted,
    occlusion,
    rgb,
    spread,
    surface,
)

FPS = 24
SIZE = (1200, 1000)
STILL = (1440, 1200)
SQUARE = (1080, 1080)
SQUARE_STILL = (1280, 1280)
SSAA = 2
TF3 = Path(os.environ.get("YGG_TF3", "/terra/datasets/ToothFairy3"))
DATA = Path(os.environ.get("YGG_HERO_DATA", "/terra/lborghi-hero"))
SCENES = ("maxillo", "brain", "spine", "arteries", "abdomen")

# The storyboard, in seconds, the same for every scene.
FAR = (1.3, 3.1)  # the anatomy grows away from the slice, behind it
NEAR = (2.5, 4.3)  # then toward the viewer, the slice travelling with it
AUTO = (4.3, 7.3)  # the automatic segmentation
AGENT = (7.6, 8.9)  # one step by an agent
READER = (9.6, 10.4)  # a reader's click, and what it brings
END = 11.6

CAPTIONS = {
    "maxillo": (
        ("Maxillofacial CBCT", "CBCT maxillo-facciale"),
        ("CBCT", "CBCT"),
        ("A dental cone-beam CT, one slice.", "Una CBCT dentale, una sezione."),
        ("Automatic segmentation: 32 teeth.", "Segmentazione automatica: 32 denti."),
        ("An agent traces the nerve canals.", "Un agente traccia i canali dei nervi."),
        ("A reader clicks: the lower jaw.", "Un lettore clicca: la mandibola."),
    ),
    "brain": (
        ("Brain MRI", "RM cerebrale"),
        ("Brain MRI", "RM cerebrale"),
        ("A brain MRI, one slice.", "Una RM cerebrale, una sezione."),
        ("Automatic segmentation: the cortex.", "Segmentazione automatica: la corteccia."),
        ("An agent finds what lies inside.", "Un agente trova ciò che sta all'interno."),
        ("A reader clicks: the hippocampus.", "Un lettore clicca: l'ippocampo."),
    ),
    "spine": (
        ("Spine CT", "TC della colonna"),
        ("Spine CT", "TC colonna"),
        ("A spine CT, one slice.", "Una TC della colonna, una sezione."),
        ("Automatic segmentation: vertebrae.", "Segmentazione automatica: vertebre."),
        ("An agent spots an extra one, T13.", "Un agente nota una vertebra in più, T13."),
        ("A reader clicks: L5.", "Un lettore clicca: L5."),
    ),
    "arteries": (
        ("Brain arteries, MR angiography", "Arterie cerebrali, angio-RM"),
        ("Angiography", "Angiografia"),
        ("An MR angiography, one slice.", "Un'angio-RM, una sezione."),
        ("Automatic segmentation: arteries.", "Segmentazione automatica: arterie."),
        ("An agent adds the posterior ones.", "Un agente aggiunge le posteriori."),
        ("A reader clicks: the basilar artery.", "Un lettore clicca: l'arteria basilare."),
    ),
    "abdomen": (
        ("Abdominal CT", "TC dell'addome"),
        ("Abdomen CT", "TC addome"),
        ("An abdominal CT, one slice.", "Una TC dell'addome, una sezione."),
        ("Automatic segmentation: organs.", "Segmentazione automatica: organi."),
        ("An agent follows the vessels.", "Un agente segue i vasi."),
        ("A reader clicks: the pancreas.", "Un lettore clicca: il pancreas."),
    ),
}
# What the square framing keeps whole, by the parts' names: while the slice shows, then in 3D; and
# the share of the frame it fills.
SUBJECT = {
    "maxillo": (("bone",), ("glass", "tooth"), 0.93),
    "brain": (("",), ("",), 0.93),
    "spine": (("v",), ("v",), 0.93),
    "arteries": (("brain",), ("ica", "mca", "aca", "pca", "ba"), 0.8),
    "abdomen": (
        ("liver", "spleen", "kidney", "stomach"),
        ("liver", "spleen", "kidney", "stomach", "duodenum"),
        0.93,
    ),
}
IN_3D = ("The same scan, in 3D.", "La stessa scansione, in 3D.")


# --- Reading --------------------------------------------------------------------------------------


def read(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """A NIfTI file as [z, y, x] in LPS (x to the patient's left), with its spacing (z, y, x)."""
    im = nib.as_closest_canonical(nib.load(path))
    a = np.asarray(im.dataobj)[::-1, ::-1, :].transpose(2, 1, 0)
    return a, np.array(im.header.get_zooms()[:3][::-1], float)


def box(mask: np.ndarray, pad) -> tuple[slice, ...]:
    idx = np.argwhere(mask)
    lo = np.maximum(idx.min(0) - pad, 0)
    hi = np.minimum(idx.max(0) + 1 + np.asarray(pad), mask.shape)
    return tuple(slice(int(a), int(b)) for a, b in zip(lo, hi, strict=True))


def crop(grid: Grid, s: tuple[slice, ...]) -> Grid:
    return Grid(grid.spacing, grid.origin + np.array([x.start or 0 for x in s]) * grid.spacing)


def grey(a: np.ndarray, lo: float, hi: float, gamma: float = 1.0) -> np.ndarray:
    return (np.clip((a.astype(np.float32) - lo) / (hi - lo), 0, 1) ** gamma * 255).astype(np.uint8)


def coarse(mask: np.ndarray, grid: Grid, step: float) -> tuple[np.ndarray, Grid]:
    """A mask's share of matter on a coarser grid, for the light."""
    shape = np.maximum(np.round(np.array(mask.shape) * grid.spacing / step).astype(int), 1)
    zoom = shape / np.array(mask.shape)
    f = np.maximum(np.round(1 / zoom).astype(int), 1)
    a = ndi.uniform_filter(mask.astype(np.float32), f)
    a = ndi.zoom(a, zoom, order=1, grid_mode=True, mode="nearest")
    sp = grid.spacing / zoom
    return a, Grid(sp, grid.origin - grid.spacing / 2 + sp / 2)


def centre(mask: np.ndarray) -> np.ndarray:
    idx = np.argwhere(mask)
    return idx[np.argmin(((idx - idx.mean(0)) ** 2).sum(1))]


class Builder:
    """Makes parts from masks on one grid, lit by everything solid in the scene."""

    def __init__(
        self, grid: Grid, solid: np.ndarray, neutral: str, step: float = 1.2, reach=(1.5, 3, 6, 12)
    ):
        self.grid, self.neutral, self.reach = grid, neutral, reach
        self.light, self.light_grid = coarse(solid, grid, step)

    def part(self, name, mask, colour, span, *, seed=None, mesh=None, **kw) -> Part:
        """`mask` with its colour arriving over `span`, from `seed` (a cell; its centre if None)."""
        look = {
            k: kw.pop(k)
            for k in ("step", "sigma", "level", "iterations", "band", "pieces")
            if k in kw
        }
        s = box(mask, 6)
        small, g = mask[s], crop(self.grid, s)
        mesh = mesh or surface(small, g, **look)
        n = len(mesh.points)
        if span is None:
            when = np.full(n, np.inf, np.float32)
        else:
            at = centre(small) if seed is None else np.asarray(seed) - [x.start for x in s]
            u = at_vertices(spread(small, at), mesh, g)
            when = (span[0] + (span[1] - span[0]) * u).astype(np.float32)
        return Part(
            name,
            mesh,
            occlusion(mesh, self.light, self.light_grid, self.reach),
            np.broadcast_to(rgb(colour), (n, 3)).astype(np.float32).copy(),
            when,
            neutral=kw.pop("neutral", self.neutral),
            **kw,
        )


def spans(names, start: float, end: float, overlap: float = 0.5) -> dict:
    """One time span per name, evenly from `start` to `end`, each running into the next ones."""
    n = len(names)
    each = (end - start) / (1 + (n - 1) * (1 - overlap))
    return {
        x: (start + k * each * (1 - overlap), start + k * each * (1 - overlap) + each)
        for k, x in enumerate(names)
    }


def ramp(stops: list[str], u: float) -> str:
    """A colour between `stops`, mixed in linear light."""
    lin = np.array([rgb(c) ** 2.2 for c in stops])
    x = min(max(u, 0), 1) * (len(stops) - 1)
    i = min(int(x), len(stops) - 2)
    c = (lin[i] * (1 - x + i) + lin[i + 1] * (x - i)) ** (1 / 2.2)
    return "#" + "".join(f"{round(float(v) * 255):02x}" for v in c)


# --- 1. Maxillofacial CBCT (ToothFairy3) ----------------------------------------------------------


def maxillo() -> Spec:
    case = "ToothFairy3F_009"
    img = nib.load(TF3 / "imagesTr" / f"{case}_0000.nii.gz")
    # The files' header says LPS, but their voxels run toward the patient's right (i) and feet (k):
    # turning them 180 degrees about the front-back axis makes them LPS (no mirroring).
    lab = np.asarray(nib.load(TF3 / "labelsTr" / f"{case}.nii.gz").dataobj)
    lab = lab.transpose(2, 1, 0)[::-1, :, ::-1]
    vol = np.asarray(img.dataobj).transpose(2, 1, 0).astype(np.float32)[::-1, :, ::-1]
    grid = Grid(np.full(3, float(img.header.get_zooms()[0])))
    teeth = sorted(int(t) for t in np.unique(lab) if 11 <= t <= 48)
    jaws = np.isin(lab, [1, 2, *teeth])
    # The bone surface: the scan above 900, only near the jaws (the spine behind stays out).
    near = ndi.zoom(
        ndi.distance_transform_edt(~jaws[::4, ::4, ::4]) < 5,
        4,
        order=0,
        grid_mode=True,
        mode="nearest",
    )
    near = np.pad(near, [(0, max(0, a - b)) for a, b in zip(vol.shape, near.shape, strict=True)])
    near = near[: vol.shape[0], : vol.shape[1], : vol.shape[2]]
    bone_field = np.where(near, vol, -1000)
    bone = bone_field > 900
    solid = ndi.binary_closing(bone | jaws, iterations=3) | jaws
    b = Builder(grid, solid, "#ddd5c6", 1.0)
    # Roots and canals are seen through the bone: they shade each other, the bone does not.
    inner = Builder(grid, np.isin(lab, [3, 4, *teeth]), "#ddd5c6", 1.0)

    veil = [(4.2, 1, 0), (5.3, 0, 0.9), (END, 0, 0.9)]
    mesh = surface(bone_field, grid, level=900, sigma=0.32, step=0.4, pieces=0.02, band=0.12)
    parts = [
        Part(
            "bone",
            mesh,
            occlusion(mesh, b.light, b.light_grid),
            np.zeros((len(mesh.points), 3), np.float32),
            np.full(len(mesh.points), np.inf, np.float32),
            veil=veil,
            neutral=b.neutral,
        )
    ]
    # The bone turns to glass: a calmer surface of the two jaws, sockets and marrow closed.
    half = np.isin(lab, [1, 2])[::2, ::2, ::2]
    half = ndi.binary_closing(np.pad(half, 10), iterations=7)[10:-10, 10:-10, 10:-10]
    half = np.stack([ndi.binary_fill_holes(x) for x in half])
    shell = surface(half, Grid(grid.spacing * 2), sigma=0.8, step=0.6, band=0.04, iterations=40)
    n = len(shell.points)
    parts.append(
        Part(
            "glass",
            shell,
            np.ones(n),
            np.zeros((n, 3), np.float32),
            np.full(n, np.inf, np.float32),
            veil=[(4.2, 0, 1), (5.0, 1, 1), (END, 1, 1)],
            neutral=b.neutral,
            body=0.07,
            front=True,
        )
    )
    # Teeth by type, one family of greens to blues from the incisors back; they fill in along the
    # arches, from the midline.
    kind = {1: "#d9f7ea", 2: "#c3f0de", 3: "#93e2c6", 4: "#62d0b4", 5: "#45bfae"}
    order = sorted(teeth, key=lambda t: (t % 10, t))
    when = spans(order, AUTO[0], AUTO[1], 0.85)
    for t in teeth:
        colour = kind.get(t % 10) or {6: "#3aa3b4", 7: "#3a8cb3", 8: "#3f76ad"}[t % 10]
        m = lab == t
        idx = np.argwhere(m)
        up = t < 30  # an upper tooth: its crown is its lower end
        seed = idx[np.argmin(idx[:, 0]) if up else np.argmax(idx[:, 0])]
        parts.append(
            inner.part(f"tooth-{t}", m, colour, when[t], seed=seed, grow=True, sigma=0.3, band=0.15)
        )
    for k, (label, name) in enumerate(((3, "canal-a"), (4, "canal-b"))):
        m = lab == label
        idx = np.argwhere(m)
        parts.append(
            inner.part(
                name,
                m,
                "#ff6f61",
                (AGENT[0] + 0.15 * k, AGENT[1] + 0.15 * k),
                seed=idx[np.argmax(idx[:, 1])],
                grow=True,
                sigma=0.4,
            )
        )
    jaw = lab == 1
    idx = np.argwhere(jaw)
    # The click: low on the body of the jaw, clear of the roots, on the side the camera sees.
    cx = np.argwhere((lab == 31) | (lab == 41))[:, 2].mean()
    side = idx[(idx[:, 2] > cx + 74) & (idx[:, 2] < cx + 80)]
    low = np.percentile(side[:, 0], 22)
    side = side[np.abs(side[:, 0] - low) < 3]
    seed = side[np.argmin(side[:, 1])]
    parts.append(
        b.part(
            "mandible",
            jaw,
            "#f2b866",
            READER,
            seed=seed,
            grow=True,
            sigma=0.4,
            step=0.45,
            veil=[(0, 1, 0.92)],
            body=0.2,
            front=True,
        )
    )
    canal = np.argwhere(lab == 3)
    if canal[:, 2].mean() < cx:
        canal = np.argwhere(lab == 4)
    tip = canal[np.argmin(canal[:, 1])]
    start = float(np.argwhere((lab == 11) | (lab == 21))[:, 2].mean()) * grid.spacing[2]
    cross = grid.world(np.argwhere(np.isin(lab, [31, 41, 11, 21])).mean(0))
    mid = grid.world(np.argwhere(jaws).mean(0))
    x, y, z = mid
    tall = vol.shape[0] * grid.spacing[0]
    return Spec(
        volume=grey(vol, -700, 2300, 0.85),
        grid=grid,
        solid=(ndi.gaussian_filter(solid.astype(np.float32), 0.7) * 255).astype(np.uint8),
        axis=2,
        start=start,
        toward=1,
        parts=parts,
        camera=[
            (0, 0, 0, 0, 78, start, y, tall / 2),
            (1.2, 0, 0, 0, 78, start, y, tall / 2),
            (3.0, 36, 13, 0, 101, x, y, z),
            (4.6, 56, 12, 0, 99, x, y, z),
            (7.3, 90, 6, 0, 97, x, y, z - 1),
            (9.2, 62, 4, 0, 97, x, y + 2, z - 1),
            (END, 38, 3, 0, 100, x, y + 5, z),
        ],
        beats=[
            Beat("agent", grid.world(tip), AGENT[0] + 0.2, AGENT[1] + 0.2),
            Beat("reader", grid.world(seed), READER[0], READER[1] + 0.6, True),
        ],
        cross=cross,
        scroll=9.0,
        far=FAR,
        near=NEAR,
        bounds=(0.0, vol.shape[2] * grid.spacing[2]),
        end=END,
    )


# --- 2. Brain MRI (Mindboggle-101) ----------------------------------------------------------------

# DKT31 regions by lobe, each lobe one family of tones.
LOBES = {
    "frontal": ([28, 27, 3, 24, 17, 18, 20, 19, 12, 14], ["#a5ecd2", "#4fcfa9", "#219c86"]),
    "parietal": ([22, 29, 31, 8, 25], ["#a9d4ff", "#5fa4ee", "#3f78c8"]),
    "temporal": ([30, 15, 9, 7, 34, 16, 6], ["#ffe0a3", "#f4b860", "#cf8f45"]),
    "occipital": ([11, 5, 13, 21], ["#d9c2ff", "#a88be8", "#7f66c4"]),
    "middle": ([2, 23, 10, 26, 35], ["#ffd0c4", "#f59c8c", "#d97a74"]),
}


def brain() -> Spec:
    d = DATA / "1_mindboggle101" / "OASIS-TRT-20-1"
    t1, sp = read(d / "t1weighted_brain.nii.gz")
    lab, _ = read(d / "labels.DKT31.manual+aseg.nii.gz")
    lab = np.round(lab).astype(np.int32)
    s = box((lab > 0) | (t1 > 0), 8)
    grid = crop(Grid(sp), s)
    t1, lab = t1[s].astype(np.float32), lab[s]
    left_deep = [2, 4, 5, 10, 11, 12, 13, 17, 18, 26, 28, 30, 31]
    right_deep = [41, 43, 44, 49, 50, 51, 52, 53, 54, 58, 60, 62, 63]
    mids = [14, 24, 72, 85, 251, 252, 253, 254, 255, 77, 80]
    xs = np.arange(lab.shape[2])[None, None, :]
    middle = np.isin(lab, mids)
    seam = np.argwhere(np.isin(lab, [14, 253])).mean(0)[2]
    hemi = {
        "left": (lab // 1000 == 1) | np.isin(lab, left_deep) | (middle & (xs >= seam)),
        "right": (lab // 1000 == 2) | np.isin(lab, right_deep) | (middle & (xs < seam)),
    }
    cerebellum = np.isin(lab, [7, 8, 46, 47])
    stem = lab == 16
    white = np.median(t1[np.isin(lab, [2, 41])])
    # Grey matter against the fluid in the grooves, so the folds keep their depth.
    tissue = np.clip((t1 / white - 0.30) / 0.22, 0, 1)
    solid = hemi["left"] | hemi["right"] | cerebellum | stem
    inside = ndi.binary_erosion(solid, iterations=3)
    matter = np.where(inside, 1, tissue) * solid
    b = Builder(grid, matter > 0.5, "#d6c8bf", 1.0)

    cortex_time = {}
    colours = {}
    names = []
    for regions, tones in LOBES.values():
        for k, r in enumerate(regions):
            colours[r] = rgb(ramp(tones, k / max(len(regions) - 1, 1)))
            names.append(r)
    # Lobe after lobe, region after region.
    for r, v in spans(names, AUTO[0], AUTO[1] - 0.2, 0.75).items():
        cortex_time[r] = v

    def cortex(name, base, mesh, veil, lit, **kw) -> Part:
        cells = np.argwhere(lab // 1000 == base // 1000)
        tree = cKDTree(cells * grid.spacing + grid.origin)
        dist, near = tree.query(mesh.points[:, ::-1], k=7)
        ids = lab[tuple(cells[near].transpose(2, 0, 1))] % 1000
        n = len(mesh.points)
        colour = np.zeros((n, 3), np.float32)
        when = np.full(n, np.inf, np.float32)
        # Each vertex takes the region most of its nearest cells belong to.
        best = np.zeros(n)
        pick = np.zeros(n, int)
        for r in names:
            share = ((ids == r) / (dist + 0.3)).sum(1)
            win = share > best
            best[win], pick[win] = share[win], r
        for r in names:
            own = pick == r
            if own.any():
                u = np.linalg.norm(mesh.points[own] - mesh.points[own].mean(0), axis=1)
                t0, t1_ = cortex_time[r]
                colour[own] = colours[r]
                when[own] = t0 + (t1_ - t0) * u / max(float(u.max()), 1)
        # The cut through the corpus callosum and the stem is not cortex.
        when[dist[:, 0] > kw.pop("reach", 2.2)] = np.inf
        light = occlusion(mesh, lit.light, lit.light_grid)
        return Part(name, mesh, light, colour, when, neutral=b.neutral, veil=veil, **kw)

    parts = []
    # What the near half covers is lit as it is seen at the end, with that half out of the way.
    bare = Builder(grid, (matter > 0.5) & ~hemi["left"], b.neutral, 1.0)
    for side, base in (("left", 1000), ("right", 2000)):
        # The two halves meet at the fissure: each keeps its own surface.
        mesh = surface(matter * hemi[side], grid, sigma=0.55, step=0.6, band=0.16, pieces=0.05)
        veil = [(7.0, 1, 0), (7.9, 0, 0.6), (END, 0, 0.6)] if side == "left" else [(0, 1, 0)]
        parts.append(cortex(f"cortex-{side}", base, mesh, veil, b if side == "left" else bare))
    # The near half turns to glass: the same regions on a calmer surface, only its near faces.
    closed = ndi.binary_closing(np.pad(hemi["left"], 6), iterations=5)[6:-6, 6:-6, 6:-6]
    shell = surface(closed, grid, sigma=2.0, step=1.0)
    veil = [(7.0, 0, 1), (7.7, 1, 1), (END, 1, 1)]
    parts.append(cortex("shell", 1000, shell, veil, b, front=True, reach=9.0, body=0.1))
    deep = Builder(
        grid, np.isin(lab, [4, 5, 43, 44, 14, 15, 11, 50, 12, 51, 10, 49, 17, 53]), "#ffffff", 1.0
    )
    parts.append(
        bare.part(
            "cerebellum",
            cerebellum & (tissue > 0.4),
            "#b9c3d6",
            (AUTO[1] - 0.9, AUTO[1]),
            sigma=0.55,
            step=0.6,
            band=0.16,
        )
    )
    parts.append(bare.part("stem", stem, "#e4dccb", (AUTO[1] - 0.6, AUTO[1]), sigma=0.7, step=0.7))
    inner = [
        ("ventricles", [4, 5, 43, 44, 14, 15], "#58c9ff", 0.0),
        ("caudate", [11, 50], "#f4b860", 0.35),
        ("putamen", [12, 51], "#f59c8c", 0.5),
        ("thalamus", [10, 49], "#a88be8", 0.65),
    ]
    for name, ids, colour, late in inner:
        m = np.isin(lab, ids)
        for half, k in ((m & (xs >= seam), "l"), (m & (xs < seam), "r")):
            parts.append(
                deep.part(
                    f"{name}-{k}",
                    half,
                    colour,
                    (AGENT[0] + late, AGENT[1] + 0.2 * late),
                    grow=True,
                    sigma=0.9,
                    step=0.6,
                    pieces=0.05,
                )
            )
    # The click: on the outer face of the near hippocampus, a third of the way from its head.
    hip = lab == 17
    idx = np.argwhere(hip)
    slab = idx[np.abs(idx[:, 1] - np.percentile(idx[:, 1], 33)) < 2]
    slab = slab[np.abs(slab[:, 0] - np.median(slab[:, 0])) < 2]
    seed = slab[np.argmax(slab[:, 2])]
    parts.append(
        deep.part("hippocampus", hip, "#ffe36e", READER, seed=seed, grow=True, sigma=0.9, step=0.6)
    )
    parts.append(
        deep.part("hippocampus-r", lab == 53, "#ffe36e", READER, grow=True, sigma=0.9, step=0.6)
    )
    vent = np.argwhere(lab == 4)
    x, y, z = grid.world(np.argwhere(solid).mean(0))
    start = float(grid.world([0, 0, seam])[0])
    size = np.array(solid.shape) * grid.spacing
    return Spec(
        volume=grey(ndi.gaussian_filter(t1, 0.35), 0.12 * white, 1.12 * white, 0.9),
        grid=grid,
        solid=(ndi.gaussian_filter(matter, 0.5) * 255).astype(np.uint8),
        axis=2,
        start=start,
        toward=1,
        parts=parts,
        camera=[
            (0, 0, 0, 0, 160, start, y, z),
            (1.2, 0, 0, 0, 160, start, y, z),
            (3.0, 36, 20, 0, 182, x, y, z - 4),
            (4.6, 46, 22, 0, 172, x, y, z - 4),
            (7.3, 18, 16, 0, 168, x, y, z - 4),
            (9.2, 12, 13, 0, 167, x, y, z - 4),
            (END, 30, 15, 0, 170, x, y, z - 4),
        ],
        beats=[
            Beat("agent", grid.world(vent[np.argmin(vent[:, 1])]), AGENT[0], AGENT[1] + 0.2),
            Beat("reader", grid.world(seed), READER[0], READER[1] + 0.6, True),
        ],
        cross=grid.world(np.argwhere(np.isin(lab, [10, 14])).mean(0)),
        scroll=8.0,
        far=FAR,
        near=NEAR,
        bounds=(float(grid.origin[2]), float(grid.origin[2] + size[2])),
        end=END,
    )


# --- 3. Spine CT (VerSe 2020) ---------------------------------------------------------------------


def spine() -> Spec:
    d = DATA / "2_verse"
    ct, sp = read(d / "sub-verse631_ct.nii.gz")
    lab, _ = read(d / "sub-verse631_seg-vert_msk.nii.gz")
    lab = np.round(lab).astype(np.uint8)
    s = box(lab > 0, (170, 90, 42))
    s = (s[0], slice(s[1].start, s[1].stop - 44), s[2])  # the scanner's table stays out
    grid = crop(Grid(sp), s)
    ct, lab = ct[s].astype(np.float32), lab[s]
    order = [*range(1, 20), 28, *range(20, 25)]  # C1 to T12, the extra T13, L1 to L5
    solid = ndi.binary_closing(lab > 0, iterations=2)
    b = Builder(grid, solid, "#ddd5c6", 1.4, (3, 5, 8, 14))
    # The bones the labels leave out (ribs, sacrum, skull base), as far as 45 mm from the spine.
    away = ndi.distance_transform_edt(~(lab > 0)[::3, ::3, :], sampling=sp * [3, 3, 1])
    away = ndi.zoom(away, np.array(ct.shape) / away.shape, order=1, grid_mode=True, mode="nearest")
    # Below the spine, farther: the sacrum and the pelvis it stands on.
    foot = np.argwhere(lab == 24)[:, 0].mean()
    reach = np.where(np.arange(ct.shape[0]) < foot, 95.0, 44.0)
    reach = ndi.gaussian_filter1d(reach, 25)
    near = away < reach[:, None, None]
    rest = np.where(near & (away > 1.2), ct, -1000)
    mesh = surface(rest, grid, level=190, sigma=1.5, step=1.2, pieces=0.02)
    dist = ndi.map_coordinates(away, grid.cells(mesh.points), order=1, mode="nearest")
    dist = dist / np.interp(grid.cells(mesh.points)[0], np.arange(len(reach)), reach)
    parts = [
        Part(
            "context",
            mesh,
            occlusion(mesh, b.light, b.light_grid) * np.clip((1 - dist) / 0.6, 0, 1),
            np.zeros((len(mesh.points), 3), np.float32),
            np.full(len(mesh.points), np.inf, np.float32),
            veil=[(0, 0.8, 0.7)],
            front=True,
            neutral=b.neutral,
        )
    ]
    auto = [v for v in order if v not in (28, 24)]
    when = spans(auto, AUTO[0], AUTO[1], 0.8)
    stops = ["#ffe3ae", "#8fe3c2", "#36c9a1", "#3fa0cf", "#5b7be0", "#8f7be6"]
    spots = {}
    for k, v in enumerate(order):
        m = lab == v
        idx = np.argwhere(m)
        # A vertebra's own top-left-front: where its body meets the light.
        c = idx.mean(0)
        body = idx[idx[:, 1] < np.percentile(idx[:, 1], 25)]
        spots[v] = body[np.argmin(((body - [c[0], 0, body[:, 2].max()]) ** 2 * [1, 0, 1]).sum(1))]
        colour = (
            "#ff6f61" if v == 28 else "#ffd166" if v == 24 else ramp(stops, k / (len(order) - 1))
        )
        span = {28: (AGENT[0], AGENT[0] + 0.8), 24: (READER[0], READER[0] + 0.6)}.get(v) or when[v]
        parts.append(
            b.part(f"v{v}", m, colour, span, seed=spots[v], sigma=0.95, step=0.75, band=0.09)
        )
    mids = {v: grid.world(np.argwhere(lab == v).mean(0)) for v in order}
    whole = (mids[1] + mids[24]) / 2
    low = (mids[22] + mids[20]) / 2
    start = float(mids[21][0])
    return Spec(
        volume=grey(ct, -180, 900, 0.8),
        grid=grid,
        solid=(ndi.gaussian_filter(solid.astype(np.float32), 0.6) * 255).astype(np.uint8),
        axis=2,
        start=start,
        toward=1,
        parts=parts,
        camera=[
            (0, 0, 0, 0, 190, start, low[1] + 6, low[2]),
            (1.2, 0, 0, 0, 190, start, low[1] + 6, low[2]),
            (3.0, 32, 10, -16, 250, low[0], low[1] + 5, low[2] + 25),
            (4.8, 38, 10, -44, 400, whole[0], whole[1] + 10, whole[2] + 10),
            (7.3, 12, 14, -56, 385, whole[0], whole[1], whole[2]),
            (8.5, 0, 16, -50, 280, *(mids[20] * 0.9 + whole * 0.1)),
            (10, -10, 14, -44, 280, *(mids[22] * 0.85 + whole * 0.15)),
            (END, -4, 12, -52, 385, *(whole * 0.72 + mids[22] * 0.28)),
        ],
        beats=[
            Beat("agent", grid.world(spots[28]), AGENT[0], AGENT[1]),
            Beat("reader", grid.world(spots[24]), READER[0], READER[1] + 0.6, True),
        ],
        cross=np.array([start, mids[21][1] - 14, mids[21][2]]),
        scroll=10.0,
        far=FAR,
        near=NEAR,
        bounds=(float(grid.origin[2]), float(grid.origin[2] + ct.shape[2] * sp[2])),
        end=END,
    )


# --- 4. Brain arteries, MR angiography (TopCoW 2024) ----------------------------------------------


def arteries() -> Spec:
    d = DATA / "3_topcow"
    mr, sp = read(d / "topcow_mr_002_0000.nii.gz")
    lab, _ = read(d / "topcow_mr_002.nii.gz")
    grid = Grid(sp)
    mr = mr.astype(np.float32)
    lab = np.round(lab).astype(np.uint8)
    cow = lab > 0
    head = ndi.binary_fill_holes(ndi.gaussian_filter(mr, 3) > 28)
    core = ndi.binary_erosion(head, iterations=16)
    fine = ndi.gaussian_filter(mr, [0.35, 0.6, 0.6])
    background = ndi.gaussian_filter(mr, [6, 12, 12])
    # The other bright vessels of the scan: above a threshold, and touching the labelled arteries.
    bright = (fine > np.maximum(100, 1.45 * background)) & core
    pieces, _ = ndi.label(bright | cow, np.ones((3, 3, 3)))
    keep = np.unique(pieces[cow])
    vessels = np.isin(pieces, keep[keep > 0]) & ~cow
    solid = vessels | cow
    # The brain around them, as a faint shell: the scan's soft tissue, its largest piece.
    f = (2, 4, 4)
    low = ndi.uniform_filter(mr, f)[:: f[0], :: f[1], :: f[2]]
    tissue = ndi.binary_opening(
        (low > 38) & (low < 105) & core[:: f[0], :: f[1], :: f[2]], iterations=3
    )
    lumps, _ = ndi.label(tissue)
    tissue = lumps == np.argmax(np.bincount(lumps.ravel())[1:]) + 1
    tissue = ndi.binary_closing(np.pad(tissue, 8), iterations=6)[8:-8, 8:-8, 8:-8]
    shell_grid = Grid(sp * f)
    shell = surface(
        ndi.binary_fill_holes(tissue), shell_grid, sigma=2.4, step=1.2, iterations=40, band=0.03
    )
    b = Builder(grid, solid, "#c9ced8", 0.6)
    shape = dict(sigma=0.3, step=0.3, band=0.16, level=0.45)
    rest = b.part(
        "vessels",
        vessels,
        "#c9ced8",
        None,
        **shape,
        pieces=0.004,
        front=True,
        veil=[(0, 1, 0), (4.3, 1, 0), (5.6, 0.7, 0.6), (END, 0.7, 0.6)],
    )
    n = len(shell.points)
    parts = [
        rest,
        Part(
            "brain",
            shell,
            np.ones(n),
            np.zeros((n, 3), np.float32),
            np.full(n, np.inf, np.float32),
            veil=[(0, 0, 1), (2.0, 0.0, 1), (3.6, 0.5, 1), (END, 0.5, 1)],
            front=True,
            neutral="#8f9bb0",
            body=0.03,
        ),
    ]
    names = {
        4: ("ica-r", "#ff7d6b", 0.0),
        6: ("ica-l", "#ff7d6b", 0.0),
        5: ("mca-r", "#f9b562", 1.0),
        7: ("mca-l", "#f9b562", 1.0),
        11: ("aca-r", "#ffe08a", 1.6),
        12: ("aca-l", "#ffe08a", 1.6),
    }
    centre_line = np.argwhere(cow).mean(0)
    for v, (name, colour, late) in names.items():
        m = lab == v
        if not m.any():
            continue
        idx = np.argwhere(m)
        # The internal carotids from below, their branches from where they leave them.
        if v in (4, 6):
            seed = idx[np.argmin(idx[:, 0])]
        else:
            stem = np.argwhere(lab == (4 if v in (5, 11) else 6)).max(0)
            seed = idx[np.argmin(((idx - stem) ** 2).sum(1))]
        parts.append(
            b.part(name, m, colour, (AUTO[0] + late, AUTO[0] + late + 1.3), seed=seed, **shape)
        )
    ba = np.argwhere(lab == 1)
    top = ba[np.argmax(ba[:, 0])]
    for v, name, colour, late in (
        (2, "pca-r", "#5fa4ee", 0),
        (3, "pca-l", "#5fa4ee", 0),
        (8, "pcom-r", "#a5ecd2", 0.3),
    ):
        m = lab == v
        if m.any():
            idx = np.argwhere(m)
            seed = idx[np.argmin(((idx - top) ** 2).sum(1))]
            parts.append(b.part(name, m, colour, (AGENT[0] + late, AGENT[1]), seed=seed, **shape))
    parts.append(
        b.part(
            "ba", lab == 1, "#4fd8b4", (READER[0], READER[0] + 0.7), seed=ba[len(ba) // 2], **shape
        )
    )
    p = grid.world(centre_line)
    m = grid.world(np.argwhere(solid).mean(0))
    pca = np.argwhere(lab == 3)
    mid = np.array([mr.shape[2] * sp[2], mr.shape[1] * sp[1]]) / 2
    return Spec(
        volume=grey(mr, 2, 260, 0.75),
        grid=grid,
        solid=(ndi.gaussian_filter(solid.astype(np.float32), 0.5) * 255).astype(np.uint8),
        axis=0,
        start=float(p[2]),
        toward=-1,
        parts=parts,
        camera=[
            (0, 90, -89, 0, 120, mid[0], mid[1], p[2]),
            (1.2, 90, -89, 0, 120, mid[0], mid[1], p[2]),
            (3.0, 70, -46, 0, 150, m[0], m[1], m[2]),
            (4.7, 52, -8, 0, 118, *m),
            (7.3, 88, -2, 0, 84, *(p * 0.7 + m * 0.3)),
            (9.2, 64, -26, 0, 68, *(p * 0.85 + m * 0.15)),
            (END, 46, -24, 0, 78, *(p * 0.7 + m * 0.3)),
        ],
        beats=[
            Beat("agent", grid.world(pca[len(pca) // 2]), AGENT[0], AGENT[1] + 0.2),
            Beat("reader", grid.world(ba[len(ba) // 2]), READER[0], READER[1] + 0.6, True),
        ],
        cross=np.array([p[0], p[1], p[2]]),
        scroll=8.0,
        far=FAR,
        near=NEAR,
        bounds=(0.0, mr.shape[0] * sp[0]),
        end=END,
    )


# --- 5. Abdominal CT (TotalSegmentator) -----------------------------------------------------------


def abdomen() -> Spec:
    d = DATA / "4_totalsegmentator"
    ct, sp = read(d / "ct.nii.gz")
    lab, _ = read(d / "labels_merged.nii.gz")
    lab = np.round(lab).astype(np.uint8)
    table = json.loads((d / "labels_merged_table.json").read_text())
    ids = {name: int(value) for value, name in table.items()}
    top = int(np.argwhere(lab == ids["liver"])[:, 0].max()) + 3
    bottom = int(np.argwhere(np.isin(lab, [ids["vertebrae_L5"]]))[:, 0].min()) - 26
    keep = (slice(bottom, top), slice(None), slice(None))
    body = ndi.binary_opening(ct[keep] > -300, iterations=3)
    s = box(body[:, : int(np.argwhere(lab == ids["sacrum"])[:, 1].max()) + 40], (0, 4, 4))
    grid = crop(crop(Grid(sp), keep), s)
    ct, lab = ct[keep][s].astype(np.float32), lab[keep][s]
    bones = [
        ids[n]
        for n in ids
        if n.startswith("vertebrae_") or n in ("sacrum", "hip_left", "hip_right")
    ]
    ribs = [ids[n] for n in ids if n.startswith("rib_")]
    bone = np.isin(lab, bones)
    organs = {
        "liver": ("#cf6f5c", 0),
        "spleen": ("#9d84e0", 1),
        "kidney_left": ("#45c2ac", 2),
        "kidney_right": ("#45c2ac", 2),
        "stomach": ("#f2a9a0", 3),
        "gallbladder": ("#9ad97f", 3),
        "duodenum": ("#e9c9a4", 4),
    }
    vessels = {
        "aorta": ("#ff6f61", 0.0),
        "iliac_artery_left": ("#ff6f61", 0.7),
        "iliac_artery_right": ("#ff6f61", 0.7),
        "inferior_vena_cava": ("#5fa4ee", 0.3),
        "iliac_vena_left": ("#5fa4ee", 0.0),
        "iliac_vena_right": ("#5fa4ee", 0.0),
        "portal_vein_and_splenic_vein": ("#7fb8ff", 0.5),
    }
    solid = bone | np.isin(lab, [ids[n] for n in (*organs, *vessels, "pancreas")])
    # The liver and the stomach turn to glass: what they cover is lit as if they were gone.
    cover = np.isin(lab, [ids["liver"], ids["stomach"]])
    whole, b = (Builder(grid, x, "#cdc7bd", 1.8, (5, 7, 10, 16)) for x in (solid, solid & ~cover))
    look = dict(sigma=1.8, step=1.0, band=0.03, iterations=40)
    parts = [
        b.part(
            "bones",
            bone,
            "#ddd5c6",
            None,
            sigma=0.9,
            step=0.9,
            neutral="#ddd5c6",
            front=True,
            veil=[(0, 1, 0), (4.3, 1, 0), (5.6, 0.8, 0.8), (END, 0.8, 0.8)],
        ),
        b.part(
            "ribs",
            np.isin(lab, ribs),
            "#ddd5c6",
            None,
            sigma=0.9,
            step=0.9,
            neutral="#ddd5c6",
            front=True,
            veil=[(0, 0.7, 0.7), (4.3, 0.7, 0.7), (5.6, 0.3, 1), (END, 0.3, 1)],
        ),
    ]
    for name, (colour, k) in organs.items():
        m = lab == ids[name]
        if m.any():
            t0 = AUTO[0] + 0.5 * k
            kw = dict(sigma=2.2) if name == "liver" else {}
            # What lies in front turns to glass when what lies behind has its turn.
            if name in ("liver", "stomach"):
                t1 = AGENT[0] - 0.3 if name == "liver" else READER[0] - 0.7
                kw |= dict(
                    veil=[(0, 1, 0), (t1, 1, 0), (t1 + 0.9, 1, 0.95), (END, 1, 0.95)],
                    front=True,
                    body=0.13,
                )
            parts.append(
                (whole if name == "liver" else b).part(
                    name, m, colour, (t0, t0 + 1.0), **(look | kw)
                )
            )
    for name, (colour, late) in vessels.items():
        m = lab == ids[name]
        if m.any():
            idx = np.argwhere(m)
            up = colour == "#ff6f61"
            seed = idx[np.argmax(idx[:, 0]) if up else np.argmin(idx[:, 0])]
            parts.append(
                b.part(
                    name,
                    m,
                    colour,
                    (AGENT[0] + late, AGENT[0] + late + 0.7),
                    seed=seed,
                    sigma=1.7,
                    step=0.8,
                    band=0.05,
                )
            )
    pan = lab == ids["pancreas"]
    idx = np.argwhere(pan)
    front = idx[idx[:, 1] < np.percentile(idx[:, 1], 8)]
    seed = front[len(front) // 2]
    parts.append(
        b.part(
            "pancreas",
            pan,
            "#ffd166",
            (READER[0], READER[0] + 0.7),
            seed=seed,
            sigma=1.6,
            step=0.8,
            band=0.05,
        )
    )
    c = grid.world(np.argwhere(np.isin(lab, [ids[n] for n in organs])).mean(0))
    kidneys = grid.world(
        np.argwhere(np.isin(lab, [ids["kidney_left"], ids["kidney_right"]])).mean(0)
    )
    aorta = np.argwhere(lab == ids["aorta"])
    return Spec(
        volume=grey(ct, -150, 260, 0.9),
        grid=grid,
        solid=(ndi.gaussian_filter(solid.astype(np.float32), 0.5) * 255).astype(np.uint8),
        axis=1,
        start=float(kidneys[1]) - 6,
        toward=-1,
        parts=parts,
        camera=[
            (0, 90, 0, 0, 194, c[0], c[1], c[2] - 38),
            (1.2, 90, 0, 0, 194, c[0], c[1], c[2] - 38),
            (3.0, 56, 15, 0, 268, c[0] + 8, c[1] + 20, c[2] - 18),
            (4.7, 50, 13, 0, 250, c[0] + 14, c[1] + 24, c[2] - 14),
            (7.3, 78, 9, 0, 240, c[0] + 16, c[1], c[2] - 20),
            (9.2, 98, 4, 0, 236, c[0] + 10, c[1], c[2] - 24),
            (END, 110, 5, 0, 244, c[0] + 6, c[1], c[2] - 24),
        ],
        beats=[
            Beat("agent", grid.world(aorta[np.argmin(aorta[:, 0])]), AGENT[0], AGENT[1] + 0.3),
            Beat("reader", grid.world(seed), READER[0], READER[1] + 0.6, True),
        ],
        cross=np.array([kidneys[0] + 20, kidneys[1], kidneys[2] + 20]),
        scroll=10.0,
        far=FAR,
        near=NEAR,
        bounds=(float(grid.origin[1]), float(grid.origin[1] + ct.shape[1] * sp[1])),
        end=END,
    )


# --- Running --------------------------------------------------------------------------------------


def load(name: str, work: Path) -> Spec:
    with open(work / f"{name}.pkl", "rb") as f:  # written by `prep` below, by this script
        return pickle.load(f)  # noqa: S301


def prep(name: str, work: Path) -> None:
    work.mkdir(parents=True, exist_ok=True)
    spec = globals()[name]()
    with open(work / f"{name}.pkl", "wb") as f:
        pickle.dump(spec, f, protocol=5)
    print(name, {p.name: len(p.mesh.points) for p in spec.parts})


def frame(name: str, work: Path, square: bool) -> Spec:
    """The scene; for the square framing, its camera refitted to the subject at every key."""
    spec = load(name, work)
    if square:
        flat, solid, fill = SUBJECT[name]
        spec.camera = [
            fitted(
                key,
                np.concatenate(
                    [
                        p.mesh.points
                        for p in spec.parts
                        if p.name.startswith(flat if key[0] <= FAR[0] else solid)
                    ]
                ),
                fill,
            )
            for key in spec.camera
        ]
    return spec


def sheet(name: str, work: Path, times: list[float], scale: float, square: bool) -> None:
    size = tuple(round(x * scale) for x in (SQUARE if square else SIZE))
    stage = Stage(frame(name, work, square), size, SSAA)
    cols = 4
    rows = -(-len(times) // cols)
    out = Image.new("RGB", (cols * (size[0] + 6), rows * (size[1] + 6)), (70, 70, 70))
    for k, t in enumerate(times):
        im = stage.render(t)
        at, who, _ = stage.pointer(t)
        if at:
            x, y = round(at[0] * size[0]), round(at[1] * size[1])
            im.paste((255, 255, 255) if who == "reader" else (54, 201, 161), (x, y, x + 9, y + 9))
        out.paste(im, ((k % cols) * (size[0] + 6), (k // cols) * (size[1] + 6)))
    out.save(work / f"sheet-{name}.png")


def run(name: str, work: Path, square: bool) -> None:
    out = work / (f"{name}-square" if square else name)
    out.mkdir(parents=True, exist_ok=True)
    spec = frame(name, work, square)
    stage = Stage(spec, SQUARE if square else SIZE, SSAA)
    frames = round(spec.end * FPS)
    track = []
    for f in range(frames):
        stage.render(f / FPS).save(out / f"f-{f:03d}.png", compress_level=1)
        track.append(stage.pointer(f / FPS))
    (out / "track.json").write_text(
        json.dumps({"fps": FPS, "frames": frames, "pointer": track}, separators=(",", ":"))
    )
    del stage
    still = Stage(spec, SQUARE_STILL if square else STILL, SSAA)
    still.render(0).save(out / f"first-{name}.png")
    still.render(spec.end).save(out / f"final-{name}.png")


def index(out: Path) -> None:
    scenes = []
    for name in SCENES:
        title, tab, first, auto, agent, reader = CAPTIONS[name]
        steps = (
            (0, first),
            (FAR[0], IN_3D),
            (AUTO[0], auto),
            (AGENT[0] - 0.5, agent),
            (READER[0] - 0.6, reader),
        )
        scenes.append(
            dict(
                token=name,
                title=dict(zip(("en", "it"), title, strict=True)),
                tab=dict(zip(("en", "it"), tab, strict=True)),
                duration=END,
                captions=[dict(t=round(t, 2), en=c[0], it=c[1]) for t, c in steps],
            )
        )
    (out / "scenes.json").write_text(
        json.dumps({"scenes": scenes}, indent=1, ensure_ascii=False) + "\n"
    )


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["prep", "run", "index"])
    ap.add_argument("args", nargs="+")
    ap.add_argument(
        "--sheet", help="seconds, comma separated: a contact sheet instead of the frames"
    )
    ap.add_argument("--scale", type=float, default=0.4)
    ap.add_argument("--square", action="store_true", help="the 1:1 framing, the subject whole")
    o = ap.parse_args()
    if o.what == "index":
        index(Path(o.args[0]))
    elif o.what == "prep":
        prep(o.args[0], Path(o.args[1]))
    elif o.sheet:
        sheet(o.args[0], Path(o.args[1]), [float(t) for t in o.sheet.split(",")], o.scale, o.square)
    else:
        run(o.args[0], Path(o.args[1]), o.square)


if __name__ == "__main__":
    main()
