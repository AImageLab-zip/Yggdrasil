"""Draw the Yggdrasil mark: an eye whose iris holds a tree, its leaves small eyes too.

Writes logo.svg (the small drawing, below 32 px high and the favicon), logo-full.svg (32 px high
and up) and logo.png (the full drawing, 1000 px wide) next to this file, and prints both paths for
`packages/ui/src/components/Logo.tsx`. The shapes are authored as strokes and outlined into one
filled path by Inkscape (1.4, on PATH), so every file holds a single `fill-rule="evenodd"` path on
the same 124 x 66 view box.

    python3 docs/brand/mark.py
"""

import math
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
LIGHT, DARK = "#00775b", "#36c9a1"  # signal-600 in each theme (packages/ui/src/tokens.css)
# The eye: pointed corners, drawn on a 112 x 64 sheet; shifted by (6, 1) into the 124 x 66 box so
# the mitred corners of the heavier small drawing fit.
EYE = "M4,32 C24,21 35,4 56,4 C77,4 88,21 108,32 C88,43 77,60 56,60 C35,60 24,43 4,32 Z"
CX, CY = 56, 32

FULL = dict(
    lid=5.5,
    r=21,
    ring=3.6,
    fork=38,
    root=52.5,
    tw=3.2,
    bw=6.5,
    w1=2.6,
    wshrink=0.8,
    main=[-40, 40],
    split=[-24, 24],
    l=6.5,
    shrink=0.75,
    depth=2,
    L=8.5,
    W=3.1,
    crown=6,
)
SMALL = dict(
    lid=9,
    r=22,
    disc=True,
    fork=38,
    root=48,
    tw=4.4,
    bw=6,
    w1=3.6,
    wshrink=0.8,
    main=[-45, 45],
    split=[],
    l=5,
    shrink=0.7,
    depth=1,
    L=11,
    W=4.4,
    crown=4,
)


def inkscape(*args):
    program = shutil.which("inkscape")
    if program is None:
        raise SystemExit("mark.py needs Inkscape on the PATH")
    subprocess.run([program, *args], check=True, capture_output=True)  # noqa: S603


def at(x, y, a, d):
    """The point `d` away from (x, y) at `a` degrees clockwise from straight up."""
    return x + d * math.sin(math.radians(a)), y - d * math.cos(math.radians(a))


def leaf(x, y, a, length, width):
    """An almond leaf (the eye's own shape) from its base, pointing at `a`."""
    tip = at(x, y, a, length)
    c1 = at(*at(x, y, a, length * 0.25), a + 90, width * 0.95)
    c2 = at(*at(x, y, a, length * 0.75), a + 90, width * 0.75)
    c3 = at(*at(x, y, a, length * 0.75), a - 90, width * 0.75)
    c4 = at(*at(x, y, a, length * 0.25), a - 90, width * 0.95)
    f = lambda p: f"{p[0]:.3f},{p[1]:.3f}"  # noqa: E731
    return (
        f'<path stroke="none" d="M{f((x, y))} C{f(c1)} {f(c2)} {f(tip)} '
        f'C{f(c3)} {f(c4)} {f((x, y))} Z"/>'
    )


def tree(v):
    out = []
    fy, tw, bw = v["fork"], v["tw"], v["bw"]
    # A trunk that widens to its foot, standing on the iris.
    out.append(
        f'<path stroke="none" d="M{CX - tw / 2},{fy - 0.8} L{CX + tw / 2},{fy - 0.8} '
        f'L{CX + bw / 2},{v["root"]} L{CX - bw / 2},{v["root"]} Z"/>'
    )

    def branch(x, y, a, length, width, depth):
        sx, sy = at(x, y, a, -0.9)
        ex, ey = at(x, y, a, length)
        out.append(f'<path stroke-width="{width:.3f}" d="M{sx:.3f},{sy:.3f} L{ex:.3f},{ey:.3f}"/>')
        if depth > 1:
            for s in v["split"]:
                branch(ex, ey, a + s, length * v["shrink"], width * v["wshrink"], depth - 1)
        else:
            out.append(leaf(*at(ex, ey, a, -0.9), a, v["L"] + 0.9, v["W"]))

    for a in v["main"]:
        branch(CX, fy, a, v["l"], v["w1"], v["depth"])
    out.append(f'<path stroke-width="{v["w1"] * 0.9:.3f}" d="M{CX},{fy} V{fy - v["crown"]}"/>')
    out.append(leaf(CX, fy - v["crown"] + 0.9, 0, v["L"] + 0.9, v["W"]))
    return "".join(out)


def outline(body):
    """Inkscape: every stroke to a path, then the union of all, as one path."""
    with tempfile.TemporaryDirectory() as tmp:
        src, dst = Path(tmp, "in.svg"), Path(tmp, "out.svg")
        src.write_text(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 112 64"><g fill="#000" '
            'stroke="#000" stroke-linejoin="miter" stroke-miterlimit="10" stroke-linecap="butt">'
            f"{body}</g></svg>"
        )
        inkscape(
            str(src),
            "--actions=select-all;object-to-path;object-stroke-to-path;select-all;path-union",
            "--export-plain-svg",
            f"--export-filename={dst}",
        )
        paths = re.findall(r'\sd="([^"]+)"', dst.read_text())
    if len(paths) != 1:
        raise SystemExit(f"expected one path after the union, got {len(paths)}")
    return paths[0]


def num(x):
    """`x` to two decimals, without trailing zeros or a negative zero."""
    text = f"{x:.2f}".rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def shift(d, dx, dy):
    """Move a path by (dx, dy), rounding to 0.01."""
    arity = {"M": 2, "L": 2, "C": 6, "A": 7, "Z": 0, "z": 0}
    tokens = re.findall(r"[A-Za-z]|-?\d*\.?\d+(?:e-?\d+)?", d)
    out, i, cmd = [], 0, ""
    while i < len(tokens):
        if tokens[i].isalpha():
            cmd = tokens[i]
            out.append(cmd.upper())
            i += 1
            continue
        args = [float(t) for t in tokens[i : i + arity[cmd]]]
        i += arity[cmd]
        if cmd == "A":
            args[5] += dx
            args[6] += dy
            out.append(
                " ".join(
                    [
                        *map(num, args[:3]),
                        str(int(args[3])),
                        str(int(args[4])),
                        num(args[5]),
                        num(args[6]),
                    ]
                )
            )
        else:
            out.append(" ".join(num(a + (dx if k % 2 == 0 else dy)) for k, a in enumerate(args)))
    return re.sub(r" ?([A-Z]) ?", r"\1", " ".join(out))


def drawing(v):
    eye = f'<path fill="none" stroke-width="{v["lid"]}" d="{EYE}"/>'
    if v.get("disc"):
        # A solid iris with the tree cut out of it: the union draws lids and tree, the disc is
        # appended, and even-odd filling turns the tree into a hole in it.
        r = v["r"]
        disc = f"M{CX - r},{CY}A{r},{r} 0 1 0 {CX + r},{CY}A{r},{r} 0 1 0 {CX - r},{CY}Z"
        return shift(outline(eye + tree(v)) + disc, 6, 1)
    iris = f'<circle cx="{CX}" cy="{CY}" r="{v["r"]}" fill="none" stroke-width="{v["ring"]}"/>'
    return shift(outline(eye + iris + tree(v)), 6, 1)


def svg(d):
    head = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 124 66" role="img"'
    return f"""{head} aria-label="Yggdrasil">
  <title>Yggdrasil</title>
  <style>
    path {{ fill: {LIGHT}; }}
    @media (prefers-color-scheme: dark) {{
      path {{ fill: {DARK}; }}
    }}
  </style>
  <path fill-rule="evenodd" d="{d}"/>
</svg>
"""


if __name__ == "__main__":
    small, full = drawing(SMALL), drawing(FULL)
    (HERE / "logo.svg").write_text(svg(small))
    (HERE / "logo-full.svg").write_text(svg(full))
    with tempfile.TemporaryDirectory() as tmp:
        flat = Path(tmp, "flat.svg")
        flat.write_text(
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 124 66">'
            f'<path fill="{LIGHT}" fill-rule="evenodd" d="{full}"/></svg>'
        )
        inkscape(
            str(flat),
            "--export-type=png",
            "-w",
            "1000",
            f"--export-filename={HERE / 'logo.png'}",
        )
    print(f"EYE_SMALL = {small}\nEYE_FULL = {full}")
