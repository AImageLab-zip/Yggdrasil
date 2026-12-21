"""Build the home page's pictures of models and modalities.

    YGG_TF3=<ToothFairy3> YGG_UPENN=<UPENN-GBM-00003> <venv>/bin/python -I scripts/showcase/build.py

Run from `apps/landing`, with the venv of `scripts/render3d/README.md` (numpy, scipy, nibabel,
pydicom, Pillow, VTK) and ffmpeg. Writes:

- `public/showcase/dental-cbct.webp`: one axial slice of ToothFairy3 case `ToothFairy3F_009` (the
  hero's dental scan) with the dataset's own reference labels: the teeth (coloured by type), both
  inferior alveolar canals, the lower jaw's outline.
- `public/showcase/brain-mri.webp`: one axial slice of UPENN-GBM case `UPENN-GBM-00003` after
  contrast, with a click mark on the tumour. No mask: it shows the prompt only.
- `public/modalities/<name>.webp`: one picture per imaging modality plugin, from the plugin's own
  public samples (`plugins/modality-*/samples/`, credited in their SOURCES.md). The forms plugin
  has no images and no picture.

Only crops, scaling, windows and the label palette are added; nothing is painted or generated.
"""

import glob
import io
import os
import subprocess
from pathlib import Path

import nibabel as nib
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

HERE = Path(__file__).resolve().parent
LANDING = HERE.parents[1]
PLUGINS = LANDING.parents[1] / "plugins"
SHOWCASE = LANDING / "public" / "showcase"
MODALITIES = LANDING / "public" / "modalities"
TF3 = Path(os.environ.get("YGG_TF3", "/terra/datasets/ToothFairy3"))
UPENN = Path(
    os.environ.get("YGG_UPENN", "~/Lab/ygg-demo-data/mr-brain/UPENN-GBM-00003")
).expanduser()
CARD = (960, 600)
THUMB = (640, 400)


def rgb(hexcode: str) -> np.ndarray:
    return np.array([int(hexcode[i : i + 2], 16) for i in (1, 3, 5)], float)


LABEL = {
    n: rgb(c)
    for n, c in {
        1: "#e5484d",
        3: "#ffb224",
        4: "#8e4ec6",
        7: "#e93d82",
        10: "#5eb0ef",
        12: "#7ce2fe",
    }.items()
}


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


def dental() -> None:
    case = "ToothFairy3F_009"
    vol = np.asarray(nib.load(TF3 / "imagesTr" / f"{case}_0000.nii.gz").dataobj)
    lab = np.asarray(nib.load(TF3 / "labelsTr" / f"{case}.nii.gz").dataobj)
    k = 150  # through the lower teeth's roots and both canals
    sl, lb = vol[:, :, k].T, lab[:, :, k].T  # rows: front to back; columns: across
    out = grey(sl, -600, 2400)

    def paint(mask, colour, alpha):
        out[mask] = out[mask] * (1 - alpha) + colour * alpha

    for t in np.unique(lb):
        if 11 <= t <= 48:
            n = t % 10
            colour = (
                LABEL[10] if n <= 2 else LABEL[3] if n == 3 else LABEL[7] if n <= 5 else LABEL[12]
            )
            paint(lb == t, colour, 0.6)
    paint(np.isin(lb, [3, 4]), LABEL[1], 0.85)
    jaw = lb == 1
    paint(jaw & ~ndimage.binary_erosion(jaw, iterations=2), LABEL[4], 0.9)
    im = Image.fromarray(out.astype(np.uint8)).resize(
        (sl.shape[1] * 2, sl.shape[0] * 2), Image.LANCZOS
    )
    save(cover(im, CARD, (0.5, 0.42)), SHOWCASE / "dental-cbct.webp")


def dicom_series(folder: Path):
    import pydicom

    ds = sorted(
        (pydicom.dcmread(p) for p in glob.glob(str(folder / "*.dcm"))),
        key=lambda d: float(d.ImagePositionPatient[2]),
    )
    vol = np.stack([d.pixel_array.astype(np.float32) for d in ds])
    ps = [float(v) for v in ds[0].PixelSpacing]  # row spacing (j), column spacing (i)
    dz = abs(float(ds[1].ImagePositionPatient[2]) - float(ds[0].ImagePositionPatient[2]))
    origin = np.array([float(v) for v in ds[0].ImagePositionPatient])
    ori = np.array([float(v) for v in ds[0].ImageOrientationPatient])
    return vol, (dz, ps[0], ps[1]), origin, ori, [float(d.ImagePositionPatient[2]) for d in ds]


def brain() -> None:
    t1c, *_ = dicom_series(UPENN / "t1post")
    k = 124  # through the tumour's centre
    sl = t1c[k]  # rows: front to back; columns: patient's right to left
    lo, hi = np.percentile(t1c[t1c > 50], [1, 99.7])
    im = Image.fromarray(grey(sl, lo, hi).astype(np.uint8))
    im = im.resize((im.width * 4, im.height * 4), Image.LANCZOS)
    im = cover(im, CARD, (0.5, 0.5))
    # The click: on the darkest point of the necrotic core near where it was found by eye.
    box = sl[130:171, 58:99]
    j, i = np.unravel_index(np.argmin(ndimage.uniform_filter(box, 5)), box.shape)
    scale = 4
    s = max(CARD[0] / (sl.shape[1] * scale), CARD[1] / (sl.shape[0] * scale))
    x = (58 + i) * scale * s - ((sl.shape[1] * scale * s) - CARD[0]) / 2
    y = (130 + j) * scale * s - ((sl.shape[0] * scale * s) - CARD[1]) / 2
    d = ImageDraw.Draw(im)
    d.ellipse((x - 18, y - 18, x + 18, y + 18), outline=(54, 201, 161), width=4)
    d.ellipse((x - 5, y - 5, x + 5, y + 5), fill=(54, 201, 161))
    save(im, SHOWCASE / "brain-mri.webp")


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


def main() -> None:
    dental()
    brain()
    modalities()


if __name__ == "__main__":
    main()
