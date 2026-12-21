"""Build the pictures of the home page's capability boxes (`public/capabilities/`).

    <venv>/bin/python -I scripts/capabilities/build.py   # the venv of scripts/render3d/README.md

Run from `apps/landing`. Needs numpy, scipy and Pillow (with WebP), and ffmpeg for one video frame.
Everything is built from material the site already ships, so it can be re-run from a checkout:

- `public/replays/<case>/`: the replay player's real agent runs on public cases (built by
  `scripts/replays/build.py`): each slice or frame the agent read, and the run's masks on it.
- `scripts/capabilities/turn-opus.webm`: a VTK voxel rendering of the same Opus run on HCC_054
  (the home page's hero until December 2026, kept here as this script's input).

What is real: every image is a slice or frame of a public case, every mask is the run's own mask on
that slice, voxel for voxel, and every prompt mark is at the run's coordinates. Only crops, scaling,
the colours of the label palette and the coarse cells the masks resolve from are added.

Writes, per picture, 512 x 320 WebP layers (a 16:10 box at 2x up to 256 CSS px wide) and
`src/data/capability-art.json`: the layers and where the marks sit, as shares of the box.
"""

import json
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

HERE = Path(__file__).resolve().parent
LANDING = HERE.parents[1]
REPLAYS = LANDING / "public" / "replays"
OUT = LANDING / "public" / "capabilities"
ART = LANDING / "src" / "data" / "capability-art.json"
W, H = 512, 320

# `--ygg-label-1..8`, the order the replays colour their objects in.
LABELS = [
    (0xE5, 0x48, 0x4D),
    (0x00, 0x91, 0xFF),
    (0xFF, 0xB2, 0x24),
    (0x8E, 0x4E, 0xC6),
    (0x30, 0xA4, 0x6C),
    (0xF7, 0x68, 0x08),
    (0xE9, 0x3D, 0x82),
    (0x12, 0xA5, 0x94),
]
FILL = 0.6  # a mask's fill over the image
EDGE = 2  # its edge, px at 2x
CELLS = (32, 16)  # the coarse cells a new mask resolves from, px at 2x (as in the replay player)


def require(condition: bool, message: str) -> None:
    """Stop with `message` unless the run is the one the picture was drawn from."""
    if not condition:
        raise SystemExit(message)


def run_of(case: str, token: str) -> tuple[dict, dict]:
    return (
        json.loads((REPLAYS / case / "index.json").read_text()),
        json.loads((REPLAYS / case / f"{token}.json").read_text()),
    )


def step(run: dict, n: int) -> dict:
    return next(f for f in run["frames"] if f["n"] == n)


def label_plane(run: dict, mask: int, label: int) -> np.ndarray:
    """One label of a run's mask, on the run's grid, as a bool [row, col] array."""
    out = np.zeros((run["height"], run["width"]), bool)
    runs = run["masks"][mask].get(str(label), [])
    for k in range(0, len(runs), 3):
        row, col, length = runs[k : k + 3]
        out[row, col : col + length] = True
    return out


class Crop:
    """A 16:10 window on the run's grid, `x0, y0` and width `w` in run pixels, scaled to W x H."""

    def __init__(self, x0: float, y0: float, w: float):
        self.x0, self.y0, self.w = x0, y0, w
        self.h = w * H / W
        self.s = W / w

    def share(self, x: float, y: float) -> list[float]:
        """A run point (pixel centre) as shares of the box, rounded for the page."""
        return [round((x + 0.5 - self.x0) / self.w, 4), round((y + 0.5 - self.y0) / self.h, 4)]

    def image(self, path: Path, run: dict) -> Image.Image:
        """The slice or frame, as shown: its file may be stored at another size than the grid."""
        img = Image.open(path).convert("RGB")
        k = img.width / run["width"]
        box = (self.x0 * k, self.y0 * k, (self.x0 + self.w) * k, (self.y0 + self.h) * k)
        return img.resize((W, H), Image.LANCZOS, box=box)

    def mask(self, plane: np.ndarray) -> np.ndarray:
        img = Image.fromarray(plane.astype(np.uint8) * 255)
        box = (self.x0, self.y0, self.x0 + self.w, self.y0 + self.h)
        return np.asarray(img.resize((W, H), Image.BILINEAR, box=box)) >= 128


def rgba(mask: np.ndarray, colour: tuple[int, int, int], fill: float, edge: int) -> Image.Image:
    """A mask as a flat fill with a solid edge `edge` px wide (0: no edge)."""
    out = np.zeros((H, W, 4), np.uint8)
    out[mask] = (*colour, round(255 * fill))
    if edge:
        rim = mask & ~ndimage.binary_erosion(mask, iterations=edge, border_value=0)
        out[rim] = (*colour, 255)
    return Image.fromarray(out, "RGBA")


def coarse(mask: np.ndarray, cell: int) -> np.ndarray:
    """The mask in square cells: a cell is on if at least a third of it is."""
    h, w = H // cell, W // cell
    share = mask[: h * cell, : w * cell].reshape(h, cell, w, cell).mean(axis=(1, 3))
    return np.kron(share >= 1 / 3, np.ones((cell, cell), bool))


def save(img: Image.Image, name: str, quality: int = 80) -> str:
    path = OUT / f"{name}.webp"
    if img.mode == "RGBA":
        img.save(path, "WEBP", lossless=True, method=6)
    else:
        img.save(path, "WEBP", quality=quality, method=6)
    return path.name


def resolving(name: str, mask: np.ndarray, colour: tuple[int, int, int]) -> list[str]:
    """A mask and the coarse cells it resolves from, coarsest first."""
    files = [save(rgba(coarse(mask, c), colour, FILL, 0), f"{name}-c{c}") for c in CELLS]
    return [*files, save(rgba(mask, colour, FILL, EDGE), name)]


def click() -> dict:
    """One click on the gallbladder in a frame of a laparoscopic clip, and SAM 3's mask from it."""
    case, run = run_of("video", "opus")
    s = step(run, 16)  # Opus's one positive point on the gallbladder, frame 40
    require(
        s["kind"] == "prompt" and s["object"] == "gallbladder" and len(s["points"]) == 1,
        "not the gallbladder click",
    )
    label = [t["id"] for t in case["targets"]].index("gallbladder") + 1
    crop = Crop(136, 112, 584)
    base = save(crop.image(REPLAYS / "video" / case["images"][str(s["slice"])], run), "click", 78)
    mask = crop.mask(label_plane(run, s["mask"], label))
    return {
        "base": base,
        "mask": resolving("click-mask", mask, LABELS[label - 1]),
        "point": crop.share(*s["points"][0]),
        "source": {"case": case["case"], "run": run["model"], "step": s["n"], "frame": s["slice"]},
    }


def scribble() -> dict:
    """A scribble on a CT slice's liver, nnInteractive's mask from it, and the same liver in 3D."""
    case, run = run_of("liver", "opus")
    s = step(run, 6)  # Opus's first scribble, slice 55
    require(
        s["kind"] == "prompt" and s["tool"] == "scribble" and s["object"] == "liver",
        "not the liver scribble",
    )
    crop = Crop(56, 108, 420)
    base = save(
        crop.image(REPLAYS / "liver" / case["images"][str(s["slice"])], run), "scribble", 76
    )
    mask = crop.mask(label_plane(run, s["mask"], 1))

    # The 3D view: the hero's turntable of this run, once the liver is committed and before the
    # tumour (its captions: liver at 3.9 s, tumour at 7.8 s). True black around it, 2:3 like its
    # panel.
    panel_w = round(W * 0.4)
    with tempfile.TemporaryDirectory() as tmp:
        frame = Path(tmp) / "frame.png"
        subprocess.run(  # noqa: S603 - ffmpeg found on PATH, fixed arguments
            [  # noqa: S607
                "ffmpeg",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                "6",
                "-i",
                str(HERE / "turn-opus.webm"),
                "-frames:v",
                "1",
                str(frame),
            ],
            check=True,
        )
        render = Image.open(frame).convert("RGB")
    x0, x1, y0, y1 = 200, 950, 25, 795  # the liver and the ribs over it, in the 1200 x 800 frame
    piece = render.crop((x0, y0, x1, y1))
    side = Image.new("RGB", (x1 - x0, round((x1 - x0) * H / panel_w)), (0, 0, 0))
    side.paste(piece, (0, (side.height - piece.height) // 2))
    pixels = np.asarray(side).copy()
    pixels[pixels.max(axis=2) < 14] = 0  # the encoder's near-black is black
    side = Image.fromarray(pixels).resize((panel_w, H), Image.LANCZOS)
    return {
        "base": base,
        "mask": resolving("scribble-mask", mask, LABELS[0]),
        "line": [crop.share(x, y) for x, y in s["points"]],
        "render": save(side, "scribble-3d", 74),
        "renderShare": round(panel_w / W, 4),
        "source": {
            "case": case["case"],
            "run": run["model"],
            "step": s["n"],
            "slice": s["slice"],
            "render": "turn-opus.webm at 6 s",
        },
    }


def auto() -> dict:
    """Several structures of a dental CBCT slice, each outlined in its label colour, no prompt."""
    case, run = run_of("dental", "gpt-6-luna")
    s = step(run, 337)  # slice 110, after the lower left first molar: six objects on it
    ids = [t["id"] for t in case["targets"]]
    # Outlined one by one, largest first; the upper jaw's sliver on this slice is left out.
    order = ["lower-jawbone", "tooth-36", "left-iac", "right-iac", "pharynx"]
    crop = Crop(0, 36, 462)
    base = save(crop.image(REPLAYS / "dental" / case["images"][str(s["slice"])], run), "auto", 78)
    outlines = []
    for obj in order:
        label = ids.index(obj) + 1
        mask = crop.mask(label_plane(run, s["mask"], label))
        outlines.append(save(rgba(mask, LABELS[label - 1], 0.3, 3), f"auto-{obj}"))
    return {
        "base": base,
        "outlines": outlines,
        "source": {"case": case["case"], "run": run["model"], "step": s["n"], "slice": s["slice"]},
    }


def agent() -> dict:
    """The agent's pointer on a bladder MRI slice, where it found the tumour, and its mask."""
    case, run = run_of("bladder", "opus")
    s = step(run, 7)  # Opus's scribble on the tumour, slice 15
    require(s["kind"] == "prompt" and s["object"] == "tumour", "not the tumour prompt")
    crop = Crop(44, 84, 232)
    base = save(crop.image(REPLAYS / "bladder" / case["images"][str(s["slice"])], run), "agent", 80)
    mask = crop.mask(label_plane(run, s["mask"], 1))
    return {
        "base": base,
        "mask": resolving("agent-mask", mask, LABELS[0]),
        "pointer": crop.share(*s["points"][len(s["points"]) // 2]),
        "source": {
            "case": case["case"],
            "run": run["model"],
            "step": s["n"],
            "slice": s["slice"],
            "said": step(run, 4)["text"],
        },
    }


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for old in OUT.glob("*.webp"):
        old.unlink()
    art = {
        "width": W,
        "height": H,
        "click": click(),
        "scribble": scribble(),
        "auto": auto(),
        "agent": agent(),
    }
    ART.write_text(json.dumps(art, indent=2, ensure_ascii=False) + "\n")
    for path in sorted(OUT.glob("*.webp")):
        print(f"{path.stat().st_size / 1024:6.1f} KB  {path.name}")


if __name__ == "__main__":
    main()
