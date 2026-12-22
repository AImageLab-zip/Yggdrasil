"""Build the home page's pictures of the modalities (`public/modalities/`).

    <venv>/bin/python -I scripts/showcase/build.py

Run from `apps/landing`, with the venv of `scripts/render3d/README.md` (numpy, nibabel, Pillow,
VTK) and ffmpeg. Writes `public/modalities/<name>.webp`: one picture per imaging modality plugin,
from the plugin's own public samples (`plugins/modality-*/samples/`, credited in their SOURCES.md).
The forms plugin has no images and no picture.

Only crops, scaling and windows are added; nothing is painted or generated.
"""

import io
import os
import subprocess
from pathlib import Path

import nibabel as nib
import numpy as np
from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
LANDING = HERE.parents[1]
PLUGINS = LANDING.parents[1] / "plugins"
MODALITIES = LANDING / "public" / "modalities"
THUMB = (640, 400)


def grey(a: np.ndarray, lo: float, hi: float) -> np.ndarray:
    g = np.clip((a.astype(float) - lo) / (hi - lo), 0, 1) * 255
    return np.stack([g, g, g], -1)


def cover(im: Image.Image, size: tuple[int, int], focus=(0.5, 0.5)) -> Image.Image:
    """Scale `im` to cover `size`, cropping around `focus` (shares of the image)."""
    w, h = size
    s = max(w / im.width, h / im.height)
    im = im.resize((round(im.width * s), round(im.height * s)), Image.LANCZOS)
    x = min(max(round(im.width * focus[0] - w / 2), 0), im.width - w)
    y = min(max(round(im.height * focus[1] - h / 2), 0), im.height - h)
    return im.crop((x, y, x + w, y + h))


def save(im: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im.convert("RGB").save(path, quality=82, method=6)
    print(path.relative_to(LANDING), f"{path.stat().st_size / 1024:.0f} KB")


def nifti_slice(path: Path, k_share: float, lo: float, hi: float) -> Image.Image:
    a = np.asarray(nib.load(path).dataobj).astype(float)
    z = nib.load(path).header.get_zooms()
    sl = np.rot90(a[:, :, round(a.shape[2] * k_share)])
    im = Image.fromarray(grey(sl, lo, hi).astype(np.uint8))
    return im.resize((round(im.width * z[0] * 2), round(im.height * z[1] * 2)), Image.LANCZOS)


def frame(path: Path, at: float) -> Image.Image:
    png = subprocess.run(  # noqa: S603
        [  # noqa: S607
            "ffmpeg",
            "-loglevel",
            "error",
            "-ss",
            str(at),
            "-i",
            str(path),
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "png",
            "-",
        ],
        check=True,
        capture_output=True,
    ).stdout
    return Image.open(io.BytesIO(png)).convert("RGB")


def edf(path: Path) -> tuple[list[str], list[np.ndarray], float]:
    """The signals of an EDF file: labels, physical values, and the duration of a record (s)."""
    raw = path.read_bytes()
    n = int(raw[252:256])
    records = int(raw[236:244])
    duration = float(raw[244:252])

    def field(off: int, size: int) -> list[str]:
        return [raw[off + i * size : off + (i + 1) * size].decode().strip() for i in range(n)]

    base = 256
    labels = field(base, 16)
    base += n * (16 + 80 + 8)
    pmin = [float(v) for v in field(base, 8)]
    pmax = [float(v) for v in field(base + n * 8, 8)]
    dmin = [float(v) for v in field(base + n * 16, 8)]
    dmax = [float(v) for v in field(base + n * 24, 8)]
    base += n * 32 + n * 80
    samples = [int(v) for v in field(base, 8)]
    data = np.frombuffer(raw[256 * (n + 1) :], "<i2").reshape(records, sum(samples))
    out, col = [], 0
    for s in range(n):
        d = data[:, col : col + samples[s]].ravel().astype(float)
        col += samples[s]
        out.append((d - dmin[s]) / (dmax[s] - dmin[s]) * (pmax[s] - pmin[s]) + pmin[s])
    return labels, out, duration * records


def ecg(path: Path) -> Image.Image:
    labels, signals, seconds = edf(path)
    w, h = THUMB[0] * 2, THUMB[1] * 2
    im = Image.new("RGB", (w, h), (0, 0, 0))
    d = ImageDraw.Draw(im)
    span = 4.0  # seconds shown
    for x in np.arange(0, w, w / span / 5):
        d.line([(x, 0), (x, h)], fill=(30, 33, 40), width=1)
    for y in np.arange(0, h, w / span / 5):
        d.line([(0, y), (w, y)], fill=(30, 33, 40), width=1)
    leads = [labels.index(n) for n in ("I", "II", "V2") if n in labels] or [0, 1, 2]
    rows = len(leads)
    for r, s in enumerate(leads):
        sig = signals[s]
        rate = len(sig) / seconds
        seg = sig[: int(span * rate)]
        mid = h * (r + 0.5) / rows
        px_per_mv = h / rows / 3
        pts = [(i * w / len(seg), mid - v * px_per_mv) for i, v in enumerate(seg)]
        d.line(pts, fill=(230, 232, 236), width=3)
    return im


def mesh(path: Path) -> Image.Image:
    os.environ.setdefault("VTK_DEFAULT_OPENGL_WINDOW", "vtkEGLRenderWindow")
    import vtk
    from vtk.util import numpy_support as ns

    reader = vtk.vtkSTLReader()
    reader.SetFileName(str(path))
    normals = vtk.vtkPolyDataNormals()
    normals.SetInputConnection(reader.GetOutputPort())
    mapper = vtk.vtkPolyDataMapper()
    mapper.SetInputConnection(normals.GetOutputPort())
    actor = vtk.vtkActor()
    actor.SetMapper(mapper)
    actor.GetProperty().SetColor(0.78, 0.74, 0.70)
    actor.GetProperty().SetSpecular(0.2)
    ren = vtk.vtkRenderer()
    ren.SetBackground(0, 0, 0)
    ren.AddActor(actor)
    rw = vtk.vtkRenderWindow()
    rw.SetOffScreenRendering(1)
    rw.SetSize(THUMB[0] * 2, THUMB[1] * 2)
    rw.AddRenderer(ren)
    ren.ResetCamera()
    cam = ren.GetActiveCamera()
    cam.Azimuth(30)
    cam.Elevation(15)
    cam.Zoom(1.35)
    ren.ResetCameraClippingRange()
    rw.Render()
    grab = vtk.vtkWindowToImageFilter()
    grab.SetInput(rw)
    grab.Update()
    out = grab.GetOutput()
    w, h, _ = out.GetDimensions()
    arr = ns.vtk_to_numpy(out.GetPointData().GetScalars()).reshape(h, w, -1)[::-1, :, :3]
    return Image.fromarray(np.ascontiguousarray(arr))


def mosaic(images: list[Image.Image], size: tuple[int, int]) -> Image.Image:
    """Two by two, each picture covering its quarter, a black line between them."""
    w, h = size
    out = Image.new("RGB", size, (0, 0, 0))
    cw, ch = (w - 4) // 2, (h - 4) // 2
    for n, im in enumerate(images[:4]):
        out.paste(cover(im, (cw, ch)), ((n % 2) * (cw + 4), (n // 2) * (ch + 4)))
    return out


def modalities() -> None:
    s = lambda plugin: PLUGINS / f"modality-{plugin}" / "samples"  # noqa: E731
    pics = {
        "volume": None,
        "image2d": mosaic(
            [
                Image.open(s("image2d") / f).convert("RGB")
                for f in ("chest-xray.jpg", "mammogram.jpg", "dermoscopy.jpg", "fundus.jpg")
            ],
            (THUMB[0] * 2, THUMB[1] * 2),
        ),
        "slide": None,
        "video": cover(frame(s("video") / "laparoscopy.webm", 1.0), THUMB),
        "ultrasound": cover(frame(s("ultrasound") / "kidney.webm", 1.0), THUMB),
        "signal": ecg(s("signal") / "ecg.edf"),
        "mesh": mesh(s("mesh") / "heart.stl"),
    }
    # Volumes: the brain MRI after contrast beside the chest CT, each half the picture.
    brain = nifti_slice(s("volume") / "brain-t1c.nii.gz", 0.55, 0, 255)
    chest = nifti_slice(
        s("volume") / "chest-ct.nii.gz", 0.5, -1000, 250
    )  # HU: lungs and mediastinum
    half = (THUMB[0] - 2, THUMB[1] * 2)
    vol = Image.new("RGB", (THUMB[0] * 2, THUMB[1] * 2), (0, 0, 0))
    vol.paste(cover(brain, half), (0, 0))
    vol.paste(cover(chest, half), (THUMB[0] + 2, 0))
    pics["volume"] = vol
    # Whole-slide: the pyramid's smallest level (the whole slide), then its centre.
    tif = Image.open(s("slide") / "cmu-1.tiff")
    tif.seek(1)
    pics["slide"] = cover(tif.convert("RGB"), THUMB, (0.5, 0.45))
    for name, im in pics.items():
        save(cover(im, THUMB), MODALITIES / f"{name}.webp")


if __name__ == "__main__":
    modalities()
