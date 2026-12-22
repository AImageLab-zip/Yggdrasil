"""Encode the hero's stills for the web: AVIF and WebP, at full size and at half size.

    python encode_stills.py <name.png> <out dir>

Writes <out>/<name>.avif, .webp (the PNG's size) and <name>-800.avif, .webp (800 px wide).
"""

import sys
from pathlib import Path

from PIL import Image

AVIF_QUALITY = {"full": 70, "half": 68}
WEBP_QUALITY = 85


def main():
    src, out = Path(sys.argv[1]), Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    im = Image.open(src).convert("RGB")
    half = im.resize((800, round(800 * im.height / im.width)), Image.LANCZOS)
    for img, suffix, size in ((im, "", "full"), (half, "-800", "half")):
        # Names may hold dots (final-gpt-6.1-sol): append the extension, never replace a suffix.
        base = f"{src.stem}{suffix}"
        avif, webp = out / f"{base}.avif", out / f"{base}.webp"
        img.save(avif, quality=AVIF_QUALITY[size], speed=4)
        img.save(webp, quality=WEBP_QUALITY, method=6)
        for path in (avif, webp):
            print(path, f"{path.stat().st_size / 1024:.0f} KB")


if __name__ == "__main__":
    main()
