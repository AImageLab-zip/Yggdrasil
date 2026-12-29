"""Covered parts of pictures in exports (``specs/annotation/covers-v1.md``, native-v1 §14): every
format written with black pixels is read back with its own library; everything outside the boxes is
what it was; the originals keep their bytes; and a box that cannot be applied stops the export."""

from __future__ import annotations

import gzip
import io
import json
from pathlib import Path
from typing import Any

import pytest

np = pytest.importorskip("numpy")
nib: Any = pytest.importorskip("nibabel")
pydicom: Any = pytest.importorskip("pydicom")
pytest.importorskip("PIL")

from fake_export_api import HOST_DESCRIPTOR, FakeExportApi  # noqa: E402
from PIL import Image  # noqa: E402
from PIL.PngImagePlugin import PngInfo  # noqa: E402
from pydicom.data import get_testdata_file  # noqa: E402
from pydicom.dataset import Dataset  # noqa: E402
from pydicom.sequence import Sequence as DicomSequence  # noqa: E402
from test_export import files_of, run_one, schema  # noqa: E402

from yggdrasil_processor.crypto import uuid7  # noqa: E402
from yggdrasil_processor.export.covers import (  # noqa: E402
    COVERS_REF,
    COVERS_TYPE,
    Cover,
    CoverError,
    Region,
    blacken,
    covers_digest,
)
from yggdrasil_processor.export.native import ParameterError, Parameters  # noqa: E402
from yggdrasil_processor.labelmap import Geometry  # noqa: E402
from yggdrasil_processor.volumes import labelmap_bytes  # noqa: E402

ENCODED = Path(__file__).with_name("encoded")
HEIC_SIZE = (64, 48)
"""The sample's, as `packages/deid/tests/heic.test.ts` reads it."""
DICOM = {"format": "dicom", "mediaType": "application/dicom"}


def box(x: tuple[int, int], y: tuple[int, int], z: tuple[int, int | None] = (0, 0)) -> Region:
    return Region("c", x, y, z)


def read(name: str) -> bytes:
    path = get_testdata_file(name, download=False)
    assert isinstance(path, str)
    return Path(path).read_bytes()


def outside(shape: tuple[int, ...], *regions: Region) -> Any:
    """True for the pixels of ``[frame, row, column]`` outside ``regions``."""
    mask = np.ones(shape, bool)
    for r in regions:
        last = shape[0] - 1 if r.z[1] is None else r.z[1]
        mask[r.z[0] : last + 1, r.y[0] : r.y[1] + 1, r.x[0] : r.x[1] + 1] = False
    return mask


def pixels(data: bytes) -> tuple[pydicom.Dataset, Any]:
    """An instance and its decoded pixels as ``[frame, row, column, (sample)]``."""
    dataset = pydicom.dcmread(io.BytesIO(data))
    array = dataset.pixel_array
    return dataset, array if int(dataset.get("NumberOfFrames") or 1) > 1 else array[None]


# --- One file -----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("name", "at"),
    [
        ("CT_small.dcm", (43, 45)),
        ("MR_small.dcm", (43, 45)),
        ("MR_small_implicit.dcm", (43, 45)),
        ("examples_rgb_color.dcm", (190, 101)),
    ],
)
def test_uncompressed_dicom_changes_only_the_covered_bytes(name: str, at: tuple[int, int]) -> None:
    data = read(name)
    region = box((at[0], at[0] + 17), (at[1], at[1] + 4))
    done = blacken(data, DICOM, [region])
    before, was = pixels(data)
    after, now = pixels(done)
    left = outside(was.shape[:3], region)
    assert (now[left] == was[left]).all()
    black = min(0, int(was.min()))
    assert (now[~left] == black).all()
    # Not a byte of the file differs but in the box's pixels.
    changed = np.flatnonzero(np.frombuffer(data, np.uint8) != np.frombuffer(done, np.uint8))
    assert len(data) == len(done)
    assert 0 < len(changed) <= 18 * 5 * int(before.SamplesPerPixel) * before.BitsAllocated // 8
    assert after.SOPInstanceUID == before.SOPInstanceUID


@pytest.mark.parametrize(
    "name",
    [
        "MR_small_RLE.dcm",
        "MR_small_jp2klossless.dcm",
        "SC_rgb_jpeg_dcmtk.dcm",
        "SC_rgb_rle_2frame.dcm",
        "examples_jpeg2k.dcm",
        "examples_ybr_color.dcm",
    ],
)
def test_compressed_dicom_is_decoded_not_compressed_again(name: str) -> None:
    data = read(name)
    _, was = pixels(data)
    region = box((2, 11), (4, 30), (0, None))
    after, now = pixels(blacken(data, DICOM, [region]))
    left = outside(was.shape[:3], region)
    if after.PhotometricInterpretation == "RGB" and name == "examples_ybr_color.dcm":
        was = pydicom.pixels.pixel_array(io.BytesIO(data))
    assert (now[left] == was[left]).all()
    assert (now[~left] == min(0, int(was.min()))).all()
    assert not after.file_meta.TransferSyntaxUID.is_compressed
    assert after.SOPInstanceUID == pydicom.dcmread(io.BytesIO(data)).SOPInstanceUID


def test_monochrome1_is_black_at_the_top_of_its_range() -> None:
    dataset = pydicom.dcmread(io.BytesIO(read("MR_small.dcm")))
    dataset.PhotometricInterpretation = "MONOCHROME1"
    dataset.PixelRepresentation = 0
    dataset.BitsStored, dataset.HighBit = 12, 11
    dataset.PixelData = (np.arange(64 * 64, dtype="<u2") % 4000).tobytes()
    raw = io.BytesIO()
    dataset.save_as(raw)
    _, now = pixels(blacken(raw.getvalue(), DICOM, [box((0, 3), (0, 0))]))
    assert now[0, 0, :5].tolist() == [4095, 4095, 4095, 4095, 4]


def test_a_dicom_icon_and_overlays_do_not_keep_the_covered_part() -> None:
    dataset = pydicom.dcmread(io.BytesIO(read("CT_small.dcm")))
    icon = Dataset()
    icon.Rows, icon.Columns, icon.BitsAllocated, icon.PixelData = 2, 2, 8, b"\1\2\3\4"
    dataset.IconImageSequence = DicomSequence([icon])
    bits = np.ones(128 * 128, np.uint8)
    dataset.add_new((0x6000, 0x0010), "US", 128)
    dataset.add_new((0x6000, 0x0011), "US", 128)
    dataset.add_new((0x6000, 0x0050), "SS", [1, 1])
    dataset.add_new((0x6000, 0x0100), "US", 1)
    dataset.add_new((0x6000, 0x3000), "OW", np.packbits(bits, bitorder="little").tobytes())
    raw = io.BytesIO()
    dataset.save_as(raw)
    region = box((10, 20), (30, 40))
    after, now = pixels(blacken(raw.getvalue(), DICOM, [region]))
    assert "IconImageSequence" not in after
    left = outside((1, 128, 128), region)
    overlay = after.overlay_array(0x6000)[None]
    assert not overlay[~left].any()
    assert overlay[left].all()
    assert (now[left] == dataset.pixel_array[None][left]).all()


def test_dicom_with_a_second_picture_stops() -> None:
    dataset = pydicom.dcmread(io.BytesIO(read("CT_small.dcm")))
    inner = Dataset()
    inner.BitsAllocated, inner.PixelData = 8, b"\1\2"
    dataset.ReferencedImageSequence = DicomSequence([inner])
    raw = io.BytesIO()
    dataset.save_as(raw)
    with pytest.raises(CoverError, match="second picture"):
        blacken(raw.getvalue(), DICOM, [box((0, 1), (0, 1))])


@pytest.mark.parametrize("name", ["CT_small.dcm", "SC_rgb_rle_2frame.dcm"])
def test_dicom_with_frames_its_header_does_not_state_stops(name: str) -> None:
    dataset = pydicom.dcmread(io.BytesIO(read(name)))
    if dataset.file_meta.TransferSyntaxUID.is_compressed:
        dataset.NumberOfFrames = 1
    else:
        # A second frame, which no viewer shows and nobody can cover.
        dataset.PixelData = dataset.PixelData * 2
    raw = io.BytesIO()
    dataset.save_as(raw)
    with pytest.raises(CoverError, match="than its header states"):
        blacken(raw.getvalue(), DICOM, [box((0, 3), (0, 3))])


@pytest.mark.parametrize(
    ("name", "why"),
    [
        ("MR_small_bigendian.dcm", "big-endian"),
        ("waveform_ecg.dcm", "no image"),
        ("SC_ybr_full_422_uncompressed.dcm", "shared colours"),
        ("MR_truncated.dcm", "."),
    ],
)
def test_dicom_that_cannot_be_written_stops(name: str, why: str) -> None:
    with pytest.raises(CoverError, match=why):
        blacken(read(name), DICOM, [box((0, 3), (0, 3))])


def test_dicom_without_a_decoder_stops() -> None:
    dataset = pydicom.dcmread(io.BytesIO(read("MR_small_RLE.dcm")))
    dataset.file_meta.TransferSyntaxUID = pydicom.uid.MPEG4HP41  # A video in DICOM.
    raw = io.BytesIO()
    dataset.save_as(raw)
    with pytest.raises(CoverError, match="no decoder"):
        blacken(raw.getvalue(), DICOM, [box((0, 3), (0, 3))])


@pytest.mark.parametrize(
    ("name", "original"),
    [
        ("mr-jpeg-lossless.dcm", "MR_small.dcm"),
        ("mr-jpeg-lossless-sv1.dcm", "MR_small.dcm"),
        ("mr-jpeg-ls.dcm", "MR_small.dcm"),
        ("mr-htj2k-lossless.dcm", "MR_small.dcm"),
        ("rgb-jpeg-lossless-sv1.dcm", "rgb-uncompressed.dcm"),
    ],
)
def test_lossless_dicom_is_exact(name: str, original: str) -> None:
    """Instances GDCM and OpenJPH encoded, against the pixels they were made from."""
    pytest.importorskip("libjpeg")
    data = (ENCODED / name).read_bytes()
    before = pydicom.dcmread(io.BytesIO(data))
    assert before.file_meta.TransferSyntaxUID.is_compressed
    local = ENCODED / original
    _, was = pixels(local.read_bytes() if local.exists() else read(original))
    region = box((5, 20), (10, 30))
    after, now = pixels(blacken(data, DICOM, [region]))
    left = outside(was.shape[:3], region)
    assert (now[left] == was[left]).all()
    assert (now[~left] == min(0, int(was.min()))).all()
    assert after.file_meta.TransferSyntaxUID == pydicom.uid.ExplicitVRLittleEndian
    assert after.SOPInstanceUID == before.SOPInstanceUID


@pytest.mark.parametrize("turned", [False, True])
def test_heic_comes_out_as_png_as_viewers_show_it(turned: bool) -> None:
    heif = pytest.importorskip("pillow_heif")
    rng = np.random.default_rng(4)
    image = Image.fromarray(rng.integers(0, 255, (64, 96, 3), np.uint8), "RGB")
    raw = io.BytesIO()
    exif = Image.Exif()
    exif[0x010E] = "Mario Rossi"
    if turned:
        exif[0x0112] = 6  # The encoder writes it as the file's own rotation.
    heif.from_pillow(image).save(raw, quality=90, exif=exif.tobytes())
    done = blacken(raw.getvalue(), {"format": "heic"}, [box((0, 9), (0, 4))])
    assert done.startswith(b"\x89PNG") and b"Rossi" not in done
    now = np.asarray(Image.open(io.BytesIO(done)))
    was = np.asarray(heif.open_heif(raw).to_pillow())
    assert now.shape == was.shape == ((96, 64, 3) if turned else (64, 96, 3))
    left = outside((1, *was.shape[:2]), box((0, 9), (0, 4)))[0]
    assert (now[left] == was[left]).all()
    assert not now[~left].any()


def test_a_phones_heic_photo_keeps_the_size_the_app_recorded() -> None:
    pytest.importorskip("pillow_heif")
    path = Path(__file__).parents[3] / "packages/deid/tests/heic/photo.heic"
    if not path.exists():
        pytest.skip("the web packages' samples are not here")
    done = blacken(path.read_bytes(), {"format": "heic"}, [box((0, 1), (0, 1))])
    assert Image.open(io.BytesIO(done)).size == HEIC_SIZE


def test_a_box_outside_the_image_stops() -> None:
    for region in (box((500, 600), (0, 3)), box((0, 3), (0, 3), (1, None))):
        with pytest.raises(CoverError, match="outside"):
            blacken(read("CT_small.dcm"), DICOM, [region])


@pytest.mark.parametrize("mode", ["1", "L", "LA", "P", "RGB", "RGBA", "I;16"])
def test_png(mode: str) -> None:
    rng = np.random.default_rng(1)
    if mode == "I;16":
        image = Image.fromarray(rng.integers(1, 60_000, (40, 60), np.uint16))
    else:
        image = Image.fromarray(rng.integers(1, 255, (40, 60, 4), np.uint8), "RGBA")
        image = image.convert("RGB").quantize(64) if mode == "P" else image.convert(mode)
    assert image.mode == mode
    raw = io.BytesIO()
    text = PngInfo()
    text.add_text("Comment", "Mario Rossi")
    image.save(raw, "PNG", pnginfo=text)
    region = box((55, 200), (0, 9))
    done = blacken(raw.getvalue(), {"format": "png"}, [region])
    assert b"Rossi" not in done
    result = Image.open(io.BytesIO(done))
    assert result.size == image.size
    same = image.convert("RGB") if mode == "P" else image
    was, now = np.asarray(same), np.asarray(result)
    left = outside((1, 40, 60), region)[0]
    assert (was[left] == now[left]).all()
    covered = np.asarray(result if mode == "I;16" else result.convert("RGB"))[~left]
    assert covered.size
    assert not covered.any()


def test_jpeg_comes_out_as_png_with_every_other_pixel_as_it_was() -> None:
    rng = np.random.default_rng(2)
    image = Image.fromarray(rng.integers(0, 255, (48, 64, 3), np.uint8), "RGB")
    exif = Image.Exif()
    exif[0x010E] = "Mario Rossi"
    raw = io.BytesIO()
    image.save(raw, "JPEG", exif=exif, quality=70)
    done = blacken(raw.getvalue(), {"format": "jpeg"}, [box((0, 9), (0, 9))])
    assert done.startswith(b"\x89PNG")
    assert b"Rossi" not in done
    was = np.asarray(Image.open(raw))
    now = np.asarray(Image.open(io.BytesIO(done)))
    assert not now[:10, :10].any()
    left = outside((1, 48, 64), box((0, 9), (0, 9)))[0]
    assert (was[left] == now[left]).all()


def test_pictures_that_lose_something_stop() -> None:
    frames = [Image.new("L", (8, 8), shade) for shade in (10, 20)]
    raw = io.BytesIO()
    frames[0].save(raw, "PNG", save_all=True, append_images=frames[1:])
    with pytest.raises(CoverError, match="animated"):
        blacken(raw.getvalue(), {"format": "png"}, [box((0, 1), (0, 1))])
    cmyk = io.BytesIO()
    Image.new("CMYK", (8, 8)).save(cmyk, "JPEG")
    with pytest.raises(CoverError, match="CMYK"):
        blacken(cmyk.getvalue(), {"format": "jpeg"}, [box((0, 1), (0, 1))])
    with pytest.raises(CoverError, match="cannot be read"):
        blacken(b"not a picture", {"format": "png"}, [box((0, 1), (0, 1))])
    with pytest.raises(CoverError, match="MiB"):
        blacken(jpeg(), {"format": "jpeg"}, [box((0, 1), (0, 1))], limit=10)


@pytest.mark.parametrize("dtype", [np.uint8, np.int16, np.float32, ">i2"])
@pytest.mark.parametrize("packed", [True, False])
def test_nifti_on_every_volume_of_the_file(dtype: Any, packed: bool) -> None:
    rng = np.random.default_rng(3)
    low = -1000 if np.dtype(dtype).kind in "if" else 5
    values = rng.integers(low, 200, (12, 10, 6, 2)).astype(dtype)
    image = nib.Nifti1Image(values, np.diag([1, 1, 2, 1]), dtype=np.dtype(dtype))
    image.header.set_data_dtype(np.dtype(dtype))
    data = image.to_bytes()
    given = gzip.compress(data) if packed else data
    region = box((2, 4), (0, 3), (1, 2))
    done = blacken(given, {"format": "nifti"}, [region])
    raw = gzip.decompress(done) if packed else done
    assert raw[:352] == data[:352]
    now = np.asanyarray(nib.Nifti1Image.from_bytes(raw).dataobj)
    mask = np.zeros(values.shape, bool)
    mask[2:5, 0:4, 1:3, :] = True
    assert (now[~mask] == values[~mask]).all()
    assert (now[mask] == min(0, values.min())).all()
    # The same bytes every time: an archive part is written again after a lost lease.
    assert done == blacken(given, {"format": "nifti"}, [region])


def test_a_volume_with_voxels_its_header_does_not_state_stops() -> None:
    data = nib.Nifti1Image(np.ones((4, 4, 2), np.uint8), np.eye(4)).to_bytes()
    region = box((0, 1), (0, 1), (0, 0))
    assert blacken(data + b"\0\0", {"format": "nifti"}, [region])
    with pytest.raises(CoverError, match="more voxels"):
        blacken(data + bytes([7] * 16), {"format": "nifti"}, [region])
    head = (
        b"NRRD0005\ntype: uint8\ndimension: 3\nspace: left-posterior-superior\nsizes: 2 2 1\n"
        b"space directions: (1,0,0) (0,1,0) (0,0,1)\nkinds: domain domain domain\n"
        b"encoding: raw\nspace origin: (0,0,0)\n\n"
    )
    with pytest.raises(CoverError, match="more voxels"):
        blacken(head + bytes([9] * 8), {"format": "nrrd"}, [box((0, 0), (0, 0))])


@pytest.mark.parametrize("encoding", ["raw", "gzip"])
def test_nrrd(encoding: str) -> None:
    values = np.arange(5 * 4 * 3, dtype="<i2") - 20
    head = (
        "NRRD0005\ntype: short\ndimension: 3\nspace: left-posterior-superior\nsizes: 5 4 3\n"
        "space directions: (1,0,0) (0,1,0) (0,0,1)\nkinds: domain domain domain\n"
        f"endian: little\nencoding: {encoding}\nspace origin: (0,0,0)\n\n"
    ).encode()
    body = values.tobytes()
    data = head + (gzip.compress(body) if encoding == "gzip" else body)
    done = blacken(data, {"format": "nrrd"}, [box((0, 1), (0, 0), (2, 2))])
    assert done.startswith(head)
    rest = done[len(head) :]
    now = np.frombuffer(gzip.decompress(rest) if encoding == "gzip" else rest, "<i2")
    expected = values.copy()
    expected[2 * 20 : 2 * 20 + 2] = -20
    assert (now == expected).all()


# --- Covers and parameters ----------------------------------------------------------------------


def payload(
    low: list[float], high: list[float], space: str = "pixel", **extra: Any
) -> dict[str, Any]:
    selector: dict[str, Any] = {
        "space": space,
        "geometry": {"type": "Box", "min": low, "max": high},
    }
    if space == "voxel":
        selector["frameOfReference"] = "series"
    return {"body": {"label": "cover"}, "selector": selector, **extra}


def envelope(kind: str = "asset", **extra: Any) -> dict[str, Any]:
    target = {"kind": kind, "id": uuid7()}
    return {"id": uuid7(), "task": COVERS_REF, "type": COVERS_TYPE, "target": target, **extra}


def test_covers_parse() -> None:
    assert Cover.parse(envelope(), payload([0, 0], [4, 5])).last == 0
    held = Cover.parse(envelope(), payload([0, 0], [4, 5], frames={"first": 2}))
    assert (held.first, held.last) == (2, None)
    for wrong, given in (
        (envelope(task="text@1"), payload([0, 0], [4, 5])),
        (envelope("series"), payload([0, 0], [4, 5])),
        (envelope(), payload([0, 0, 0], [4, 5, 1], "voxel")),
        (envelope(), payload([5, 0], [4, 5])),
        (envelope(), payload([0, 0], [4, 5], frames={"first": 3, "last": 1})),
        (envelope(), payload([0, 0], [4, 5], track=uuid7())),
        (envelope(), {"body": {"label": "cover"}}),
        (envelope("series"), payload([0, 0, 0], [1, 1, 1], "patient-LPS")),
    ):
        with pytest.raises(CoverError):
            Cover.parse(wrong, given)


def test_parameters_state_the_covers() -> None:
    stated = {"apply": True, "count": 1, "sha256": "a" * 64}
    assert Parameters.parse({"formats": ["ygg-native"], "covers": stated}).covers == stated
    left = {"formats": ["ygg-native"], "covers": {"apply": False}}
    assert Parameters.parse({**left, "internal": True}).covers == {"apply": False}
    for wrong in (
        left,  # To share, covered parts are never left visible.
        {"formats": ["ygg-native"], "covers": {"apply": True}},
        {"formats": ["ygg-native"], "covers": {**stated, "count": 0}},
        {"formats": ["ygg-native"], "covers": {**stated, "sha256": "x"}},
        {"formats": ["ygg-native"], "internal": True, "covers": {"apply": 0}},
    ):
        with pytest.raises(ParameterError):
            Parameters.parse(wrong)


# --- An export ----------------------------------------------------------------------------------


def cover(
    fake: FakeExportApi, target: dict[str, Any], given: dict[str, Any], **extra: Any
) -> dict[str, Any]:
    about = {"kind": target["kind"], "id": target["id"]}
    made = fake.annotation(COVERS_REF, about, given, status="submitted", type_=COVERS_TYPE)
    return {**made, "kind": "cover", **extra}


def stated(covers: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
    pairs = [(c["envelope"]["id"], c["envelope"]["revision"]) for c in covers]
    return {
        "formats": ["ygg-native"],
        "covers": {"apply": True, "count": len(pairs), "sha256": covers_digest(pairs)},
        **extra,
    }


def png(shade: int = 200) -> bytes:
    raw = io.BytesIO()
    Image.new("RGB", (32, 24), (shade, shade, shade)).save(raw, "PNG")
    return raw.getvalue()


def jpeg() -> bytes:
    raw = io.BytesIO()
    Image.new("RGB", (32, 24), (90, 120, 200)).save(raw, "JPEG")
    return raw.getvalue()


def pictures(fake: FakeExportApi) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    patient = fake.entity("patient", None, {"pseudonym": "P-01"})
    study = fake.entity("study", patient["id"], {"label": "baseline"})
    series = fake.entity("series", study["id"], {"description": "Photos"}, modality="ygg.image2d@1")
    size = {"width": 32, "height": 24}
    made = {
        "png": fake.asset(
            series["id"],
            png(),
            {"kind": "asset", "format": "png", "mediaType": "image/png", "image": size},
        ),
        "jpeg": fake.asset(
            series["id"],
            jpeg(),
            {"kind": "asset", "format": "jpeg", "mediaType": "image/jpeg", "image": size},
        ),
        "plain": fake.asset(
            series["id"],
            png(120),
            {"kind": "asset", "format": "png", "mediaType": "image/png", "image": size},
        ),
        "video": fake.asset(
            series["id"],
            b"a video",
            {
                "kind": "asset",
                "format": "mp4",
                "mediaType": "video/mp4",
                "video": {**size, "codec": "avc1", "frames": 5, "duration": 1},
            },
        ),
    }
    return [patient, study, series, *made.values()], made


def failure(fake: FakeExportApi, export: str) -> str:
    assert fake.exports[export]["status"] == "failed"
    assert not fake.parts.get(export)
    return str(fake.note(export, fake.exports[export]["error"])["message"])


def test_an_export_blacks_out_the_covered_parts(tmp_path: Path) -> None:
    fake = FakeExportApi()
    objects, made = pictures(fake)
    covers = [
        cover(fake, made["png"], payload([0, 0], [9, 4])),
        cover(fake, made["png"], payload([20.4, 10], [25, 12])),
        cover(fake, made["jpeg"], payload([0, 0], [9, 4])),
    ]
    stored = dict(fake.objects)
    export = fake.add_export([*objects, *covers], stated(covers))
    run_one(fake, tmp_path)
    assert fake.exports[export]["status"] == "ready"
    files = files_of(fake.parts[export][1])
    # The originals are read, never written.
    assert fake.objects == stored

    folder = next(name for name in files if name.endswith(f"{made['png']['id']}.png"))
    now = np.asarray(Image.open(io.BytesIO(files[folder])))
    regions = (box((0, 9), (0, 4)), box((20, 25), (10, 12)))
    left = outside((1, 24, 32), *regions)[0]
    assert (now[left] == 200).all()
    assert not now[~left].any()

    base = folder.rsplit("/", 1)[0]
    covered = np.asarray(Image.open(io.BytesIO(files[f"{base}/{made['jpeg']['id']}.png"])))
    was = np.asarray(Image.open(io.BytesIO(jpeg())))
    left = outside((1, 24, 32), box((0, 9), (0, 4)))[0]
    assert (covered[left] == was[left]).all()
    assert not covered[~left].any()
    assert f"{base}/{made['jpeg']['id']}.jpg" not in files
    described = json.loads(files[f"{base}/{made['jpeg']['id']}.json"])
    assert described["covered"] is True
    assert described["meta"]["format"] == "png"
    # What nobody covered is the original, byte for byte.
    assert files[f"{base}/{made['plain']['id']}.png"] == png(120)
    assert "covered" not in json.loads(files[f"{base}/{made['plain']['id']}.json"])

    manifest = json.loads(files["manifest.json"])
    assert manifest["covers"] == {"applied": True, "boxes": 3, "files": 2}
    schema("urn:ygg:schema:export:manifest:1").validate(manifest)
    # Covers are no annotations of the archive.
    assert not any(name.startswith("annotations/") for name in files)
    assert manifest["selection"]["counts"]["annotations"] == 0


def ct_geometry() -> dict[str, Any]:
    return {
        "dimensions": [128, 128, 3],
        "spacing": [0.661468, 0.661468, 5],
        "origin": [-158.1, -179.0, -75.7],
        "direction": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    }


def ct_series(fake: FakeExportApi, shift: float = 0.0) -> tuple[list[Any], dict[str, Any], Any]:
    """Three CT slices of a volume, given out of order."""
    source = pydicom.dcmread(io.BytesIO(read("CT_small.dcm")))
    source.Modality, source.SeriesDescription = "MR", "T1w"  # BIDS takes MR alone.
    source.PixelSpacing = [0.661468, 0.661468]
    patient = fake.entity("patient", None, {"pseudonym": "P-02"})
    study = fake.entity("study", patient["id"], {})
    series = fake.entity(
        "series", study["id"], {"geometry": ct_geometry()}, modality="ygg.volume@1"
    )
    slices = {}
    for k in (2, 0, 1):
        position = [-158.1, -179.0, -75.7 + 5 * k + shift]
        source.ImagePositionPatient = position
        raw = io.BytesIO()
        source.save_as(raw)
        slices[k] = fake.asset(
            series["id"],
            raw.getvalue(),
            {
                "kind": "asset",
                **DICOM,
                "dicom": {
                    "rows": 128,
                    "columns": 128,
                    "imagePositionPatient": position,
                    "imageOrientationPatient": [1, 0, 0, 0, 1, 0],
                },
            },
        )
    return [patient, study, series, *slices.values()], series, slices


def test_a_box_on_a_volume_covers_its_slices_only(tmp_path: Path) -> None:
    fake = FakeExportApi()
    objects, series, slices = ct_series(fake)
    covers = [cover(fake, series, payload([0, 0, 1], [30, 10, 2], "voxel"))]
    export = fake.add_export([*objects, *covers], stated(covers))
    run_one(fake, tmp_path)
    assert fake.exports[export]["status"] == "ready"
    files = files_of(fake.parts[export][1])
    for k, asset in slices.items():
        name = next(n for n in files if n.endswith(f"{asset['id']}.dcm"))
        original = fake.plaintexts[asset["id"]]
        if k == 0:
            assert files[name] == original
            continue
        _, was = pixels(original)
        _, now = pixels(files[name])
        left = outside((1, 128, 128), box((0, 30), (0, 10)))
        assert (now[left] == was[left]).all()
        assert (now[~left] == min(0, int(was.min()))).all()
    assert json.loads(files["manifest.json"])["covers"]["files"] == 2


def test_exporters_never_read_a_covered_picture_uncovered(tmp_path: Path) -> None:
    formats = ["ygg-native", "bids"]
    fake = FakeExportApi(
        descriptor=json.dumps({**json.loads(HOST_DESCRIPTOR), "formats": formats}).encode()
    )
    objects, series, _ = ct_series(fake)
    series_target = {"kind": "series", "id": series["id"]}
    covers = [cover(fake, series, payload([0, 0, 0], [127, 127, 2], "voxel"))]
    geometry = Geometry.from_json(ct_geometry())
    mask = fake.asset(
        series["id"], labelmap_bytes(geometry, np.ones(geometry.dimensions, np.uint8))
    )
    body = {
        "mask": {"asset": mask["id"], "encoding": "nifti+gzip"},
        "segments": [{"value": 1, "label": "liver"}],
    }
    answer = fake.annotation("seg@3", series_target, {"body": body})
    parameters = stated(covers, formats=formats)
    export = fake.add_export([*objects, mask, answer, *covers], parameters)
    run_one(fake, tmp_path)
    assert fake.exports[export]["status"] == "ready", failure(fake, export)
    files = files_of(fake.parts[export][1])
    volumes = [data for name, data in files.items() if name.endswith("T1w.nii.gz")]
    assert volumes, files["bids/yggdrasil-report.json"]
    for data in volumes:
        values = np.asanyarray(nib.Nifti1Image.from_bytes(gzip.decompress(data)).dataobj)
        assert len(np.unique(values)) == 1


def test_a_box_that_cannot_be_applied_stops_the_export(tmp_path: Path) -> None:
    fake = FakeExportApi()
    objects, made = pictures(fake)
    cases = [
        ([cover(fake, made["video"], payload([0, 0], [9, 4], frames={"first": 0}))], "video"),
        ([cover(fake, made["png"], payload([40, 0], [50, 4]))], "png"),
        ([cover(fake, made["png"], payload([0, 0], [5, 4], frames={"first": 3}))], "png"),
    ]
    for covers, name in cases:
        export = fake.add_export([*objects, *covers], stated(covers))
        run_one(fake, tmp_path)
        message = failure(fake, export)
        assert "cannot be blacked out" in message
        assert made[name]["id"] in message
        assert "P-01" in message


@pytest.mark.parametrize(("shift", "first"), [(0.0, 7), (2.4, 0)])
def test_a_volumes_box_that_falls_on_no_file_stops_the_export(
    tmp_path: Path, shift: float, first: int
) -> None:
    """Past the last slice, and slices that are not where the series' geometry says."""
    fake = FakeExportApi()
    objects, series, _ = ct_series(fake, shift)
    covers = [cover(fake, series, payload([0, 0, first], [9, 9, 9], "voxel"))]
    export = fake.add_export([*objects, *covers], stated(covers))
    run_one(fake, tmp_path)
    assert "cannot be blacked out" in failure(fake, export)


def test_covers_a_server_leaves_out_stop_the_export(tmp_path: Path) -> None:
    fake = FakeExportApi()
    objects, made = pictures(fake)
    covers = [cover(fake, made["png"], payload([n, 0], [n + 2, 4])) for n in (0, 9)]
    parameters = stated(covers)
    for given, asked in (
        ([covers[0]], parameters),  # One is missing.
        ([], parameters),
        (covers, {"formats": ["ygg-native"]}),  # Not stated: a client's mistake.
        (covers, {"formats": ["ygg-native"], "internal": True, "covers": {"apply": False}}),
        ([{**covers[0], "signedBy": covers[1]["signedBy"]}, covers[1]], parameters),
    ):
        export = fake.add_export([*objects, *given], asked)
        run_one(fake, tmp_path)
        failure(fake, export)


def test_an_internal_export_may_leave_them(tmp_path: Path) -> None:
    fake = FakeExportApi()
    objects, made = pictures(fake)
    export = fake.add_export(
        objects, {"formats": ["ygg-native"], "internal": True, "covers": {"apply": False}}
    )
    run_one(fake, tmp_path)
    files = files_of(fake.parts[export][1])
    manifest = json.loads(files["manifest.json"])
    assert manifest["covers"] == {"applied": False}
    schema("urn:ygg:schema:export:manifest:1").validate(manifest)
    assert any(data == png() for data in files.values())
    assert made
