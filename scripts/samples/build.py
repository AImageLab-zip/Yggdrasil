# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "imagecodecs==2026.11.11",
#   "numpy==2.5.5",
#   "pillow==13.0.0",
#   "pydicom==3.0.2",
#   "scipy==1.18.1",
#   "tifffile==2026.12.12",
# ]
# ///
"""Build the workspace preview's sample images from public datasets.

    uv run scripts/samples/build.py <demo data folder>   # needs ffmpeg with libvpx-vp9 on PATH

The setup wizard's workspace preview (spec §11) shows each modality plugin's sample series: real
images from public, de-identified research datasets, cut down to a few hundred kilobytes each. This
script derives them from the original files (the folder they were downloaded to, laid out as its
SOURCES.md says) and writes them to each plugin's `samples/` folder, where the plugin's
`samples/SOURCES.md` credits them; DATA-LICENSES.md lists them too. Nothing else is read: only
the files named below, from datasets published under CC0, public-domain or CC BY terms (one under
CC BY-SA).

What is kept of a source: its pixels or samples, and the geometry a viewer needs (voxel size and
orientation, pixel size of a slide, frame rate, sampling rate). Every other header field (DICOM
patient, study and equipment attributes, EXIF and XMP, the slide scanner's description, the STL's
header text, the video's tags) is left behind: the outputs are written from scratch.

The outputs are deterministic for given library versions (pinned above; FFmpeg 8.0.1 with libvpx
1.15, single-threaded): run it twice and nothing changes.
"""

from __future__ import annotations

import gzip
import io
import struct
import subprocess
import sys
from pathlib import Path

import numpy as np
import pydicom
import tifffile
from PIL import Image
from scipy import ndimage

if len(sys.argv) != 2:
    sys.exit(__doc__)
DATA = Path(sys.argv[1]).resolve()
PLUGINS = Path(__file__).resolve().parents[2] / "plugins"


def out(plugin: str, name: str) -> Path:
    folder = PLUGINS / plugin / "samples"
    folder.mkdir(exist_ok=True)
    return folder / name


def require(condition: bool, what: str) -> None:
    if not condition:
        sys.exit(f"unexpected source: {what}")


def write(path: Path, data: bytes) -> None:
    path.write_bytes(data)
    print(f"{path.relative_to(PLUGINS.parent)}: {len(data) / 1024:.0f} KiB")


# --- Volumes: NIfTI-1, written field by field -------------------------------------------------


def nifti(voxels: np.ndarray, affine: np.ndarray, slope: float = 1, inter: float = 0) -> bytes:
    """A gzipped NIfTI-1 of `voxels` (k, j, i order: i varies fastest) with an sform `affine`."""
    codes = {np.dtype(np.uint8): (2, 8), np.dtype(np.int16): (4, 16)}
    datatype, bitpix = codes[voxels.dtype]
    nk, nj, ni = voxels.shape
    spacing = np.linalg.norm(affine[:3, :3], axis=0)
    header = bytearray(352)
    struct.pack_into("<i", header, 0, 348)
    struct.pack_into("<8h", header, 40, 3, ni, nj, nk, 1, 1, 1, 1)
    struct.pack_into("<hh", header, 70, datatype, bitpix)
    struct.pack_into("<8f", header, 76, 1, *spacing, 1, 1, 1, 1)
    struct.pack_into("<fff", header, 108, 352, slope, inter)
    header[123] = 2  # NIFTI_UNITS_MM
    struct.pack_into("<hh", header, 252, 0, 1)  # qform_code unknown, sform_code scanner
    for row in range(3):
        struct.pack_into("<4f", header, 280 + 16 * row, *affine[row])
    header[344:348] = b"n+1\0"
    data = bytes(header) + voxels.astype(voxels.dtype.newbyteorder("<")).tobytes()
    return gzip.compress(data, compresslevel=9, mtime=0)


def dicom_series(folder: Path) -> tuple[np.ndarray, np.ndarray]:
    """A single-frame DICOM series: its values (k, rows, columns) and its voxel-to-RAS affine."""
    slices = [pydicom.dcmread(path) for path in sorted(folder.glob("*.dcm"))]
    orientation = np.array(slices[0].ImageOrientationPatient, dtype=float)
    across, down = orientation[:3], orientation[3:]
    normal = np.cross(across, down)
    slices.sort(key=lambda ds: float(np.dot(normal, np.array(ds.ImagePositionPatient, float))))
    first = np.array(slices[0].ImagePositionPatient, float)
    last = np.array(slices[-1].ImagePositionPatient, float)
    step = (last - first) / (len(slices) - 1)
    row_spacing, column_spacing = (float(v) for v in slices[0].PixelSpacing)
    lps = np.eye(4)
    lps[:3, 0] = across * column_spacing
    lps[:3, 1] = down * row_spacing
    lps[:3, 2] = step
    lps[:3, 3] = first
    values = np.stack(
        [
            ds.pixel_array.astype(np.float32) * float(ds.get("RescaleSlope", 1))
            + float(ds.get("RescaleIntercept", 0))
            for ds in slices
        ]
    )
    return values, np.diag([-1.0, -1.0, 1.0, 1.0]) @ lps


def crop(values: np.ndarray, affine: np.ndarray, box: tuple[slice, slice, slice]):
    """The voxels in `box` (k, j, i slices) and the affine moved to its first voxel."""
    moved = affine.copy()
    moved[:3, 3] = affine[:3, :3] @ [box[2].start, box[1].start, box[0].start] + affine[:3, 3]
    return values[box], moved


def shrink(values: np.ndarray, affine: np.ndarray, factors: tuple[int, int, int]):
    """Averages blocks of `factors` (k, j, i) voxels; the affine follows the blocks' centres."""
    fk, fj, fi = factors
    nk, nj, ni = (n // f * f for n, f in zip(values.shape, factors, strict=True))
    blocks = values[:nk, :nj, :ni].reshape(nk // fk, fk, nj // fj, fj, ni // fi, fi)
    moved = affine.copy()
    moved[:3, :3] = affine[:3, :3] * [fi, fj, fk]
    moved[:3, 3] = affine[:3, :3] @ [(fi - 1) / 2, (fj - 1) / 2, (fk - 1) / 2] + affine[:3, 3]
    return blocks.mean(axis=(1, 3, 5)), moved


def bounds(mask: np.ndarray, margin: int) -> tuple[slice, ...]:
    """The bounding box of `mask`, `margin` voxels wider on every side of each axis."""
    box = []
    for axis in range(mask.ndim):
        others = tuple(a for a in range(mask.ndim) if a != axis)
        hit = np.nonzero(mask.any(axis=others))[0]
        box.append(slice(max(0, hit[0] - margin), min(mask.shape[axis], hit[-1] + margin + 1)))
    return tuple(box)


def body_mask(hu: np.ndarray) -> np.ndarray:
    """The patient in a CT: the largest connected part denser than lung, its holes filled.

    An opening first cuts what is only a few pixels thick, so the scanner table's shell, which
    touches the patient's back, falls outside it with the air around them.
    """
    flat = np.zeros((1, 3, 3), bool)
    flat[0, 1, :] = flat[0, :, 1] = True
    dense = ndimage.binary_opening(hu > -500, structure=flat, iterations=3)
    parts, count = ndimage.label(dense)
    sizes = ndimage.sum_labels(np.ones_like(parts), parts, range(1, count + 1))
    body = ndimage.binary_dilation(parts == 1 + int(np.argmax(sizes)), structure=flat, iterations=3)
    return np.stack([ndimage.binary_fill_holes(plane) for plane in body])


def chest_ct() -> None:
    """LIDC-IDRI-0001: the chest CT, body only, 1.4 mm pixels and 5 mm slices, HU in 8 HU steps."""
    hu, affine = dicom_series(DATA / "ct" / "LIDC-IDRI-0001")
    body = body_mask(hu)
    hu = np.where(body, hu, -1024).clip(-1024, 1016)
    box = (slice(0, hu.shape[0]), *bounds(body, 4)[1:])
    hu, affine = crop(hu, affine, box)
    hu, affine = shrink(hu, affine, (2, 2, 2))
    stored = np.round((hu + 1024) / 8).astype(np.uint8)
    write(out("modality-volume", "chest-ct.nii.gz"), nifti(stored, affine, slope=8, inter=-1024))


def brain_mri() -> None:
    """UPENN-GBM-00283: the four co-registered, skull-stripped contrasts, 8-bit, brain only."""
    folders = {"t1": "t1", "t1c": "t1post", "t2": "t2", "flair": "flair"}
    for name, folder in folders.items():
        values, affine = dicom_series(DATA / "mr-brain" / "UPENN-GBM-00283" / folder)
        values, affine = crop(values, affine, bounds(values > 0, 3))
        # Pixels of about 1.8 mm, and the T1c's 1.5 mm slices three by three (the others' are
        # 5 mm): what a preview cell shows, at a quarter of the weight.
        values, affine = shrink(values, affine, (3 if name == "t1c" else 1, 2, 2))
        top = np.percentile(values[values > 0], 99.8)
        stored = np.round(np.clip(values / top, 0, 1) * 255).astype(np.uint8)
        write(out("modality-volume", f"brain-{name}.nii.gz"), nifti(stored, affine))


# --- Pictures: baseline JPEG, no metadata -------------------------------------------------------


def jpeg(image: Image.Image, quality: int = 88) -> bytes:
    buffer = io.BytesIO()
    # A fresh image: no EXIF, XMP, ICC profile or comment of the source comes along.
    clean = Image.frombytes(image.mode, image.size, image.tobytes())
    clean.save(buffer, "JPEG", quality=quality, optimize=True, progressive=False, subsampling=0)
    return buffer.getvalue()


def windowed(ds: pydicom.Dataset, center: float, width: float) -> Image.Image:
    values = ds.pixel_array.astype(np.float32)
    grey = np.clip((values - (center - width / 2)) / width, 0, 1)
    if ds.PhotometricInterpretation == "MONOCHROME1":
        grey = 1 - grey
    return Image.fromarray(np.round(grey * 255).astype(np.uint8))


def fit(image: Image.Image, side: int) -> Image.Image:
    """`image` scaled down so its longer side is `side`, with a Lanczos filter."""
    scale = side / max(image.size)
    size = (round(image.width * scale), round(image.height * scale))
    return image.resize(size, Image.Resampling.LANCZOS)


def pictures() -> None:
    # LIDC-IDRI-0002: a PA chest radiograph, in the window its DICOM file names first.
    ds = pydicom.dcmread(DATA / "xray" / "LIDC-IDRI-0002" / "00000001.dcm")
    center, width = float(ds.WindowCenter[0]), float(ds.WindowWidth[0])
    write(out("modality-image2d", "chest-xray.jpg"), jpeg(fit(windowed(ds, center, width), 1280)))
    # CMMD-D1-0002: a left MLO mammogram, cut to the breast.
    ds = pydicom.dcmread(DATA / "xray" / "CMMD-D1-0002" / "00000001.dcm")
    grey = windowed(ds, 128, 256)
    rows, columns = bounds(np.asarray(grey) > 24, 24)
    grey = grey.crop((columns.start, rows.start, columns.stop, rows.stop))
    write(out("modality-image2d", "mammogram.jpg"), jpeg(fit(grey, 1280)))
    # ISIC_0000000: a dermoscopy photo of a naevus.
    photo = Image.open(DATA / "dermatology" / "ISIC_0000000" / "ISIC_0000000.jpg").convert("RGB")
    write(out("modality-image2d", "dermoscopy.jpg"), jpeg(photo))
    # Wikimedia Commons: a fundus photo of a right eye.
    fundus = DATA / "dermatology" / "fundus-commons-right-eye" / "Fundus_photo_right_eye.jpg"
    pixels = np.array(Image.open(fundus).convert("RGB"))
    # The camera's line under the picture (its model and a clock time) is painted out.
    pixels[2280:] = 0
    write(out("modality-image2d", "fundus.jpg"), jpeg(fit(Image.fromarray(pixels), 1200)))


# --- A whole slide: a pyramidal TIFF of JPEG tiles ------------------------------------------------

TILE = 256


def tiled(level: np.ndarray) -> list[bytes]:
    """The level's tiles, row by row, each a JPEG of a full tile (edges padded with glass white)."""
    rows, columns = level.shape[:2]
    tiles = []
    for y in range(0, rows, TILE):
        for x in range(0, columns, TILE):
            tile = np.full((TILE, TILE, 3), 255, np.uint8)
            part = level[y : y + TILE, x : x + TILE]
            tile[: part.shape[0], : part.shape[1]] = part
            buffer = io.BytesIO()
            Image.fromarray(tile).save(buffer, "JPEG", quality=80, subsampling=2)
            tiles.append(buffer.getvalue())
    return tiles


def pyramid_tiff(levels: list[np.ndarray], mpp: float) -> bytes:
    """A little-endian classic TIFF, level 0 first, each level's directory then its tiles.

    YCbCr JPEG tiles that each hold their own tables (no JPEGTables), and the pixel size as a
    resolution in pixels per centimetre, which is all a plain TIFF can say of it.
    """
    short, long_, rational = 3, 4, 5
    resolution = (round(10_000_000 / mpp), 1000)
    data = bytearray(b"II*\0\0\0\0\0")
    previous = 4  # where the offset of the next directory goes
    for index, level in enumerate(levels):
        tiles = tiled(level)
        offsets = []
        for tile in tiles:
            offsets.append(len(data))
            data += tile + (b"\0" if len(tile) % 2 else b"")
        entries = [
            (254, long_, [0 if index == 0 else 1]),
            (256, long_, [level.shape[1]]),
            (257, long_, [level.shape[0]]),
            (258, short, [8, 8, 8]),
            (259, short, [7]),  # JPEG
            (262, short, [6]),  # YCbCr
            (277, short, [3]),
            (282, rational, list(resolution)),
            (283, rational, list(resolution)),
            (284, short, [1]),
            (296, short, [3]),  # centimetres
            (322, short, [TILE]),
            (323, short, [TILE]),
            (324, long_, offsets),
            (325, long_, [len(tile) for tile in tiles]),
            (530, short, [2, 2]),  # YCbCrSubSampling, as the tiles are encoded
        ]
        # Values that do not fit in their entry go first, then the directory.
        places = []
        for _tag, kind, values in entries:
            raw = b"".join(struct.pack("<H" if kind == short else "<I", value) for value in values)
            if len(raw) > 4:
                places.append(len(data))
                data += raw + (b"\0" if len(raw) % 2 else b"")
            else:
                places.append(raw.ljust(4, b"\0"))
        struct.pack_into("<I", data, previous, len(data))
        data += struct.pack("<H", len(entries))
        for (tag, kind, values), place in zip(entries, places, strict=True):
            count = len(values) // 2 if kind == rational else len(values)
            data += struct.pack("<HHI", tag, kind, count)
            data += place if isinstance(place, bytes) else struct.pack("<I", place)
        previous = len(data)
        data += b"\0\0\0\0"
    return bytes(data)


def slide() -> None:
    """OpenSlide's CMU-1-Small-Region: an H&E-stained section at 0.499 µm a pixel, three levels."""
    source = DATA / "pathology" / "Aperio-CMU-1-Small-Region" / "CMU-1-Small-Region.svs"
    with tifffile.TiffFile(source) as tiff:
        level = tiff.pages[0].asarray()
    levels = [level]
    for _ in range(2):
        half = Image.fromarray(levels[-1])
        size = (half.width // 2, half.height // 2)
        levels.append(np.asarray(half.resize(size, Image.Resampling.BOX)))
    write(out("modality-slide", "cmu-1.tiff"), pyramid_tiff(levels, 0.499))


# --- A signal: PTB-XL's 12-lead ECG as plain EDF --------------------------------------------------

LEADS = ["I", "II", "III", "aVR", "aVL", "aVF", "V1", "V2", "V3", "V4", "V5", "V6"]


def ecg() -> None:
    """PTB-XL 00001: 10 s of 12 leads at 500 Hz, the record's integers as they are (1 µV each)."""
    folder = DATA / "signals" / "ptbxl-00001"
    header = (folder / "00001_hr.hea").read_text().split("\n")
    _, leads, rate, length = header[0].split()[:4]
    require((int(leads), int(rate), int(length)) == (12, 500, 5000), "PTB-XL record layout")
    for line, lead in zip(header[1:13], LEADS, strict=True):
        fields = line.split()
        same = fields[1:3] == ["16", "1000.0(0)/mV"] and fields[-1].lower() == lead.lower()
        require(same, f"PTB-XL lead {lead}")
    samples = np.frombuffer((folder / "00001_hr.dat").read_bytes(), "<i2").reshape(5000, 12)
    seconds = 10

    def field(value: object, width: int) -> str:
        return str(value).ljust(width)[:width]

    text = "".join(
        [
            field(0, 8),
            field("X X X X", 80),  # EDF's placeholders for an unnamed patient
            field("Startdate X X X X", 80),
            "01.01.85",
            "00.00.00",
            field(256 * (len(LEADS) + 1), 8),
            field("", 44),
            field(seconds, 8),
            field(1, 8),
            field(len(LEADS), 4),
            *(field(lead, 16) for lead in LEADS),
            *(field("", 80) for _ in LEADS),
            *(field("mV", 8) for _ in LEADS),
            *(field("-32.768", 8) for _ in LEADS),
            *(field("32.767", 8) for _ in LEADS),
            *(field(-32768, 8) for _ in LEADS),
            *(field(32767, 8) for _ in LEADS),
            *(field("", 80) for _ in LEADS),
            *(field(500, 8) for _ in LEADS),
            *(field("", 32) for _ in LEADS),
        ]
    )
    # One data record a second: each lead's 500 samples in turn.
    records = samples.reshape(seconds, 500, 12).transpose(0, 2, 1).astype("<i2")
    write(out("modality-signal", "ecg.edf"), text.encode("ascii") + records.tobytes())


# --- A mesh: binary STL with an empty header ------------------------------------------------------


def heart() -> None:
    """A heart model, drawn at about 920 units tall: scaled to a heart's 12 cm, centred."""
    source = DATA / "mesh" / "commons-heart-stl" / "3D_model_of_a_human_heart.stl"
    stl = source.read_bytes()
    (count,) = struct.unpack_from("<I", stl, 80)
    require(len(stl) == 84 + 50 * count, "binary STL")
    triangle = np.dtype([("normal", "<f4", 3), ("corners", "<f4", (3, 3)), ("attribute", "<u2")])
    triangles = np.frombuffer(stl, triangle, count, 84).copy()
    corners = triangles["corners"].astype(np.float64)
    low, high = corners.reshape(-1, 3).min(axis=0), corners.reshape(-1, 3).max(axis=0)
    scale = 120 / (high - low).max()
    triangles["corners"] = ((corners - (low + high) / 2) * scale).astype(np.float32)
    # The header's text (the converter's name) goes; normals and attributes stay as they are.
    write(out("modality-mesh", "heart.stl"), bytes(80) + stl[80:84] + triangles.tobytes())


# --- Clips: VP9 in WebM, no audio, no tags --------------------------------------------------------


def webm(source: Path, target: Path, first: float, seconds: float, filters: str, crf: int) -> None:
    temporary = target.with_suffix(".tmp.webm")
    subprocess.run(  # noqa: S603 - ffmpeg found on PATH, fixed arguments
        [  # noqa: S607
            "ffmpeg",
            *["-hide_banner", "-loglevel", "error", "-nostdin", "-y"],
            *["-ss", str(first), "-t", str(seconds), "-i", str(source)],
            *["-vf", f"{filters},fps=15", "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p"],
            *["-crf", str(crf), "-b:v", "0", "-g", "45", "-keyint_min", "45"],
            *["-deadline", "good", "-cpu-used", "1", "-threads", "1", "-row-mt", "0"],
            *["-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1"],
            *["-fflags", "+bitexact", "-flags", "+bitexact", "-f", "webm", str(temporary)],
        ],
        check=True,
    )
    data = temporary.read_bytes()
    temporary.unlink()
    write(target, data)


def clips() -> None:
    # Wikimedia Commons: a left kidney, cut to the scan and its labels (the line above them, cut
    # off at the source's top edge, is left out).
    webm(
        DATA / "ultrasound" / "commons-kidney" / "Human_Kidney_Ultrasound_Scan.webm",
        out("modality-ultrasound", "kidney.webm"),
        0,
        6,
        "crop=1180:770:420:210,scale=640:-2",
        34,
    )
    # Wikimedia Commons (Di Saverio et al.): laparoscopic suture of a perforated peptic ulcer.
    webm(
        DATA / "video" / "commons-laparoscopic-ulcer" / "laparoscopic-perforated-ulcer.mp4",
        out("modality-video", "laparoscopy.webm"),
        40,
        12,
        "null",
        34,
    )


if __name__ == "__main__":
    chest_ct()
    brain_mri()
    pictures()
    slide()
    ecg()
    heart()
    clips()
