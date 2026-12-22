"""Build the home page's model clips (`public/models/`).

    YGG_REPLAY_WORK=<work dir> YGG_TF3=<ToothFairy3> python -I scripts/models/build.py [clip ...]

Run from `apps/landing`. <work dir> is the one of `scripts/replays/build.py` (`cases/` with the
agent runs' records, `data/` with the public scans and the clip); <ToothFairy3> holds `labelsTr/`.
Neither is in the repository. Needs numpy, scipy, nibabel, Pillow (AVIF, WebP) and ffmpeg
(libsvtav1, libx264).

What is real:
- `nninteractive`: a CT slice stack (HCC-TACE-Seg, HCC_054). The scribble and the box are the ones
  an agent (Claude Opus 5.5) sent; both masks are nnInteractive's own answers, voxel for voxel.
- `sam3`: a laparoscopic clip (CholecSeg8k, V0028). The clicks are the same agent's, on frame 40;
  both masks are SAM 3's own answers on every frame.
- `agent`: a bladder MRI (FedBCa, C4_19). The scribble and the click are the agent's, in its order;
  the masks are nnInteractive's answers to them, the last one the mask the agent committed.
- `cbct`: a dental cone-beam CT (ToothFairy3, ToothFairy3S_0013) with the dataset's REFERENCE
  labels. No output of the CBCT model is shown, and the page says so.

What is staged: the order and pace in which slices are shown, the cursor's path between prompts,
the 0.5 s in which a mask spreads from its prompt (or, for `cbct`, is wiped in), and the video's
half speed. The smooth edge of a mask comes from scaling it up; no mask is changed.

Writes per clip `<clip>.webm` (AV1), `<clip>.mp4` (H.264) and its end state
`<clip>[-800].avif/webp`.
"""

# ruff: noqa: S603, S607 - ffmpeg found on PATH, fixed arguments

import os
import subprocess
import sys
from itertools import pairwise
from pathlib import Path

import nibabel as nib
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "replays"))
from common import load_replay, mask_plane, require, windowed

OUT = Path(__file__).resolve().parents[2] / "public" / "models"
WORK = Path(os.environ.get("YGG_REPLAY_WORK", "work")).expanduser()
TF3 = Path(os.environ.get("YGG_TF3", "/terra/datasets/ToothFairy3")).expanduser()
W, H, FPS = 1280, 800, 25
S = 2  # marks are drawn at S times the size, then scaled down

CORAL, BLUE, AMBER = (0xE5, 0x48, 0x4D), (0x00, 0x91, 0xFF), (0xFF, 0xB2, 0x24)
VIOLET, GREEN, PINK, TEAL = (
    (0x8E, 0x4E, 0xC6),
    (0x30, 0xA4, 0x6C),
    (0xE9, 0x3D, 0x82),
    (0x12, 0xA5, 0x94),
)
SKY, CYAN = (0x5E, 0xB0, 0xEF), (0x7C, 0xE2, 0xFE)
READER, AGENT = (255, 255, 255), (0x36, 0xC9, 0xA1)


def ease(x: float) -> float:
    x = min(max(x, 0.0), 1.0)
    return x * x * (3 - 2 * x)


def track(keys: list[tuple[float, float]], t: float) -> float:
    """The value at `t` of a path through `keys` (time, value), eased between each two."""
    if t <= keys[0][0]:
        return keys[0][1]
    for (t0, a), (t1, b) in pairwise(keys):
        if t <= t1:
            return a + (b - a) * ease((t - t0) / (t1 - t0)) if t1 > t0 else b
    return keys[-1][1]


class View:
    """A 16:10 window on the image grid: its top-left corner and its width, in grid pixels."""

    def __init__(self, x0: float, y0: float, w: float):
        self.x0, self.y0, self.s = x0, y0, W / w
        self.box = (x0, y0, x0 + w, y0 + w * H / W)

    def at(self, x: float, y: float) -> tuple[float, float]:
        """A grid pixel's centre, in frame pixels."""
        return (x + 0.5 - self.x0) * self.s, (y + 0.5 - self.y0) * self.s

    def _crop(self, im: Image.Image, how) -> Image.Image:
        x0, y0, x1, y1 = self.box
        px, py = max(0, -x0), max(0, -y0)
        qx, qy = max(0, x1 - im.width), max(0, y1 - im.height)
        if px or py or qx or qy:  # the window reaches past the image: black around it
            big = Image.new(
                im.mode, (round(im.width + px + qx + 1), round(im.height + py + qy + 1))
            )
            px, py = int(np.ceil(px)), int(np.ceil(py))
            big.paste(im, (px, py))
            im, x0, y0, x1, y1 = big, x0 + px, y0 + py, x1 + px, y1 + py
        return im.resize((W, H), how, box=(x0, y0, min(x1, im.width), min(y1, im.height)))

    def image(self, a: np.ndarray) -> np.ndarray:
        im = Image.fromarray(a).convert("RGB")
        return np.asarray(self._crop(im, Image.LANCZOS)).astype(np.float32)

    def mask(self, m: np.ndarray) -> np.ndarray:
        """A mask at frame size as coverage 0..1, its edge smooth instead of stepped."""
        soft = ndimage.gaussian_filter(m.astype(np.float32), 0.6)
        im = self._crop(Image.fromarray(soft), Image.BICUBIC)
        return np.clip((np.asarray(im) - 0.5) * self.s * 1.2 + 0.5, 0, 1)


def paint(img: np.ndarray, cover: np.ndarray, colour, fill=0.42, edge=2.0, alpha=1.0) -> None:
    """A mask over the image, in place: a flat tint and a solid line along its edge."""
    if alpha <= 0 or not cover.any():
        return
    inner = np.clip(ndimage.distance_transform_edt(cover > 0.5) - edge + 0.5, 0, 1)
    a = (cover * (fill * inner + 0.95 * (1 - inner)) * alpha)[..., None]
    img += (np.array(colour, np.float32) - img) * a


def grown(cover: np.ndarray, seeds: list[tuple[float, float]], share: float) -> np.ndarray:
    """The part of a mask a front starting at `seeds` (frame pixels) has reached."""
    if share >= 1 or not cover.any():
        return cover
    free = np.ones((H, W), bool)
    for x, y in seeds:
        free[int(np.clip(y, 0, H - 1)), int(np.clip(x, 0, W - 1))] = False
    far = ndimage.distance_transform_edt(free)
    reach = far[cover > 0.5].max() * ease(share) if (cover > 0.5).any() else 0
    return cover * np.clip((reach - far) / 6 + 0.5, 0, 1)


class Marks:
    """The marks over a frame: the prompts, the pointer, the slice bar."""

    def __init__(self):
        self.im = Image.new("RGBA", (W * S, H * S))
        self.d = ImageDraw.Draw(self.im)

    def line(self, pts, share: float, colour=(255, 255, 255)) -> None:
        pts = along(pts, share)
        if len(pts) < 2:
            return
        p = [(x * S, y * S) for x, y in pts]
        self.d.line(p, fill=(0, 0, 0, 255), width=9 * S, joint="curve")
        self.d.line(p, fill=(*colour, 255), width=5 * S, joint="curve")

    def square(self, x: float, y: float) -> None:
        for r, c in ((9, 0), (7, 255), (3, 0)):
            self.d.rectangle(
                ((x - r) * S, (y - r) * S, (x + r) * S, (y + r) * S), fill=(c, c, c, 255)
            )

    def rect(self, a, b) -> None:
        x0, x1 = sorted((a[0] * S, b[0] * S))
        y0, y1 = sorted((a[1] * S, b[1] * S))
        self.d.rectangle(
            (x0 - 2 * S, y0 - 2 * S, x1 + 2 * S, y1 + 2 * S), outline="black", width=7 * S
        )
        self.d.rectangle((x0, y0, x1, y1), outline="white", width=3 * S)

    def pointer(self, x: float, y: float, colour, ring: float | None) -> None:
        if ring is not None and 0 <= ring < 1:
            r = 10 + 34 * ease(ring)
            a = round(255 * (1 - ring))
            self.d.ellipse(
                ((x - r) * S, (y - r) * S, (x + r) * S, (y + r) * S),
                outline=(*colour, a),
                width=4 * S,
            )
        k = 1.35 * S
        shape = [(0, 0), (0, 22), (6.5, 16.5), (11, 26), (15.5, 24), (11, 15), (19.5, 15)]
        p = [(x * S + a * k, y * S + b * k) for a, b in shape]
        self.d.polygon(p, fill=(*colour, 255))
        self.d.line([*p, p[0], p[1]], fill=(0, 0, 0, 255), width=round(2.4 * S), joint="curve")

    def bar(self, n: int, now: float, spans, vertical: bool) -> None:
        """The stack's (or the clip's) length, where masks are on it, and the place shown."""
        length = (H if vertical else W) - 120
        across = (W if vertical else H) - 34

        def box(a: float, b: float, lo: float, hi: float):
            p, q = 60 + length * a / n, 60 + length * b / n
            c = (across + lo, p, across + hi, q) if vertical else (p, across + lo, q, across + hi)
            return [v * S for v in c]

        self.d.rectangle(box(0, n, -7, 9), fill=(0, 0, 0, 150))
        self.d.rectangle(box(0, n, 0, 2), fill=(255, 255, 255, 110))
        for k, (on, colour) in enumerate(spans):
            for a, b in on:
                self.d.rectangle(box(a, b, -4 + 5 * k, 5 * k), fill=(*colour, 255))
        p = 60 + length * (now + 0.5) / n
        r = (
            (across - 12, p - 2.5, across + 14, p + 2.5)
            if vertical
            else (p - 2.5, across - 12, p + 2.5, across + 14)
        )
        self.d.rectangle([v * S for v in r], fill="white")

    def over(self, img: np.ndarray) -> np.ndarray:
        m = np.asarray(self.im.resize((W, H), Image.LANCZOS)).astype(np.float32)
        a = m[..., 3:] / 255
        return np.clip(img * (1 - a) + m[..., :3] * a, 0, 255).astype(np.uint8)


def along(pts, share: float):
    """The first `share` of a polyline."""
    if share >= 1:
        return list(pts)
    p = np.array(pts, float)
    step = np.hypot(*np.diff(p, axis=0).T)
    left = step.sum() * max(share, 0)
    out = [tuple(p[0])]
    for k, d in enumerate(step):
        if left <= 0:
            break
        out.append(tuple(p[k] + (p[k + 1] - p[k]) * min(1, left / d)))
        left -= d
    return out


def spans(present: np.ndarray) -> list[tuple[int, int]]:
    edges = np.flatnonzero(np.diff(np.r_[0, present.astype(int), 0]))
    return list(zip(edges[::2].tolist(), edges[1::2].tolist(), strict=True))


def spread(on, from_: int, share: float) -> list[tuple[float, float]]:
    """The part of the slices a new mask covers that is lit, growing from the prompted one."""
    e = ease(share)
    return [
        (from_ + (a - from_) * e, from_ + (b - from_) * e) if a <= from_ <= b else (a, b)
        for a, b in on
        if share >= 1 or a <= from_ <= b
    ]


class Run:
    """An agent run's masks after its prompts, on its own grid."""

    def __init__(self, case: str, token: str):
        found = sorted((WORK / "cases" / case).glob(f"agent-replay-*-{token}-*.json.gz"))
        require(len(found) == 1, f"{case}: {len(found)} runs of {token}")
        self.replay = load_replay(found[0])
        self.n, self.h, self.w = self.replay["grid"]["shape"]
        self.prompts = [s for s in self.replay["steps"] if s["kind"] == "prompt"]

    def prompt(self, name: str, k: int) -> tuple[list, np.ndarray]:
        """The `k`-th prompt on an object: its points [slice, row, column] and the mask after it."""
        ids = [i for i, o in enumerate(self.replay["objects"]) if o["name"] == name]
        steps = [s for s in self.prompts if s["object"] in ids]
        mask = np.stack([mask_plane(steps[k]["mask"], a, (self.h, self.w)) for a in range(self.n)])
        return steps[k]["points"], mask


def scan(name: str) -> np.ndarray:
    return np.asarray(nib.load(WORK / "data" / name).dataobj).transpose(2, 1, 0)


def grey(vol: np.ndarray, window) -> np.ndarray:
    return (windowed(vol, window) * 255).astype(np.uint8)


# Each clip returns (seconds, the still's moment, frame(t) -> RGB array). The last FADE seconds
# take the masks away, on the slice the clip starts on, so it loops without a jump.
FADE = 0.4


def nninteractive():
    run = Run("HCC_054", "opus")
    vol = grey(scan("HCC_054_0000.nii.gz"), run.replay["window"])
    view = View(-46, 50, 604)
    line, liver = run.prompt("liver", 0)
    box, tumour = run.prompt("tumour", 0)
    pts = [view.at(p[2], p[1]) for p in line]
    a, b = (view.at(p[2], p[1]) for p in box)
    k1, k2 = line[0][0], box[0][0]
    end = 10.4
    slices = [
        (0, 72),
        (0.2, 72),
        (1.4, k1),
        (3.7, k1),
        (5.0, 30),
        (6.6, k2),
        (8.7, k2),
        (9.2, 42),
        (end - FADE, 72),
    ]
    hand = [
        (0.9, (900, 640)),
        (1.6, pts[0]),
        (2.7, pts[-1]),
        (3.3, (560, 640)),
        (6.3, (560, 640)),
        (6.9, a),
        (7.6, b),
        (8.4, (640, 660)),
    ]
    centre = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)

    def frame(t: float) -> np.ndarray:
        k = round(track(slices, t))
        img = view.image(vol[k])
        keep = min(1, max(0, (end - t) / FADE))
        lv = min(1, (t - 2.9) / 0.55)
        tm = min(1, (t - 7.8) / 0.45)
        cut = liver[k] & ~tumour[k] if tm > 0 else liver[k]
        if lv > 0:
            paint(img, grown(view.mask(cut), pts, lv), CORAL, alpha=keep)
        if tm > 0:
            paint(img, grown(view.mask(tumour[k]), [centre], tm), AMBER, 0.55, alpha=keep)
        m = Marks()
        if 1.6 <= t < 3.7:
            m.line(pts, (t - 1.6) / 1.1)
        if 6.9 <= t < 8.7:
            m.rect(a, (track([(6.9, a[0]), (7.6, b[0])], t), track([(6.9, a[1]), (7.6, b[1])], t)))
        lit = []
        if lv > 0 and keep == 1:
            lit.append((spread(spans(liver.any((1, 2))), k1, lv), CORAL))
        if tm > 0 and keep == 1:
            lit.append((spread(spans(tumour.any((1, 2))), k2, tm), AMBER))
        m.bar(run.n, k, lit, vertical=True)
        if 0.9 <= t < 8.8:
            m.pointer(*hand_at(hand, t), READER, None)
        return m.over(img)

    return end, 8.6, frame


def hand_at(keys, t: float) -> tuple[float, float]:
    return tuple(track([(at, p[i]) for at, p in keys], t) for i in (0, 1))


def sam3():
    run = Run("V0028", "opus")
    raw = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(WORK / "data" / "video52_00400.mp4"),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
        ],
        capture_output=True,
        check=True,
    ).stdout
    clip = np.frombuffer(raw, np.uint8).reshape(-1, run.h, run.w, 3)
    require(len(clip) == run.n, f"clip of {len(clip)} frames")
    view = View(57, 0, 768)
    pa, bladder = run.prompt("gallbladder", 0)
    pb, tool = run.prompt("grasper", 0)
    a, b = view.at(pa[0][2], pa[0][1]), view.at(pb[0][2], pb[0][1])
    at = pa[0][0]  # both clicks are on this frame
    start, rate = 14, FPS / 2
    t0 = (at - start) / rate  # the clip reaches the frame
    ca, cb = t0 + 0.8, t0 + 2.0  # the two clicks
    go = cb + 1.0
    t1 = go + (run.n - 1 - at) / rate
    end = t1 + start / rate + FADE

    def frame(t: float) -> np.ndarray:
        if t < go:
            k = min(at, start + int(t * rate))
        elif t < t1:
            k = at + int((t - go) * rate)
        else:
            k = min(start, int((t - t1) * rate))
        img = view.image(clip[k])
        keep = min(1, max(0, (end - t) / FADE))
        ga, gb = min(1, (t - ca - 0.15) / 0.5), min(1, (t - cb - 0.15) / 0.5)
        if ga > 0:
            paint(img, grown(view.mask(bladder[k]), [a], ga), BLUE, 0.45, alpha=keep)
        if gb > 0:
            paint(img, grown(view.mask(tool[k]), [b], gb), AMBER, 0.5, alpha=keep)
        m = Marks()
        lit = []
        if ga > 0 and keep == 1:
            lit.append((spread(spans(bladder.any((1, 2))), at, (t - ca - 0.15) / 0.9), BLUE))
        if gb > 0 and keep == 1:
            lit.append((spread(spans(tool.any((1, 2))), at, (t - cb - 0.15) / 0.9), AMBER))
        m.bar(run.n, k, lit, vertical=False)
        for click, p in ((ca, a), (cb, b)):
            if click <= t < go:
                m.square(*p)
        hand = [
            (t0 - 0.7, (980, 700)),
            (ca - 0.05, a),
            (ca + 0.35, a),
            (cb - 0.05, b),
            (cb + 0.3, b),
            (go + 0.5, (1150, 640)),
        ]
        if t0 - 0.7 <= t < go + 0.6:
            ring = (t - ca) / 0.5 if t < cb else (t - cb) / 0.5
            m.pointer(*hand_at(hand, t), READER, ring)
        return m.over(img)

    return end, go + 0.8, frame


def agent():
    run = Run("C4_19", "opus")
    vol = grey(scan("C4_19_0000.nii.gz"), (0, 900))
    view = View(0, 78, 320)
    line, first = run.prompt("tumour", 0)
    point, last = run.prompt("tumour", 1)
    pts = [view.at(p[2], p[1]) for p in line]
    k1, k2 = line[0][0], point[0][0]
    q = view.at(point[0][2], point[0][1])
    end = 10.0
    slices = [
        (0, 9),
        (0.2, 9),
        (1.3, 21),
        (2.2, k1),
        (4.6, k1),
        (5.3, 12),
        (6.3, k2),
        (7.7, k2),
        (8.6, 14),
        (9.0, 14),
        (end - FADE, 9),
    ]
    hand = [
        (0, (760, 520)),
        (1.3, (820, 380)),
        (2.4, pts[0]),
        (3.3, pts[-1]),
        (4.2, (640, 560)),
        (6.2, (640, 560)),
        (6.75, q),
        (7.2, q),
        (8.2, (760, 520)),
    ]

    def frame(t: float) -> np.ndarray:
        k = round(track(slices, t))
        img = view.image(vol[k])
        keep = min(1, max(0, (end - t) / FADE))
        one, two = min(1, (t - 3.5) / 0.5), min(1, (t - 6.95) / 0.5)
        if one > 0:
            cover = grown(view.mask(first[k]), pts, one) if two < 1 else view.mask(last[k])
            if 0 < two < 1:
                cover = np.maximum(cover, grown(view.mask(last[k]), [q], two))
            paint(img, cover, CORAL, 0.45, alpha=keep)
        m = Marks()
        if 2.4 <= t < 4.4:
            m.line(pts, (t - 2.4) / 0.9)
        if 6.8 <= t < 7.7:
            m.square(*q)
        if one > 0 and keep == 1:
            now = last if two > 0 else first
            m.bar(run.n, k, [(spread(spans(now.any((1, 2))), k1, one), CORAL)], vertical=True)
        else:
            m.bar(run.n, k, [], vertical=True)
        m.pointer(*hand_at(hand, t), AGENT, (t - 6.8) / 0.5 if t > 6.8 else None)
        return m.over(img)

    return end, 8.8, frame


def cbct():
    """ToothFairy3's reference labels on the scan, wiped in at once, then the stack scrolled."""
    case = "ToothFairy3S_0013"
    vol = scan(f"{case}_0000.nii.gz")
    lab = np.asarray(nib.load(TF3 / "labelsTr" / f"{case}.nii.gz").dataobj).transpose(2, 1, 0)
    require(vol.shape == lab.shape, f"scan {vol.shape} and labels {lab.shape}")
    vol = grey(vol, (-600, 2000))
    view = View(*CBCT_VIEW)
    groups = [
        (VIOLET, 0.22, [1, 2]),
        (AMBER, 0.35, [5, 6]),
        (TEAL, 0.4, [7]),
        (CORAL, 0.75, [3, 4, 103, 104, 105]),
    ]
    for colour, kinds in ((SKY, (1, 2)), (AMBER, (3,)), (PINK, (4, 5)), (CYAN, (6, 7, 8))):
        for parity in (0, 1):  # neighbours apart, so each tooth keeps its own edge
            ids = [q * 10 + n for q in (1, 2, 3, 4) for n in kinds if n % 2 == parity]
            groups.append((colour, 0.5, ids))
    groups.append((CORAL, 0.75, list(range(111, 149))))  # the pulp chambers
    a, b, c = CBCT_SLICES
    end = 9.6
    slices = [(0, a), (2.6, a), (5.2, b), (5.5, b), (8.3, c), (end - FADE, a)]
    column = np.arange(W)[None, :]

    def frame(t: float) -> np.ndarray:
        k = round(track(slices, t))
        img = view.image(vol[k])
        keep = min(1, max(0, (end - t) / FADE))
        front = -40 + (W + 80) * ease((t - 0.7) / 1.3)
        if t > 0.7:
            wiped = np.clip((front - column) / 4, 0, 1)
            for colour, fill, ids in groups:
                paint(img, view.mask(np.isin(lab[k], ids)) * wiped, colour, fill, alpha=keep)
        m = Marks()
        if 0.7 < t < 2.0:
            m.d.rectangle([(front - 1.5) * S, 0, (front + 1.5) * S, H * S], fill="white")
        m.bar(
            len(vol),
            k,
            [(spans(lab.any((1, 2))), SKY)] if t >= 2.0 and keep == 1 else [],
            vertical=True,
        )
        return m.over(img)

    return end, 2.6, frame


CBCT_VIEW = (-32, 6, 540)
CBCT_SLICES = (62, 135, 38)
# AV1 and H.264 quality: the grainy scans need a coarser one for the same weight.
QUALITY = {"nninteractive": (55, 33), "sam3": (46, 28), "cbct": (44, 27), "agent": (50, 31)}
CLIPS = {"nninteractive": nninteractive, "sam3": sam3, "cbct": cbct, "agent": agent}


def encode(name: str, end: float, still: float, frame) -> None:
    raw = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{W}x{H}",
        "-r",
        str(FPS),
        "-i",
        "-",
    ]
    bt709 = [
        "-vf",
        "scale=out_color_matrix=bt709:out_range=tv",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-an",
    ]
    lossless = OUT / f".{name}.mkv"
    sink = subprocess.Popen(
        [*raw, "-c:v", "libx264rgb", "-qp", "0", "-preset", "ultrafast", str(lossless)],
        stdin=subprocess.PIPE,
    )
    for i in range(round(end * FPS)):
        sink.stdin.write(frame(i / FPS).tobytes())
    sink.stdin.close()
    require(sink.wait() == 0, "ffmpeg failed")
    for args in (
        [
            "-c:v",
            "libsvtav1",
            "-preset",
            "3",
            "-crf",
            str(QUALITY[name][0]),
            "-pix_fmt",
            "yuv420p10le",
            str(OUT / f"{name}.webm"),
        ],
        [
            "-c:v",
            "libx264",
            "-preset",
            "veryslow",
            "-crf",
            str(QUALITY[name][1]),
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(OUT / f"{name}.mp4"),
        ],
    ):
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", str(lossless), *bt709, *args], check=True
        )
    lossless.unlink()
    end_state = Image.fromarray(frame(still))
    for size, tag in ((W, ""), (800, "-800")):
        im = end_state.resize((size, size * H // W), Image.LANCZOS)
        im.save(OUT / f"{name}{tag}.avif", quality=62, speed=2)
        im.save(OUT / f"{name}{tag}.webp", quality=80, method=6)
    for path in sorted(OUT.glob(f"{name}*")):
        print(f"{path.stat().st_size / 1024:7.0f} KB  {path.name}")


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for clip in sys.argv[1:] or CLIPS:
        encode(clip, *CLIPS[clip]())
