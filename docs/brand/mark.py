"""Draw the Yggdrasil mark: the world tree, from the owner's drawing.

Writes into this folder logo.svg (the mark), favicon.svg (the same tree, drawn thicker so that it
holds in a browser tab), logo.png (1000 px), apple-touch-icon.png and lockup.svg, and puts the path
into `packages/ui/src/components/Logo.tsx`. Each drawing is one path on a 64 x 64 view box. The
README's lockup-light.svg and lockup-dark.svg are the lockup with its text outlined, since GitHub
loads no font for a picture.

    uv run --no-project --with "fonttools[woff]" python docs/brand/mark.py

The pictures need Inkscape on the PATH, and the outlined text `pnpm install` (Host Grotesk).
`apps/landing/scripts/og/draw.ts` redraws the link-preview picture from logo.svg.
"""

import re
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOGO_TSX = HERE / "../../packages/ui/src/components/Logo.tsx"
FACE = HERE / (
    "../../apps/landing/node_modules/@fontsource-variable/host-grotesk/files/"
    "host-grotesk-latin-wght-normal.woff2"
)
LIGHT, DARK = "#00775b", "#36c9a1"  # signal-600 in each theme (packages/ui/src/tokens.css)
VIEW = 64

# The tree's left half, traced from the owner's drawing on a 2000 x 2000 sheet; the right half
# mirrors it about x = 1000.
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
TOP, BOTTOM = 18, 1981  # the drawing's extent on that sheet
MARGIN = 0.5  # around the tree, on the view box
THICKER = 0.8  # the favicon's line around the tree; more closes the gap in the trunk


def num(x):
    """`x` to two decimals, without trailing zeros or a negative zero."""
    text = f"{x:.2f}".rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def drawing(margin):
    """Both halves of the tree as one path, `margin` from the view box's top and bottom."""
    k = (VIEW - 2 * margin) / (BOTTOM - TOP)

    def half(side):
        placed = re.sub(
            r"(-?\d+) (-?\d+)",
            lambda m: (
                f"{num(VIEW / 2 + side * k * (int(m[1]) - 1000))} "
                f"{num(margin + k * (int(m[2]) - TOP))}"
            ),
            TREE,
        )
        return re.sub(r" ?([MCZ]) ?", r"\1", placed)

    return half(1) + half(-1)


def svg(d, line=0):
    """The mark as a file of its own, in the green of the viewer's theme."""
    stroke = f"stroke-width: {line}; stroke-linejoin: round; " if line else ""
    paint = [f"fill: {c};" + (f" stroke: {c};" if line else "") for c in (LIGHT, DARK)]
    head = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {VIEW} {VIEW}" role="img"'
    return f"""{head} aria-label="Yggdrasil">
  <title>Yggdrasil</title>
  <style>
    path {{ {stroke}{paint[0]} }}
    @media (prefers-color-scheme: dark) {{
      path {{ {paint[1]} }}
    }}
  </style>
  <path d="{d}"/>
</svg>
"""


def lockup(d):
    face = "font-family=\"'Host Grotesk Variable', 'Host Grotesk', sans-serif\""
    head = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 264 36" width="264" height="36"'
    return f"""{head} role="img" aria-label="Yggdrasil by AImageLab">
  <title>Yggdrasil by AImageLab</title>
  <!-- The mark of logo.svg, 34 px high, in the accent green; the name in ink. -->
  <path transform="translate(0 1) scale({34 / VIEW})" fill="{LIGHT}" d="{d}"/>
  <!-- Live text: Host Grotesk must be installed to render exactly; outline it before use outside the web. -->
  <text x="42" y="27" {face} font-weight="700" font-size="26" letter-spacing="-0.5" fill="#0c0e12">Yggdrasil</text>
  <text x="170" y="27" {face} font-weight="400" font-size="14" fill="#565c69">by AImageLab</text>
</svg>
"""  # noqa: E501


def outlined(text, x, y, weight, size, spacing=0.0):
    """`text` in Host Grotesk as path data, its baseline starting at (x, y)."""
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.pens.transformPen import TransformPen
    from fontTools.ttLib import TTFont
    from fontTools.varLib.instancer import instantiateVariableFont

    font = instantiateVariableFont(TTFont(FACE), {"wght": weight})
    glyphs, names, k = font.getGlyphSet(), font.getBestCmap(), size / font["head"].unitsPerEm
    pen = SVGPathPen(glyphs, ntos=num)
    for char in text:
        glyph = glyphs[names[ord(char)]]
        glyph.draw(TransformPen(pen, (k, 0, 0, -k, x, y)))
        x += glyph.width * k + spacing
    return pen.getCommands(), x


def outlined_lockup(d, green, ink, muted):
    """The lockup without live text, for places that load no font."""
    name, end = outlined("Yggdrasil", 42, 27, 700, 26, -0.5)
    by, end = outlined("by AImageLab", end + 8, 27, 400, 14)
    size = f'viewBox="0 0 {num(end + 1)} 36" width="{num(end + 1)}" height="36"'
    return f"""<svg xmlns="http://www.w3.org/2000/svg" {size} role="img" aria-label="Yggdrasil by AImageLab">
  <title>Yggdrasil by AImageLab</title>
  <path transform="translate(0 1) scale({34 / VIEW})" fill="{green}" d="{d}"/>
  <path fill="{ink}" d="{name}"/>
  <path fill="{muted}" d="{by}"/>
</svg>
"""  # noqa: E501


def png(body, view_box, width, out):
    program = shutil.which("inkscape")
    if program is None:
        raise SystemExit("mark.py needs Inkscape on the PATH")
    with tempfile.TemporaryDirectory() as tmp:
        flat = Path(tmp, "flat.svg")
        flat.write_text(
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view_box}">{body}</svg>'
        )
        args = [str(flat), "--export-type=png", "-w", str(width), f"--export-filename={out}"]
        subprocess.run([program, *args], check=True, capture_output=True)  # noqa: S603


def write_mark():
    d = drawing(MARGIN)
    (HERE / "logo.svg").write_text(svg(d))
    (HERE / "favicon.svg").write_text(svg(drawing(MARGIN + THICKER / 2), THICKER))
    (HERE / "lockup.svg").write_text(lockup(d))
    # fg and fg-muted in each theme (packages/ui/src/tokens.css).
    (HERE / "lockup-light.svg").write_text(outlined_lockup(d, LIGHT, "#0c0e12", "#565c69"))
    (HERE / "lockup-dark.svg").write_text(outlined_lockup(d, DARK, "#f2f3f6", "#8d93a0"))
    path = f'<path fill="{LIGHT}" d="{d}"/>'
    png(path, f"0 0 {VIEW} {VIEW}", 1000, HERE / "logo.png")
    # Phones put this one on the home screen, without transparency: the mark on a white square.
    ground = '<path fill="#fff" d="M-13,-13H77V77H-13Z"/>'
    png(ground + path, "-13 -13 90 90", 180, HERE / "apple-touch-icon.png")
    text, found = re.subn(r'(const MARK =\s+")[^"]+', rf"\g<1>{d}", LOGO_TSX.read_text())
    if found != 1:
        raise SystemExit(f"{LOGO_TSX} has no MARK path")
    LOGO_TSX.write_text(text)


if __name__ == "__main__":
    write_mark()
