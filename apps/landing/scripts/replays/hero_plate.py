"""The home page's hero plate: a true-black well with one real CT slice, the agent's real masks
and the last prompt it placed.

    python -I hero_plate.py <work dir> <out.png> [--scale 2]

Source: HCC-TACE-Seg case HCC_054 (The Cancer Imaging Archive, CC BY 4.0), axial slice 52, window
-160..240 HU (the study's); the run of Claude Haiku 5.5 on it (`ygg.agent-replay@1`), as it stood
at its step 29 of 32, the commit of the portal vein: the liver (committed at step 9), the tumour
(step 15) and the portal vein, and the three points of the scribble the vein's mask came from
(step 26, placed after the agent undid its first attempt).

How the picture is derived, and nothing else is done to it:
- One scale everywhere: 1.5 screen px per voxel in a 1212 x 576 px well (the comp's, at a page
  width of 1536 px). The patient's right flank is 406 px from the well's left edge, clear of the
  headline's white blocks; the body is cropped a little at the top.
- The slice is resampled with Lanczos; the masks are drawn voxel for voxel (nearest neighbour) in
  the label colours at 85% opacity, in the order the agent committed them.
- Toward the body's edge the same picture is drawn in square cells of 4, 8 and 16 px (by an
  ellipse around the body: beyond 80%, 88% and 96% of its half-axes). A cell's grey is the mean of
  the slice under it, and it takes a mask's colour when that mask covers most of it.
- The scribble's three points are square markers joined by a line (white with a black core: a
  positive scribble).
No anatomy is generated, painted or retouched.
"""

import sys
from pathlib import Path

import nibabel as nib
import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import LABELS, load_replay, mask_plane, require, windowed

# The well of the comp's first screen, at a page width of 1536 px.
W, H = 1212, 576
REPLAY = "cases/HCC_054/agent-replay-liver-haiku-01a1ccbc-aff3.json.gz"
VOLUME = "data/HCC_054_0000.nii.gz"
SLICE = 52
COMMITS = [(8, "liver"), (14, "tumour"), (28, "portal-vein")]  # steps 9, 15 and 29
PROMPT = 25  # step 26: the scribble the committed vein mask came from
PX_PER_VOXEL = 1.5
SKIN_COL, SKIN_X = 45, 406  # the right flank's skin: voxel column, and px from the well's left
CENTER_ROW, CENTER_Y = 240, 252  # a middle row of the body, and px from the well's top
# The body as an ellipse (voxels): centre column and half-axes, for the coarse cells at its edge.
BODY_COL, BODY_ROW, BODY_A, BODY_B = 257, 245, 212, 195
RINGS = [(0.96, 16), (0.88, 8), (0.80, 4)]  # (from this share of the half-axes outwards, cell px)
MASK_ALPHA = 0.85


def main() -> None:
    work, out = Path(sys.argv[1]), Path(sys.argv[2])
    k = int(sys.argv[sys.argv.index("--scale") + 1]) if "--scale" in sys.argv else 2
    replay = load_replay(work / REPLAY)
    vol = np.asarray(nib.load(work / VOLUME).dataobj).transpose(2, 1, 0)
    require(list(vol.shape) == replay["grid"]["shape"], "the scan is not the replay's grid")
    steps = replay["steps"]
    step = steps[PROMPT]
    require(
        step["kind"] == "prompt" and step["tool"] == "scribble" and step["positive"],
        f"step {PROMPT + 1} is not a positive scribble",
    )
    require(
        replay["objects"][step["object"]]["name"] == "portal-vein",
        f"step {PROMPT + 1} is not on the portal vein",
    )
    # After that scribble nothing but the vein's own commit changes what is shown.
    shown = [
        s["kind"]
        for s in steps[PROMPT + 1 : COMMITS[-1][0] + 1]
        if s["kind"] not in ("look", "view", "say")
    ]
    require(shown == ["commit"], f"steps after the scribble change the plate: {shown}")

    grey = windowed(vol[SLICE], tuple(replay["window"]))
    rows, cols = grey.shape
    # 0 nothing, then one label per committed object, later commits over earlier ones.
    labels = np.zeros(grey.shape, np.uint8)
    for value, (index, name) in enumerate(COMMITS, start=1):
        commit = steps[index]
        require(
            commit["kind"] == "commit" and replay["objects"][commit["object"]]["name"] == name,
            f"step {index + 1} is not the commit of {name}",
        )
        labels[mask_plane(commit["mask"], SLICE, grey.shape)] = value
    colours = np.array([[0, 0, 0], *LABELS[: len(COMMITS)]], np.float32) / 255

    # The whole slice at one scale, placed in the well: smooth greys, labels voxel for voxel.
    s = PX_PER_VOXEL * k
    size = (round(cols * s), round(rows * s))
    left, top = (
        round((SKIN_X - SKIN_COL * PX_PER_VOXEL) * k),
        round((CENTER_Y - CENTER_ROW * PX_PER_VOXEL) * k),
    )
    g_img = Image.new("L", (W * k, H * k), 0)
    g_img.paste(
        Image.fromarray((grey * 255).astype(np.uint8), "L").resize(size, Image.LANCZOS), (left, top)
    )
    l_img = Image.new("L", (W * k, H * k), 0)
    l_img.paste(Image.fromarray(labels, "L").resize(size, Image.NEAREST), (left, top))
    smooth, lab = np.asarray(g_img, np.float32) / 255, np.asarray(l_img)

    def paint(g: np.ndarray, label: np.ndarray) -> np.ndarray:
        rgb = np.repeat(g[..., None], 3, axis=-1)
        on = label > 0
        rgb[on] = MASK_ALPHA * colours[label[on]] + (1 - MASK_ALPHA) * rgb[on]
        return rgb

    canvas = paint(smooth, lab)

    # Coarse cells toward the body's edge. A 16 px block has one cell size, by where its centre is.
    block = 16 * k
    cx = (SKIN_X + (BODY_COL - SKIN_COL) * PX_PER_VOXEL) * k
    cy, ax, ay = (CENTER_Y + (BODY_ROW - CENTER_ROW) * PX_PER_VOXEL) * k, BODY_A * s, BODY_B * s
    for by in range(0, H * k, block):
        for bx in range(0, W * k, block):
            rho = np.hypot((bx + block / 2 - cx) / ax, (by + block / 2 - cy) / ay)
            cell = next((c for share, c in RINGS if rho >= share), None)
            if cell is None:
                continue
            c = cell * k
            for y in range(by, min(by + block, H * k), c):
                for x in range(bx, min(bx + block, W * k), c):
                    g = smooth[y : y + c, x : x + c].mean()
                    label = int(
                        np.bincount(
                            lab[y : y + c, x : x + c].ravel(), minlength=len(colours)
                        ).argmax()
                    )
                    canvas[y : y + c, x : x + c] = paint(
                        np.array([g], np.float32), np.array([label])
                    )[0]

    image = Image.fromarray((np.clip(canvas, 0, 1) * 255).round().astype(np.uint8), "RGB")

    # The scribble: the run's points, joined, each a small square marker.
    draw = ImageDraw.Draw(image)
    points = [
        (
            (SKIN_X + (col + 0.5 - SKIN_COL) * PX_PER_VOXEL) * k,
            (CENTER_Y + (row + 0.5 - CENTER_ROW) * PX_PER_VOXEL) * k,
        )
        for _, row, col in step["points"]
    ]
    draw.line(points, fill=(0, 0, 0), width=4 * k)
    draw.line(points, fill=(255, 255, 255), width=2 * k)
    for x, y in points:
        a, b, c = 7 * k, 6 * k, 2 * k
        draw.rectangle([x - a, y - a, x + a, y + a], fill=(0, 0, 0))
        draw.rectangle([x - b, y - b, x + b, y + b], fill=(255, 255, 255))
        draw.rectangle([x - c, y - c, x + c, y + c], fill=(0, 0, 0))

    out.parent.mkdir(parents=True, exist_ok=True)
    image.save(out, optimize=True)
    print(out, image.size, "points (well px):", [(round(x / k), round(y / k)) for x, y in points])


if __name__ == "__main__":
    main()
