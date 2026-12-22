"""Build the pictures of the home page's privacy section (`public/privacy/`).

    <venv>/bin/python -I scripts/privacy/build.py   # the venv of scripts/render3d/README.md

Run from `apps/landing`. Needs numpy, scipy, Pillow (with WebP) and openssl. Everything comes from
material the site already ships: one CT slice of the liver replays (`public/replays/liver/`,
HCC_054 of HCC-TACE-Seg, CC BY 4.0) and the masks the study's Claude Opus 5.5 run left on it.

- `scan.webp`: the slice, cropped to the body, the scanner's table left out, with black above it for
  the header fields the page writes there (an invented patient's).
- `labels.webp`: the run's masks on it (liver, tumour, portal vein) as outlines over a light fill.
- `cipher.webp`: those pixels encrypted (ChaCha20, a throwaway key): the first bytes, one grey per
  byte at eight levels, as a small tile the page repeats. The product's format (YGG1) uses the same
  family of ciphers; this is a picture of ciphertext, not a YGG1 file.
"""

import json
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

LANDING = Path(__file__).resolve().parents[2]
LIVER = LANDING / "public" / "replays" / "liver"
OUT = LANDING / "public" / "privacy"
SLICE, LABELS = 53, {"1": (0x00, 0x91, 0xFF), "2": (0xFF, 0xB2, 0x24), "3": (0x12, 0xA5, 0x94)}
LEFT, TOP, WIDTH, HEIGHT = 28, -66, 448, 504  # the crop; above the slice there is only black
TILE = (224, 252)


def body(a: np.ndarray) -> np.ndarray:
    """The slice without the scanner's table: its largest piece, everything else black."""
    soft = ndimage.gaussian_filter(a.astype(np.float32), 2.5)
    pieces, _ = ndimage.label(ndimage.binary_opening(soft > 12, iterations=4))
    largest = pieces == np.argmax(np.bincount(pieces.ravel())[1:]) + 1
    largest = ndimage.binary_fill_holes(ndimage.binary_closing(largest, iterations=6))
    return np.where(largest, a, 0).astype(np.uint8)


def crop(a: np.ndarray) -> np.ndarray:
    pad = np.zeros((-TOP, *a.shape[1:]), a.dtype)
    return np.concatenate([pad, a])[:HEIGHT, LEFT : LEFT + WIDTH]


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    scan = crop(body(np.asarray(Image.open(LIVER / f"s{SLICE:03d}.webp").convert("L"))))
    Image.fromarray(scan).save(OUT / "scan.webp", quality=86, method=6)

    run = json.loads((LIVER / "opus.json").read_text())
    mask = next(
        run["masks"][f["mask"]]
        for f in reversed(run["frames"])
        if f["slice"] == SLICE and f["mask"] is not None and len(run["masks"][f["mask"]]) == 3
    )
    out = np.zeros((HEIGHT * 2, WIDTH * 2, 4), np.uint8)
    for label, colour in LABELS.items():
        plane = np.zeros((run["height"], run["width"]), np.float32)
        runs = mask[label]
        for k in range(0, len(runs), 3):
            row, col, length = runs[k : k + 3]
            plane[row, col : col + length] = 1
        # Twice the size, its steps smoothed, so the outline is a line and not a staircase.
        big = ndimage.zoom(ndimage.gaussian_filter(crop(plane), 0.9), 2, order=1) > 0.5
        edge = big & ~ndimage.binary_erosion(big, iterations=3)
        out[big] = (*colour, 56)
        out[edge] = (*colour, 255)
    Image.fromarray(out).save(OUT / "labels.webp", quality=80, method=6)

    cipher = subprocess.run(  # noqa: S603
        ["openssl", "enc", "-chacha20", "-K", "5a" * 32, "-iv", "00" * 16],  # noqa: S607
        input=scan.tobytes(),
        stdout=subprocess.PIPE,
        check=True,
    ).stdout
    w, h = TILE
    noise = np.frombuffer(cipher, np.uint8)[: w * h].reshape(h, w) >> 5
    Image.fromarray((noise * 19 + 4).astype(np.uint8)).save(
        OUT / "cipher.webp", lossless=True, quality=100, method=6
    )
    for path in sorted(OUT.iterdir()):
        print(path.name, f"{path.stat().st_size / 1024:.0f} KB")


if __name__ == "__main__":
    main()
