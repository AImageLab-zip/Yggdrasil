"""The public case that `landing-workspace.spec.ts` records, and the film made from its frames.

    python landing-workspace.py case <ToothFairy3 folder> <out dir>
    python landing-workspace.py film <frames dir> <out dir>

`case`: case ToothFairy3F_009 (CC BY-NC-SA 4.0). Its voxels run toward the patient's right and feet
whatever the header says: they are turned 180 degrees about the front-back axis and the header
states the result, so the application shows it upright. Writes:

- `scan.nii.gz`: the scan, int16;
- `mask.raw`: the dataset's reference labels in this recording's classes (`CLASSES`), uint8, the
  scan's voxel order (i fastest), with ONE CHANGE: the lower left first molar (tooth 36) is taken
  out of one axial slice, for the reader in the recording to paint back;
- `case.json`: that slice, the brush's diameter (mm) and its path over the tooth there, in voxels.

`film` turns the numbered screenshots and `frames.json` into `loop.webm` (AV1), `loop.mp4` (H.264)
and the still `still[-960].avif/webp`: it draws the pointer (a screenshot has none), zooms into the
axial view between the marks `zoom` and `out`, starts once the case
is open, and fades the last frames into the first.
"""

# ruff: noqa: S603, S607 - ffmpeg found on PATH, fixed arguments

import json
import subprocess
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
from PIL import Image, ImageDraw

CASE = "ToothFairy3F_009"
# Class value -> the dataset's labels in it (teeth in FDI numbers).
TEETH = {
    n: [q * 10 + k for q in (1, 2, 3, 4) for k in kinds]
    for n, kinds in ((1, (1, 2)), (2, (3,)), (3, (4, 5)), (4, (6, 7, 8)))
}
CLASSES = {
    **{n: [*ids, *(100 + i for i in ids)] for n, ids in TEETH.items()},  # with their pulp chambers
    5: [3, 4],  # the inferior alveolar canals
    6: [1],  # the lower jaw
}
TOOTH = 36
BRUSH = 4  # mm
FILM = (1920, 1200)
# The zoom's window on the axial view: left, top and width, as shares of the screen.
ZOOM = (0.2515, 0.119, 0.354)


def case(source: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    image = nib.load(source / "imagesTr" / f"{CASE}_0000.nii.gz")
    scan = np.asarray(image.dataobj)[::-1, :, ::-1].astype(np.int16)
    labels = np.asarray(nib.load(source / "labelsTr" / f"{CASE}.nii.gz").dataobj)[::-1, :, ::-1]
    step = float(image.header.get_zooms()[0])
    mask = np.zeros(labels.shape, np.uint8)
    for value, ids in CLASSES.items():
        mask[np.isin(labels, ids)] = value
    tooth = np.isin(labels, [TOOTH, 100 + TOOTH])
    levels = np.flatnonzero(tooth.any((0, 1)))
    k = int(levels[0] + 0.62 * (levels[-1] - levels[0]))
    mask[:, :, k][tooth[:, :, k]] = 0
    affine = np.diag([-step, -step, step, 1.0])
    affine[:3, 3] = [step * labels.shape[0] / 2, step * labels.shape[1] / 2, 0]
    nib.save(nib.Nifti1Image(scan, affine), out / "scan.nii.gz")
    mask.ravel(order="F").tofile(out / "mask.raw")
    (out / "case.json").write_text(
        json.dumps({"slice": k, "brush": BRUSH, "stroke": stroke(tooth[:, :, k], BRUSH / step / 2)})
    )


def stroke(tooth: np.ndarray, radius: float) -> list[list[float]]:
    """A path of the brush's centre that covers the tooth: around inside its edge, then inward."""
    i, j = np.mgrid[: tooth.shape[0], : tooth.shape[1]]
    ci, cj = i[tooth].mean(), j[tooth].mean()
    path = []
    for ring, turn in ((1.0, 1.08), (0.45, 1.0)):
        for a in np.linspace(0, 2 * np.pi * turn, 40):
            # The edge in this direction, seen from the centre.
            r = np.arange(0, 60, 0.25)
            on = tooth[
                (ci + r * np.cos(a)).round().astype(int), (cj + r * np.sin(a)).round().astype(int)
            ]
            edge = r[np.flatnonzero(on)[-1]]
            reach = max(edge - radius * 0.94, 0) * ring
            path.append([round(ci + reach * np.cos(a), 2), round(cj + reach * np.sin(a), 2)])
    return [*path, [round(ci, 2), round(cj, 2)]]


def ease(x: float) -> float:
    x = min(max(x, 0.0), 1.0)
    return x * x * (3 - 2 * x)


def film(shots: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    tape = json.loads((shots / "frames.json").read_text())
    fps, scale, frames = tape["fps"], tape["scale"], tape["frames"]
    marks = {f["mark"]: n for n, f in enumerate(frames) if f.get("mark")}
    size = Image.open(shots / "0000.png").size

    def zoom(n: int) -> float:
        into = ease((n - marks["zoom"]) / (0.7 * fps))
        back = ease((n - marks["out"]) / (0.7 * fps))
        return into - back

    def picture(n: int) -> Image.Image:
        im = Image.open(shots / f"{n:04d}.png").convert("RGB")
        z = zoom(n)
        w = size[0] * (1 - z * (1 - ZOOM[2]))
        h = w * size[1] / size[0]
        x, y = size[0] * ZOOM[0] * z, size[1] * ZOOM[1] * z
        im = im.resize(FILM, Image.LANCZOS, box=(x, y, x + w, y + h))
        at = frames[n]["pointer"]
        if at:
            k = FILM[0] / w
            since = next((d for d in range(9) if n >= d and frames[n - d].get("click")), None)
            draw_pointer(im, (at[0] * scale - x) * k, (at[1] * scale - y) * k, since)
        return im

    raw = out / ".film.mkv"
    pipe = subprocess.Popen(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{FILM[0]}x{FILM[1]}",
            "-r",
            str(fps),
            "-i",
            "-",
            "-c:v",
            "libx264rgb",
            "-qp",
            "0",
            "-preset",
            "ultrafast",
            str(raw),
        ],
        stdin=subprocess.PIPE,
    )
    # The film starts on the open case, not on the empty worklist before it.
    start = marks["open"] + 2
    fade, first = round(0.4 * fps), picture(start)
    for n in range(start, len(frames)):
        im = picture(n)
        over = (n - (len(frames) - fade) + 1) / fade
        pipe.stdin.write((Image.blend(im, first, over) if over > 0 else im).tobytes())
    pipe.stdin.close()
    if pipe.wait() != 0:
        raise SystemExit("ffmpeg failed")
    colour = [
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
    for codec in (
        [
            "-c:v",
            "libsvtav1",
            "-preset",
            "3",
            "-crf",
            "42",
            "-pix_fmt",
            "yuv420p10le",
            str(out / "loop.webm"),
        ],
        [
            "-c:v",
            "libx264",
            "-preset",
            "veryslow",
            "-crf",
            "27",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(out / "loop.mp4"),
        ],
    ):
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(raw), *colour, *codec], check=True)
    raw.unlink()
    still = picture(marks["mask"] + 2)
    for width, tag in ((FILM[0], ""), (960, "-960")):
        im = still.resize((width, width * FILM[1] // FILM[0]), Image.LANCZOS)
        im.save(out / f"still{tag}.avif", quality=62, speed=2)
        im.save(out / f"still{tag}.webp", quality=82, method=6)
    print(
        f"{(len(frames) - start) / fps:.1f} s",
        {k: round((v - start) / fps, 2) for k, v in marks.items() if v >= start},
    )
    for path in sorted(out.iterdir()):
        print(f"{path.stat().st_size / 1024:7.0f} KB  {path.name}")


def draw_pointer(im: Image.Image, x: float, y: float, since: int | None) -> None:
    """The arrow at `x, y`, and a ring for the frames after a click."""
    s = 4
    pad = 60
    box = (int(x) - pad, int(y) - pad)
    mark = Image.new("RGBA", (2 * pad * s, 2 * pad * s))
    d = ImageDraw.Draw(mark)
    ox, oy = (x - box[0]) * s, (y - box[1]) * s
    if since is not None:
        r, a = (8 + 26 * ease(since / 8)) * s, round(255 * (1 - since / 9))
        d.ellipse((ox - r, oy - r, ox + r, oy + r), outline=(255, 255, 255, a), width=3 * s)
    k = 1.45 * s
    shape = [(0, 0), (0, 17), (4, 13.2), (6.8, 19.6), (9.6, 18.4), (6.8, 12.2), (12.2, 12.2)]
    p = [(ox + a * k, oy + b * k) for a, b in shape]
    d.polygon(p, fill="white")
    d.line([*p, p[0], p[1]], fill="black", width=round(1.5 * k), joint="curve")
    mark = mark.resize((2 * pad, 2 * pad), Image.LANCZOS)
    im.paste(mark, box, mark)


if __name__ == "__main__":
    {"case": case, "film": film}[sys.argv[1]](Path(sys.argv[2]), Path(sys.argv[3]))
