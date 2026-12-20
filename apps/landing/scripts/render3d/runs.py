"""The landing hero's runs: each agent's masks growing in 3D, in the order and from the prompts of
its own trace, over the CT's skeleton, while the view turns once (VTK, off-screen).

    python runs.py run <token> <out dir> [--fps 20] [--size 1200x800] [--ssaa 2] [--test N]
    python runs.py poster <out dir>            # the neutral start frame: the skeleton alone
    python runs.py index <out dir>             # runs.json: models, durations, captions

For a run, writes into <out dir>/<token>/ the frames (f-000.png ...), final.png (the end state at
the start view, 1600 x 1068) and run.json (timeline and the pointer's place per frame); the shell
script encodes them (`render_runs.sh`).

What is real: the CT (its bone iso-surface), every mask (each prompt's result, each undo, discard,
edit and commit, as the replay stores them), the order of the steps and where each prompt was
placed. What is staged: the pace (each step gets a fixed time, the agent's waits are cut), the
growth between two real masks (new voxels appear in order of their distance, inside the new mask,
from the prompt's points; removed ones vanish in reverse) and the camera's turn.

The masks are resampled to an isotropic grid of ISO mm (trilinear, threshold 0.5), so each cell is a
cube. Run one render at a time (EGL, off-screen).
"""

import argparse
import json
import math
import os
import sys
from base64 import b64decode
from pathlib import Path

os.environ.setdefault("VTK_DEFAULT_OPENGL_WINDOW", "vtkEGLRenderWindow")

import numpy as np
import render
import scene
import vtk
from captions import CAPTIONS, CASE_DIR, RUNS
from scipy import ndimage as ndi
from vtk.util import numpy_support as ns

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "replays"))
from common import load_replay, require

ISO = 1.6  # mm, the side of a voxel cube
SPACING = (2.5, 0.78125, 0.78125)  # mm along the scan's (k, j, i): z, y, x
SHAPE = (89, 512, 512)
GRID = tuple(
    math.ceil((n - 1) * s / ISO) + 1 for n, s in zip(SHAPE, SPACING, strict=False)
)  # (Z, Y, X)

# The hero's camera: three-quarter anterior view from the patient's right, the liver large.
# The camera turns once around the head-foot axis through the liver's centroid (x, y) per run, so a
# run ends where it began; the frame is wide (3:2) and short enough that the skeleton runs past its
# top and bottom edges, and the page crops it to the stage (object-fit: cover).
HERO = dict(
    azimuth=38.0, elevation=12.0, view_angle=22.0, focus=(123.0, 191.0, 110.0), height=212.0
)
TURNS = 1
OPACITY = {"liver": 0.45}
EDGE = 0.72  # edge colour as a share of the face colour: subtle
STILL = (1600, 1068)

# The pace (seconds), the same rule for every run. A caption is typed on the page at about
# TYPE_RATE characters a second (the page types faster), then stays HOLD seconds; a caption's mask
# events share its time, each at least MIN_SLOT, and grow over CHANGE (scaled with the time).
TYPE_LEAD, TYPE_RATE, HOLD, OUTRO = 0.25, 34.0, 2.5, 0.6
BASE = dict(prompt=2.4, undo=1.6, discard=1.6, delete=1.6, edit=1.2, commit=1.1)
MIN_SLOT = dict(prompt=1.3, undo=1.2, discard=1.2, delete=1.2, edit=0.8, commit=0.6)
CHANGE = dict(prompt=1.9, undo=1.1, discard=1.1, delete=1.1, edit=0.7, commit=0.3)


def decode(mask: dict | None) -> np.ndarray | None:
    """A replay mask as its bbox crop: (crop bool array, (k0, j0, i0)), or None when empty."""
    if not mask or not mask.get("bbox"):
        return None
    (l0, h0), (l1, h1), (l2, h2) = mask["bbox"]
    n = (h0 - l0) * (h1 - l1) * (h2 - l2)
    bits = np.unpackbits(np.frombuffer(b64decode(mask["bits"]), np.uint8), count=n)
    return bits.reshape(h0 - l0, h1 - l1, h2 - l2).astype(np.float32), (l0, l1, l2)


def resample(mask: dict | None) -> np.ndarray:
    """A replay mask on the isotropic grid: trilinear, a cell on where the value is >= 0.5."""
    out = np.zeros(GRID, bool)
    got = decode(mask)
    if got is None:
        return out
    crop, origin = got
    # The cells whose centres fall inside the crop, per axis, and their source coordinates.
    axes = []
    for a in range(3):
        lo_mm = (origin[a] - 0.5) * SPACING[a]
        hi_mm = (origin[a] + crop.shape[a] - 0.5) * SPACING[a]
        cells = np.arange(max(0, math.ceil(lo_mm / ISO)), min(GRID[a], int(hi_mm / ISO) + 1))
        src = cells * ISO / SPACING[a] - origin[a]  # fractional index into the crop
        axes.append((cells, src))
    vol = np.pad(crop, 1)
    for a, (_cells, src) in enumerate(axes):
        s = np.clip(src + 1, 0, vol.shape[a] - 1.0001)
        i0 = np.floor(s).astype(int)
        w = (s - i0).astype(np.float32)
        shape = [1, 1, 1]
        shape[a] = -1
        lo = np.take(vol, i0, axis=a)
        hi = np.take(vol, np.minimum(i0 + 1, vol.shape[a] - 1), axis=a)
        vol = lo * (1 - w.reshape(shape)) + hi * w.reshape(shape)
    sl = tuple(slice(c[0], c[-1] + 1) if len(c) else slice(0, 0) for c, _ in axes)
    if all(len(c) for c, _ in axes):
        out[sl] = vol >= 0.5
    return out


def to_cell(point_kji) -> np.ndarray:
    """A scan voxel (k, j, i) as the isotropic cell holding its centre, (Z, Y, X)."""
    return np.array([round(p * s / ISO) for p, s in zip(point_kji, SPACING, strict=False)])


def cell_world(cell) -> np.ndarray:
    """A cell (Z, Y, X) as a world point (x, y, z) mm, the frame of scene.py."""
    z, y, x = cell
    return np.array([x, y, z], float) * ISO


def order(cells: np.ndarray, seeds: list[np.ndarray]) -> np.ndarray:
    """The flat indices of `cells` (bool, GRID) in growth order: geodesic distance inside the set
    from the seeds (each snapped to the nearest cell of the set), farther pieces after."""
    idx = np.flatnonzero(cells)
    if len(idx) == 0:
        return idx
    zz, yy, xx = np.nonzero(cells)
    lo = np.array([zz.min(), yy.min(), xx.min()])
    hi = np.array([zz.max(), yy.max(), xx.max()]) + 1
    region = cells[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]]
    pts = np.stack([zz, yy, xx], axis=1)
    dist = np.full(region.shape, -1, np.int32)
    seed_cells = []
    for s in seeds or [pts.mean(axis=0)]:
        near = pts[np.argmin(((pts - s) ** 2).sum(axis=1))]
        seed_cells.append(near)
        dist[tuple(near - lo)] = 0
    frontier = dist == 0
    step = 0
    while frontier.any():
        step += 1
        grown = ndi.binary_dilation(frontier) & region & (dist < 0)
        dist[grown] = step
        frontier = grown
    local = pts - lo
    d = dist[local[:, 0], local[:, 1], local[:, 2]].astype(np.float64)
    seeds_arr = np.array(seed_cells, float)
    euclid = np.sqrt(((pts[:, None, :] - seeds_arr[None]) ** 2).sum(axis=2)).min(axis=1)
    unreached = d < 0
    d[unreached] = (step + 1) + euclid[unreached]
    key = d + 1e-3 * euclid
    flat = np.ravel_multi_index((zz, yy, xx), GRID)
    return flat[np.argsort(key, kind="stable")]


def faces(cells: np.ndarray) -> vtk.vtkPolyData | None:
    """The cubes of a cell set as flat quads: each face between a cell in and one out of the set."""
    if not cells.any():
        return None
    zz, yy, xx = np.nonzero(cells)
    lo = np.array([zz.min(), yy.min(), xx.min()]) - 1
    hi = np.array([zz.max(), yy.max(), xx.max()]) + 2
    m = np.zeros(hi - lo, bool)
    m[zz - lo[0], yy - lo[1], xx - lo[2]] = True
    corner = {
        0: [(0, 0, 0), (0, 1, 0), (0, 1, 1), (0, 0, 1)],
        1: [(0, 0, 0), (0, 0, 1), (1, 0, 1), (1, 0, 0)],
        2: [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)],
    }
    pts, normals = [], []
    for arr_axis, world_axis in ((2, 0), (1, 1), (0, 2)):
        for side in (-1, 1):
            nb = np.roll(m, -side, axis=arr_axis)
            k, j, i = np.nonzero(m & ~nb)
            base = np.stack([i + lo[2], j + lo[1], k + lo[0]], axis=1).astype(np.float64) - 0.5
            if side == 1:
                base[:, world_axis] += 1
            c = np.array(corner[world_axis], np.float64)
            if side == -1:
                c = c[::-1]
            pts.append(((base[:, None, :] + c[None]) * ISO).reshape(-1, 3))
            nrm = np.zeros(3)
            nrm[world_axis] = side
            normals.append(np.repeat(nrm[None], len(k), axis=0))
    pts = np.concatenate(pts)
    nq = len(pts) // 4
    poly = vtk.vtkPolyData()
    p = vtk.vtkPoints()
    p.SetData(ns.numpy_to_vtk(pts, deep=True))
    poly.SetPoints(p)
    polys = vtk.vtkCellArray()
    polys.SetData(
        ns.numpy_to_vtkIdTypeArray(np.arange(0, nq * 4 + 1, 4, dtype=np.int64), deep=True),
        ns.numpy_to_vtkIdTypeArray(np.arange(nq * 4, dtype=np.int64), deep=True),
    )
    poly.SetPolys(polys)
    poly.GetCellData().SetNormals(ns.numpy_to_vtk(np.concatenate(normals), deep=True))
    return poly


def anchor(cells: np.ndarray) -> np.ndarray | None:
    """A world point on the set near its centre: the cell nearest its largest piece's centroid."""
    if not cells.any():
        return None
    lab, n = ndi.label(cells, structure=np.ones((3, 3, 3)))
    piece = lab == (np.argmax(np.bincount(lab.ravel())[1:]) + 1) if n > 1 else cells
    pts = np.stack(np.nonzero(piece), axis=1)
    near = pts[np.argmin(((pts - pts.mean(axis=0)) ** 2).sum(axis=1))]
    return cell_world(near)


class Run:
    """One replay as a timeline of mask events and the staged segments that show them."""

    def __init__(self, token: str):
        file, self.model, self.maker = RUNS[token]
        self.token = token
        replay = load_replay(scene.WORK / CASE_DIR / file)
        require(replay["grid"]["shape"] == list(SHAPE), f"{file} is not on the scan's grid")
        self.names = [o["name"] for o in replay["objects"]]
        caps = CAPTIONS[token]
        cur = {o: np.zeros(GRID, bool) for o in range(len(self.names))}
        last_seeds: dict[int, list[np.ndarray]] = {}
        self.events = []
        for n, step in enumerate(replay["steps"], start=1):
            kind = step["kind"]
            if (
                kind not in ("prompt", "undo", "discard", "edit", "commit", "delete")
                or "mask" not in step
            ):
                continue
            o = step["object"]
            after = resample(step["mask"]) if kind != "delete" else np.zeros(GRID, bool)
            if kind == "prompt":
                pts = step["points"]
                if step["tool"] == "box":
                    pts = [np.mean(pts, axis=0)]
                seeds = [to_cell(p) for p in pts]
                last_seeds[o] = seeds
            else:
                seeds = last_seeds.get(o, [])
            self.events.append(
                dict(
                    n=n,
                    kind=kind,
                    object=o,
                    before=cur[o],
                    after=after,
                    seeds=seeds,
                    point=np.mean([cell_world(s) for s in seeds], axis=0) if seeds else None,
                )
            )
            cur[o] = after
            print(
                f"  step {n:3d} {kind:8s} {self.names[o]:12s} {int(after.sum()):9,d} cells",
                flush=True,
            )
        self.final = cur
        # Each caption covers its step and the mask events up to the next caption.
        keys = sorted(caps)
        last = self.events[-1]["n"]
        self.groups = []
        for k, key in enumerate(keys):
            end = keys[k + 1] if k + 1 < len(keys) else 10**9
            evs = [e for e in self.events if key <= e["n"] < end]
            if key > last:
                continue
            if not evs:
                raise SystemExit(f"{token}: caption {key} covers no mask event")
            self.groups.append((key, evs))
        if self.events[0]["n"] < keys[0]:
            raise SystemExit(f"{token}: step {self.events[0]['n']} comes before the first caption")
        outro = [key for key in keys if key > last]
        if len(outro) > 1:
            raise SystemExit(f"{token}: more than one caption after the last mask event: {outro}")
        self.outro = (outro or [None])[0]
        self.captions_of = caps
        self.schedule()

    def schedule(self):
        """Segments: (start, length, event or None, caption step), one per mask event; and the
        captions' start times. Growth and shrinking take the first part of an event's time."""

        def read(key):
            en, it = self.captions_of[key]
            return TYPE_LEAD + max(len(en), len(it)) / TYPE_RATE + HOLD

        segs, caps = [], []
        t = 0.0
        for key, evs in self.groups:
            length = max(read(key), sum(MIN_SLOT[e["kind"]] for e in evs))
            scale = length / sum(BASE[e["kind"]] for e in evs)
            caps.append((t, key))
            at = t
            for e in evs:
                slot = BASE[e["kind"]] * scale
                e["change"] = min(CHANGE[e["kind"]] * min(max(scale, 0.6), 1.5), slot)
                segs.append((at, slot, e, key))
                at += slot
            t += length
        if self.outro is not None:
            length = read(self.outro) + OUTRO
            caps.append((t, self.outro))
            segs.append((t, length, None, self.outro))
            t += length
        self.segments = segs
        self.caption_times = caps
        self.duration = t
        for e in self.events:
            added = e["after"] & ~e["before"]
            removed = e["before"] & ~e["after"]
            e["kept"] = e["before"] & e["after"]
            e["added"] = order(added, e["seeds"])
            e["removed"] = order(removed, e["seeds"])[::-1]  # the farthest go first

    def state(self, t: float) -> tuple[dict[int, np.ndarray], dict, float]:
        """The cells of every object at time t, the segment's event (or None) and its progress."""
        shown = {o: np.zeros(GRID, bool) for o in range(len(self.names))}
        active, frac = None, 1.0
        for start, length, e, _ in self.segments:
            if e is None:
                continue
            if t >= start + e["change"]:
                shown[e["object"]] = e["after"]
            elif t >= start:
                active = e
                x = (t - start) / e["change"]
                frac = x * x * (3 - 2 * x)  # smooth start and end
                cells = e["kept"].copy().ravel()
                cells[e["added"][: round(frac * len(e["added"]))]] = True
                cells[e["removed"][round(frac * len(e["removed"])) :]] = True
                shown[e["object"]] = cells.reshape(GRID)
                break
            if start <= t < start + length:
                active = e
        return shown, active, frac


class Scene:
    """The VTK scene: the faint skeleton and one actor per object of the run."""

    def __init__(self, size, ssaa, names):
        self.size, self.ssaa = size, ssaa
        render.FRAME.update(HERO)
        self.rw, self.ren = render.window(size[0] * ssaa, size[1] * ssaa, False)
        render.add_bone(self.ren, scene.Case(), colour=render.FAINT_BONE)
        self.actors = []
        for name in names:
            rgb = render.hexrgb(scene.COLOURS[name])
            a = render.surface_actor(vtk.vtkPolyData(), rgb, OPACITY.get(name, 1.0))
            p = a.GetProperty()
            p.SetInterpolationToFlat()
            p.EdgeVisibilityOn()
            p.SetEdgeColor(*(EDGE * c for c in rgb))
            p.SetLineWidth(1.0)
            p.SetSpecular(0.15)
            if name == "liver":
                p.BackfaceCullingOn()
            a.VisibilityOff()
            self.ren.AddActor(a)
            self.actors.append(a)
        self.keys = [None] * len(names)

    def show(self, shown: dict[int, np.ndarray]):
        for o, cells in shown.items():
            key = (int(cells.sum()), hash(np.packbits(cells).tobytes()))
            if key == self.keys[o]:
                continue
            self.keys[o] = key
            poly = faces(cells)
            a = self.actors[o]
            if poly is None:
                a.VisibilityOff()
            else:
                a.GetMapper().SetInputData(poly)
                a.VisibilityOn()

    def view(self, azimuth):
        render.camera(self.ren, *self.size, azimuth)

    def grab(self, out: Path, size=None):
        render.grab(self.rw, out, size or self.size, self.ssaa, False)

    def project(self, point) -> list[float] | None:
        return None if point is None else render.project(self.ren, self.rw, point)


def azimuth_at(f: int, frames: int) -> float:
    """One full turn (TURNS turns) over the run's frames: frame `frames` would be frame 0 again."""
    return HERO["azimuth"] + 360.0 * TURNS * f / frames


def do_run(token: str, out: Path, fps: int, size, ssaa: int, test: int):
    print(f"{token}: reading the replay", flush=True)
    run = Run(token)
    folder = out / token
    folder.mkdir(parents=True, exist_ok=True)
    frames = round(run.duration * fps)
    sc = Scene(size, ssaa, run.names)
    pointer = []
    picks = range(frames) if not test else np.linspace(0, frames - 1, test).round().astype(int)
    for f in picks:
        t = f / fps
        shown, active, _ = run.state(t)
        sc.show(shown)
        sc.view(azimuth_at(f, frames))
        point = None
        if active is not None:
            # Prompting (or undoing one): where the prompt was placed. Committing: on the object.
            if active["kind"] in ("commit", "edit") or active["point"] is None:
                if "anchor" not in active:
                    active["anchor"] = anchor(active["after"])
                point = active["anchor"]
            else:
                point = active["point"]
        pointer.append(sc.project(point))
        sc.grab(folder / f"f-{f:03d}.png")
    # The end state, at the start view, for the stills.
    still = Scene(STILL, ssaa, run.names)
    still.show(run.final)
    still.view(HERO["azimuth"])
    still.grab(folder / f"final-{token}.png")
    doc = {
        "token": token,
        "model": run.model,
        "maker": run.maker,
        "fps": fps,
        "frames": frames,
        "duration": round(frames / fps, 3),
        "pointer": [None if p is None else [round(p[0], 3), round(p[1], 3)] for p in pointer],
    }
    (folder / "run.json").write_text(json.dumps(doc, separators=(",", ":")) + "\n")
    print(folder / "run.json", frames, "frames", flush=True)


def do_poster(out: Path, ssaa: int):
    sc = Scene(STILL, ssaa, [])
    sc.view(HERO["azimuth"])
    sc.grab(out / "poster.png")


def do_index(out: Path, fps: int):
    """runs.json: what the page needs at build time (no masks): the runs, durations, captions."""
    runs = []
    for token in RUNS:
        run = Run(token)
        frames = round(run.duration * fps)
        caps = CAPTIONS[token]
        captions = []
        for start, n in run.caption_times:
            en, it = caps[n]
            captions.append({"t": round(start, 2), "n": n, "en": en, "it": it})
        runs.append(
            {
                "token": token,
                "model": run.model,
                "maker": run.maker,
                "duration": round(frames / fps, 3),
                "captions": captions,
            }
        )
    (out / "runs.json").write_text(
        json.dumps({"case": "HCC_054", "fps": fps, "runs": runs}, ensure_ascii=False, indent=1)
        + "\n"
    )
    print(out / "runs.json")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["run", "poster", "index"])
    ap.add_argument("args", nargs="+")
    ap.add_argument("--fps", type=int, default=20)
    ap.add_argument("--size", default="1200x800")
    ap.add_argument("--ssaa", type=int, default=2)
    ap.add_argument("--test", type=int, default=0, help="render only N frames spread over the run")
    a = ap.parse_args()
    size = tuple(int(v) for v in a.size.split("x"))
    if a.what == "run":
        do_run(a.args[0], Path(a.args[1]), a.fps, size, a.ssaa, a.test)
    elif a.what == "poster":
        do_poster(Path(a.args[0]), a.ssaa)
    else:
        do_index(Path(a.args[0]), a.fps)


if __name__ == "__main__":
    main()
