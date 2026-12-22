"""Draw the Yggdrasil mark: an eye with the world tree cut out of its iris.

One drawing at every size. Writes logo.svg (also the favicon), logo.png (1000 px wide),
apple-touch-icon.png and lockup.svg next to this file, and puts the same path into
`packages/ui/src/components/Logo.tsx`. The shapes are authored as strokes and outlined into one
filled path by Inkscape (1.4, on PATH), so every file holds a single `fill-rule="evenodd"` path on
a 124 x 66 view box.

    python3 docs/brand/mark.py                  # the mark (MARK below), everywhere
    python3 docs/brand/mark.py --variants DIR   # every variant, as DIR/<name>.svg

`apps/landing/scripts/og.ts` redraws the link-preview picture from logo.svg.
"""

import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOGO_TSX = HERE / "../../packages/ui/src/components/Logo.tsx"
LIGHT, DARK = "#00775b", "#36c9a1"  # signal-600 in each theme (packages/ui/src/tokens.css)
# The eye: pointed corners, drawn on a 112 x 64 sheet; shifted by (6, 1) into the 124 x 66 box so
# its mitred corners fit.
EYE = "M4,32 C24,21 35,4 56,4 C77,4 88,21 108,32 C88,43 77,60 56,60 C35,60 24,43 4,32 Z"
CX, CY = 56, 32

# The owner's tree (22 December 2026), left half, traced from his drawing on a 2000 x 2000 sheet;
# the right half mirrors it. Its tips lie within TREE_REACH of TREE_CENTRE.
TREE = (
    "M782 1827 C658 1872 622 1950 571 1976 C555 1984 534 1984 521 1971 C493 1945 524 1898 536 "
    "1871 C477 1871 415 1880 357 1890 C319 1897 279 1914 240 1913 C224 1913 205 1908 197 1892 "
    "C153 1803 430 1779 475 1772 C525 1765 577 1757 625 1737 C691 1709 750 1644 772 1576 C780 "
    "1551 782 1525 784 1499 C789 1413 798 1133 772 1062 C750 1001 698 945 642 912 C605 890 560 "
    "876 518 866 C428 846 150 830 88 783 C68 767 64 736 79 714 C86 703 99 697 112 695 C174 688 "
    "314 752 392 737 C361 663 207 481 193 414 C188 387 210 361 238 363 C289 367 448 647 559 730 "
    "C596 757 640 774 681 794 C714 810 751 834 787 838 C791 788 772 709 751 663 C705 566 466 208 "
    "450 151 C446 137 449 118 459 108 C512 56 619 246 645 279 C673 237 763 40 776 28 C789 17 806 "
    "16 821 21 C832 24 844 31 850 42 C851 43 852 45 852 47 C870 101 726 326 730 387 C730 393 733 "
    "399 735 404 C771 506 852 589 879 696 C929 893 911 1451 909 1682 C908 1737 914 1893 895 1937 "
    "C884 1961 859 1980 832 1977 C817 1976 804 1968 796 1955 C775 1917 794 1866 782 1827 Z "
)
TREE_CENTRE, TREE_REACH = (1000, 1020), 1188

# Earlier trees, as centre lines around the iris's centre. `pairs` are drawn twice, the second time
# mirrored; every line runs on through the trunk, which is as thick as the lines are many.
VARIANTS = {
    # A solid iris with the owner's tree cut out of it.
    "tree": dict(lid=6, disc=23, reach=21.3),
    # A solid iris with the tree cut out of it: five boughs, three roots, their tips all at the same
    # distance from the iris's rim.
    "crown": dict(
        lid=7,
        disc=22.5,
        line=3.6,
        pairs=[
            "M-12.6,13.6 C-7,13.6 -2.2,12 -2.2,6.5 L-2.2,3 C-2.2,-3 -7.5,-5.8 -17.2,-6.6",
            "M-2,4 C-2,-4 -5,-9.5 -10.6,-15.1",
        ],
        single=["M0,17.6 L0,-18.4"],
    ),
    # An iris ring the boughs and roots grow into: four boughs, three roots.
    "bound": dict(
        lid=6.5,
        ring=(21, 4.6),
        line=4.4,
        pairs=[
            "M-14,15.5 C-7,13 -2.6,11 -2.6,5 C-2.6,-2 -8,-5 -20,-6",
            "M-2.4,5 C-2.4,-5 -4,-12 -8,-19",
        ],
        single=["M0,20 L0,2"],
    ),
    # A solid iris; one line draws the outline of a full canopy, down the trunk into the roots.
    "canopy": dict(
        lid=7,
        disc=22.5,
        line=3.8,
        pairs=[
            "M-12,14.5 C-7,14 -2.2,12.5 -2.2,7 L-2.2,4 C-2.2,1 -6,0 -10,0 "
            "C-18.5,0 -18.5,-10 -12,-10 C-12,-17.5 -4,-19 0,-14.5",
        ],
        single=["M0,17 L0,-5"],
    ),
}
MARK = "tree"  # the owner's choice, 22 December 2026


def inkscape(*args):
    program = shutil.which("inkscape")
    if program is None:
        raise SystemExit("mark.py needs Inkscape on the PATH")
    subprocess.run([program, *args], check=True, capture_output=True)  # noqa: S603


def mirrored(line):
    """The same line on the other side of the trunk."""
    return re.sub(r"(-?[\d.]+),", lambda m: f"{-float(m[1]):g},", line)


def tree(v):
    lines = [*v["pairs"], *map(mirrored, v["pairs"]), *v["single"]]
    return (
        f'<g fill="none" stroke-width="{v["line"]}" stroke-linecap="round" '
        f'transform="translate({CX} {CY})">'
        + "".join(f'<path d="{line}"/>' for line in lines)
        + "</g>"
    )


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


def placed_tree(reach):
    """The owner's tree, both halves, its tips `reach` from the iris's centre."""
    k = reach / TREE_REACH

    def half(side):
        pairs = re.sub(
            r"(-?\d+) (-?\d+)",
            lambda m: (
                f"{num(CX + side * k * (int(m[1]) - TREE_CENTRE[0]))} "
                f"{num(CY + k * (int(m[2]) - TREE_CENTRE[1]))}"
            ),
            TREE,
        )
        return re.sub(r" ?([MCZ]) ?", r"\1", pairs)

    return half(1) + half(-1)


def drawing(v):
    eye = f'<path fill="none" stroke-width="{v["lid"]}" d="{EYE}"/>'
    if r := v.get("disc"):
        # The union draws lids and tree, the disc is appended, and even-odd filling turns the tree
        # into a hole in it.
        disc = f"M{CX - r},{CY}A{r},{r} 0 1 0 {CX + r},{CY}A{r},{r} 0 1 0 {CX - r},{CY}Z"
        if reach := v.get("reach"):
            return shift(outline(eye) + disc + placed_tree(reach), 6, 1)
        return shift(outline(eye + tree(v)) + disc, 6, 1)
    r, width = v["ring"]
    iris = f'<circle cx="{CX}" cy="{CY}" r="{r}" fill="none" stroke-width="{width}"/>'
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


def lockup(d):
    face = "font-family=\"'Host Grotesk Variable', 'Host Grotesk', sans-serif\""
    head = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 276 36" width="276" height="36"'
    return f"""{head} role="img" aria-label="Yggdrasil by AImageLab">
  <title>Yggdrasil by AImageLab</title>
  <!-- The mark of logo.svg, 24 px high, in the accent green; the name in ink. -->
  <path transform="translate(0 7) scale(0.3636)" fill="{LIGHT}" fill-rule="evenodd" d="{d}"/>
  <!-- Live text: Host Grotesk must be installed to render exactly; outline it before use outside the web. -->
  <text x="52" y="27" {face} font-weight="700" font-size="26" letter-spacing="-0.5" fill="#0c0e12">Yggdrasil</text>
  <text x="180" y="27" {face} font-weight="400" font-size="14" fill="#565c69">by AImageLab</text>
</svg>
"""  # noqa: E501


def png(body, view_box, width, out):
    with tempfile.TemporaryDirectory() as tmp:
        flat = Path(tmp, "flat.svg")
        flat.write_text(
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view_box}">{body}</svg>'
        )
        inkscape(str(flat), "--export-type=png", "-w", str(width), f"--export-filename={out}")


def write_mark():
    d = drawing(VARIANTS[MARK])
    (HERE / "logo.svg").write_text(svg(d))
    (HERE / "lockup.svg").write_text(lockup(d))
    path = f'<path fill="{LIGHT}" fill-rule="evenodd" d="{d}"/>'
    png(path, "0 0 124 66", 1000, HERE / "logo.png")
    # Phones put this one on the home screen, without transparency: the mark on a white square.
    ground = '<path fill="#fff" d="M-13,-42H137V108H-13Z"/>'
    png(ground + path, "-13 -42 150 150", 180, HERE / "apple-touch-icon.png")
    text, found = re.subn(r'(const MARK =\s+")[^"]+', rf"\g<1>{d}", LOGO_TSX.read_text())
    if found != 1:
        raise SystemExit(f"{LOGO_TSX} has no MARK path")
    LOGO_TSX.write_text(text)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--variants"]:
        for name, variant in VARIANTS.items():
            Path(sys.argv[2], f"{name}.svg").write_text(svg(drawing(variant)))
    else:
        write_mark()
