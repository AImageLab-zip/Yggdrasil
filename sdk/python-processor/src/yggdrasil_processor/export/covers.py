"""Blacks out the covered parts of pictures in the export worker's copy
(``specs/annotation/covers-v1.md``, ``specs/export/native-v1.md`` §14).

A cover is a box a member drew over a name or a label. :class:`CoverPlan` works out, from the
assets' metadata, which files each box falls on, so an export whose boxes cannot be placed fails
before anything is written; :func:`blacken` then rewrites one file's plaintext in memory. Every
pixel outside the boxes keeps its value:

- **DICOM, uncompressed:** the pixels' bytes are changed in place; no other byte of the file is.
- **DICOM, compressed:** decoded whole and written uncompressed (Explicit VR Little Endian), so
  nothing is compressed a second time. The icon, a small copy of the picture, is removed.
- **NIfTI and NRRD:** the voxels' bytes are changed in place, on every volume of the file; the
  header stays, and gzip data is compressed again.
- **PNG** is written again as PNG, and **JPEG** and **HEIC** as PNG, which loses nothing more
  (:func:`covered_meta` says so in the metadata). Previews inside the file go.

Anything else (a compression without a decoder here; a video or a whole slide, which the server
lets nobody cover) raises :class:`CoverError`: the export stops and names the file.
Nothing here ever leaves a box out.
"""

from __future__ import annotations

import io
import math
import uuid
import zlib
from collections.abc import Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from hashlib import sha256
from typing import TYPE_CHECKING, Any

from ..job import COVERS_REF
from ..labelmap import Geometry

if TYPE_CHECKING:
    import numpy.typing as npt

__all__ = [
    "COVERS_REF",
    "COVERS_TYPE",
    "Cover",
    "CoverError",
    "CoverPlan",
    "Region",
    "blacken",
    "covered_meta",
    "covers_digest",
    "missing",
]

COVERS_TYPE = "ygg.geometry.box@1"
MAX_BYTES = 1 << 30
"""Decoded bytes of one covered file: it is held in memory (the bundled worker has 2 GiB)."""

_NO_DECODER = {
    "mp4": "videos cannot be written again here",
    "webm": "videos cannot be written again here",
    "tiff": "whole-slide images cannot be written again here",
}
_WRITABLE = frozenset({"dicom", "nifti", "nrrd", "png", "jpeg", "heic"})
_POSITION = 0.25
"""How far, in voxels, a DICOM slice may lie from its place on the series' geometry."""


class CoverError(Exception):
    """A box cannot be applied: the export must stop."""


def missing() -> str | None:
    """What to install to black out pictures, or None."""
    try:
        import nibabel
        import numpy
        import PIL
        import pydicom
    except ImportError:
        return "numpy, nibabel, pydicom and pillow: install yggdrasil-processor[export,formats]"
    del nibabel, numpy, PIL, pydicom
    return None


def covers_digest(covers: Iterable[tuple[str, int]]) -> str:
    """The parameters' ``covers.sha256`` over ``(ID, revision)`` pairs."""
    pairs = sorted((uuid.UUID(cover_id).bytes, revision) for cover_id, revision in covers)
    return sha256(b"".join(i + r.to_bytes(4, "big") for i, r in pairs)).hexdigest()


@dataclass(frozen=True)
class Cover:
    """One box, as its verified payload says."""

    id: str
    target: tuple[str, str]
    low: tuple[float, ...]
    high: tuple[float, ...]
    first: int = 0
    last: int | None = 0
    """The frames it holds for (pixel boxes), both included; None: to the end."""

    @classmethod
    def parse(cls, envelope: Mapping[str, Any], payload: Mapping[str, Any]) -> Cover:
        """Refuses whatever is not a cover as covers-v1 §2 defines it."""
        cover_id = str(envelope["id"])
        if envelope.get("task") != COVERS_REF or envelope.get("type") != COVERS_TYPE:
            raise CoverError(f"{cover_id} is not a cover")
        target = (str(envelope["target"]["kind"]), str(envelope["target"]["id"]))
        selector = payload.get("selector")
        geometry = selector.get("geometry") if isinstance(selector, Mapping) else None
        if not isinstance(selector, Mapping) or not isinstance(geometry, Mapping):
            raise CoverError(f"cover {cover_id} has no box")
        size = {("pixel", "asset"): 2, ("voxel", "series"): 3}.get(
            (str(selector.get("space")), target[0])
        )
        if size is None or geometry.get("type") != "Box" or "track" in payload:
            raise CoverError(f"cover {cover_id} is not a box in its picture's own pixels")
        try:
            low = tuple(float(v) for v in geometry["min"])
            high = tuple(float(v) for v in geometry["max"])
            first = last = int(selector.get("frame", 0))
            held: int | None = last
            frames = payload.get("frames")
            if frames is not None:
                first = int(frames["first"])
                held = int(frames["last"]) if "last" in frames else None
        except (KeyError, TypeError, ValueError, OverflowError):
            raise CoverError(f"cover {cover_id} has an invalid box") from None
        if (
            len(low) != size
            or len(high) != size
            or not all(math.isfinite(v) for v in (*low, *high))
            or any(a > b for a, b in zip(low, high, strict=True))
            or first < 0
            or (held is not None and held < first)
            or (size == 3 and payload.get("frames") is not None)
        ):
            raise CoverError(f"cover {cover_id} has an invalid box")
        return cls(cover_id, target, low, high, first, held)


def _touched(low: float, high: float) -> tuple[int, int]:
    """The indices any part of which lies in ``low … high`` (covers-v1 §2), both included."""
    first, last = math.floor(low + 0.5), math.ceil(high - 0.5)
    return first, max(first, last)


@dataclass(frozen=True)
class Region:
    """A part of one file to black out: inclusive index ranges, not yet clipped to the image."""

    cover: str
    x: tuple[int, int]
    y: tuple[int, int]
    z: tuple[int, int | None]
    """Frames of a picture, or slices of a volume file; None: to the last."""


@dataclass
class CoverPlan:
    """The export's covers, placed on its files as the worker surveys them."""

    covers: list[Cover] = field(default_factory=list)
    regions: dict[str, list[Region]] = field(default_factory=dict)
    """Per asset, what to black out in it."""
    placed: set[str] = field(default_factory=set)
    """Covers that fall on at least one exported file."""
    _targets: dict[str, list[Cover]] = field(default_factory=dict)
    _series: dict[str, str] = field(default_factory=dict)
    """Covered series with an exported file, and one of its paths, for the error."""

    def add(self, cover: Cover) -> None:
        self.covers.append(cover)
        self._targets.setdefault(cover.target[1], []).append(cover)

    def covered(self, asset_id: str) -> bool:
        return asset_id in self.regions

    def asset(
        self,
        asset_id: str,
        series_id: str,
        path: str,
        meta: Mapping[str, Any] | None,
        geometry: Geometry | None,
    ) -> None:
        """Places the covers of a picture's file, or raises."""
        own = self._targets.get(asset_id, [])
        shared = self._targets.get(series_id, [])
        if not own and not shared:
            return
        fmt = str((meta or {}).get("format"))
        if meta is None or fmt not in _WRITABLE or "slide" in meta or "signal" in meta:
            reason = (
                _NO_DECODER["tiff" if meta and "slide" in meta else fmt]
                if (fmt in _NO_DECODER or (meta and "slide" in meta))
                else f"files of format {fmt} cannot be written again here"
            )
            raise CoverError(reason)
        if lacking := missing():
            raise CoverError(f"covering pictures needs {lacking}")
        found = [
            Region(
                c.id,
                _touched(c.low[0], c.high[0]),
                _touched(c.low[1], c.high[1]),
                (c.first, c.last),
            )
            for c in own
        ]
        if own and fmt in ("nifti", "nrrd"):
            raise CoverError("a box on a volume file names its series")
        if shared:
            self._series.setdefault(series_id, path)
            if geometry is None:
                raise CoverError("a box on a volume needs the series' geometry")
            for cover in shared:
                found.extend(_on_volume(cover, fmt, meta, geometry))
        if found:
            self.regions[asset_id] = found
            self.placed.update(region.cover for region in found)

    def check(self) -> None:
        """Once every file is surveyed: a box on an exported volume fell on one of its files."""
        for series_id, path in self._series.items():
            for cover in self._targets[series_id]:
                if cover.id not in self.placed:
                    raise CoverError(f"{path}: a box lies outside every image of the series")


def _on_volume(
    cover: Cover, fmt: str, meta: Mapping[str, Any], geometry: Geometry
) -> Iterator[Region]:
    x, y, k = (_touched(low, high) for low, high in zip(cover.low, cover.high, strict=True))
    if fmt in ("nifti", "nrrd"):
        yield Region(cover.id, x, y, k)
        return
    if fmt != "dicom":
        raise CoverError(f"files of format {fmt} hold no volume")
    for frame, at in enumerate(_slices(meta, geometry)):
        if k[0] <= at <= k[1]:
            yield Region(cover.id, x, y, (frame, frame))


def _slices(meta: Mapping[str, Any], geometry: Geometry) -> Iterator[int]:
    """The slice of ``geometry`` each frame of a DICOM instance lies on (volume-v1 §3): i is its
    column and j its row, or its metadata does not fit the series'."""
    dicom = meta.get("dicom") or {}
    positions = dicom.get("framePositions") or [dicom.get("imagePositionPatient")]
    orientation = dicom.get("imageOrientationPatient")
    if None in positions or orientation is None:
        if int(dicom.get("frames", 1)) == 1 and geometry.dimensions[2] == 1:
            yield 0
            return
        raise CoverError("the image does not say where in the series it lies")
    if len(positions) != int(dicom.get("frames", 1)):
        raise CoverError("the image does not say where its frames lie")
    axes = [*geometry.direction[0], *geometry.direction[1]]
    if any(abs(a - b) > 1e-3 for a, b in zip(axes, orientation, strict=True)):
        raise CoverError("the image is turned otherwise than its series")
    for position in positions:
        offset = [p - o for p, o in zip(position, geometry.origin, strict=True)]
        i, j, k = (
            sum(o * d for o, d in zip(offset, axis, strict=True)) / spacing
            for axis, spacing in zip(geometry.direction, geometry.spacing, strict=True)
        )
        if max(abs(i), abs(j), abs(k - round(k))) > _POSITION:
            raise CoverError("the image does not lie on its series' geometry")
        yield round(k)


# --- Files --------------------------------------------------------------------------------------


def covered_meta(meta: Mapping[str, Any]) -> dict[str, Any]:
    """The metadata of a file :func:`blacken` wrote: a JPEG or HEIC photo comes out as PNG."""
    if meta.get("format") in ("jpeg", "heic"):
        return {**meta, "format": "png", "mediaType": "image/png"}
    return dict(meta)


def blacken(
    data: bytes, meta: Mapping[str, Any], regions: Sequence[Region], limit: int = MAX_BYTES
) -> bytes:
    """``data`` with ``regions`` black. Raises :class:`CoverError` when it cannot be done, or
    when a region lies outside the image."""
    write = {
        "dicom": _dicom,
        "nifti": _nifti,
        "nrrd": _nrrd,
        "png": _picture,
        "jpeg": _picture,
        "heic": _heic,
    }
    try:
        return write[str(meta["format"])](data, regions, limit)
    except CoverError:
        raise
    except Exception as error:  # Decoders raise many types on files they cannot read.
        raise CoverError(f"it cannot be read ({type(error).__name__}: {error})") from error


def _clip(span: tuple[int, int | None], size: int) -> slice:
    first, last = span
    low, high = max(first, 0), size - 1 if last is None else min(last, size - 1)
    if low > high:
        raise CoverError("a box lies outside the image")
    return slice(low, high + 1)


def _fits(size: int, limit: int) -> None:
    if size > limit:
        raise CoverError(f"it holds more than {limit >> 20} MiB of pixels, too many to cover here")


def _lowest(values: npt.NDArray[Any]) -> Any:
    """The darkest value: 0, or a lower one where there are any (a CT's air)."""
    import numpy as np

    low = (
        np.nanmin(np.where(np.isfinite(values), values, 0))
        if values.dtype.kind == "f"
        else (values.min())
    )
    return min(values.dtype.type(0), low)


def _highest(values: npt.NDArray[Any]) -> Any:
    import numpy as np

    high = (
        np.nanmax(np.where(np.isfinite(values), values, 0))
        if values.dtype.kind == "f"
        else (values.max())
    )
    return max(values.dtype.type(0), high)


# --- NIfTI and NRRD


def _gunzip(data: bytes, limit: int) -> bytearray:
    """Every member of a gzip file, never more than ``limit`` bytes and a little."""
    out = bytearray()
    rest = data
    while rest[:2] == b"\x1f\x8b":
        inflate = zlib.decompressobj(wbits=31)
        out += inflate.decompress(rest, limit + (1 << 16) - len(out))
        _fits(len(out), limit)
        if not inflate.eof:
            raise CoverError("its gzip data is truncated")
        rest = inflate.unused_data
    return out


def _gzip(data: bytes | bytearray | memoryview) -> bytes:
    deflate = zlib.compressobj(6, wbits=31)  # No name and no time: the same bytes every time.
    return deflate.compress(data) + deflate.flush()


def _nifti(data: bytes, regions: Sequence[Region], limit: int) -> bytes:
    import nibabel as nib
    import numpy as np

    packed = data[:2] == b"\x1f\x8b"
    raw = _gunzip(data, limit) if packed else bytearray(data)
    two = bytes(raw[:4]) in (b"\x1c\x02\x00\x00", b"\x00\x00\x02\x1c")
    klass: Any = nib.Nifti2Header if two else nib.Nifti1Header
    header = klass.from_fileobj(io.BytesIO(bytes(raw[:544])), check=False)
    dtype = np.dtype(header.get_data_dtype())
    shape = tuple(int(n) for n in header.get_data_shape())
    shape = (*shape, *(1,) * (3 - len(shape)))
    offset = int(header["vox_offset"])
    if offset < 348:
        raise CoverError("its voxels are in another file")
    _fits(math.prod(shape) * dtype.itemsize, limit)
    _nothing_after(memoryview(raw)[offset + math.prod(shape) * dtype.itemsize :])
    voxels = np.frombuffer(raw, dtype, math.prod(shape), offset).reshape(shape, order="F")
    if dtype.fields is not None:  # RGB24, RGBA32.
        black: Any = np.zeros((), dtype)
        if "A" in dtype.fields:
            black["A"] = 255
    elif dtype.kind in "iuf":
        slope = float(header["scl_slope"])
        black = _highest(voxels) if math.isfinite(slope) and slope < 0 else _lowest(voxels)
    else:
        raise CoverError(f"voxels of type {dtype} have no black")
    for region in regions:
        voxels[_clip(region.x, shape[0]), _clip(region.y, shape[1]), _clip(region.z, shape[2])] = (
            black
        )
    return _gzip(raw) if packed else bytes(raw)


def _nothing_after(rest: bytes | bytearray | memoryview) -> None:
    """Voxels beyond those the header states show in no viewer: nobody could cover them."""
    if bytes(rest).strip(b"\0\r\n"):
        raise CoverError("it holds more voxels than its header states, which nobody can see")


def _nrrd(data: bytes, regions: Sequence[Region], limit: int) -> bytes:
    import numpy as np

    from ..volumes import VolumeError
    from ..volumes import _nrrd as parse

    # The asset may itself be gzip-compressed (`application/gzip`).
    packed = data[:2] == b"\x1f\x8b"
    whole = bytes(_gunzip(data, limit)) if packed else data
    try:
        nrrd = parse(whole)
    except VolumeError as error:
        raise CoverError(str(error)) from None
    encoding = nrrd.fields.get("encoding", "").strip().lower()
    body = whole[nrrd.data_at :]
    if encoding in ("gzip", "gz"):
        raw = _gunzip(body, limit)
    elif encoding == "raw":
        raw = bytearray(body)
    else:
        raise CoverError(f"NRRD encoding {encoding} cannot be written again here")
    count = nrrd.geometry.voxels * nrrd.volumes
    _fits(count * nrrd.dtype.itemsize, limit)
    spatial = nrrd.geometry.dimensions
    shape = (nrrd.volumes, *spatial) if nrrd.list_axis == 0 else (*spatial, nrrd.volumes)
    _nothing_after(memoryview(raw)[count * nrrd.dtype.itemsize :])
    voxels = np.frombuffer(raw, nrrd.dtype, count).reshape(shape, order="F")
    if nrrd.list_axis == 0:
        voxels = np.moveaxis(voxels, 0, -1)
    black = _lowest(voxels)
    for region in regions:
        voxels[
            _clip(region.x, spatial[0]), _clip(region.y, spatial[1]), _clip(region.z, spatial[2])
        ] = black
    whole = whole[: nrrd.data_at] + (_gzip(raw) if encoding != "raw" else bytes(raw))
    return _gzip(whole) if packed else whole


# --- DICOM

_COLOUR = {"RGB": (0, 0, 0), "YBR_FULL": (0, 128, 128)}
_NATIVE = frozenset({"1.2.840.10008.1.2", "1.2.840.10008.1.2.1"})
_DEFLATED = "1.2.840.10008.1.2.1.99"


def _dicom(data: bytes, regions: Sequence[Region], limit: int) -> bytes:
    import numpy as np
    from pydicom import dcmread

    dataset = dcmread(io.BytesIO(data))
    syntax = str(dataset.file_meta.TransferSyntaxUID)
    if "PixelData" not in dataset:
        raise CoverError("it holds no image")
    frames = int(dataset.get("NumberOfFrames") or 1)
    rows, columns = int(dataset.Rows), int(dataset.Columns)
    samples = int(dataset.get("SamplesPerPixel", 1))
    allocated = int(dataset.BitsAllocated)
    if allocated not in (8, 16, 32):
        raise CoverError(f"pixels of {allocated} bits cannot be written again here")
    size = frames * rows * columns * samples * allocated // 8
    _fits(size, limit)
    # Read before the walk below, which replaces the raw element.
    value_at = getattr(dataset.get_item("PixelData"), "value_tell", None)
    # What else shows the picture: its icon goes, and overlays are cleared under the boxes.
    changed = _remove_icons(dataset)
    changed = _clear_overlays(dataset, regions, frames) or changed

    if syntax in _NATIVE:
        if str(dataset.PhotometricInterpretation).startswith("YBR") and (
            dataset.PhotometricInterpretation != "YBR_FULL"
        ):
            raise CoverError("uncompressed pixels with shared colours cannot be written here")
        _whole(len(dataset.PixelData), size)
        if changed or value_at is None:
            pixels = bytearray(dataset.PixelData)
            _blacken_pixels(pixels, 0, dataset, regions, frames, np)
            dataset.PixelData = bytes(pixels)
            return _written(dataset)
        # Not a byte of the file changes but the pixels under the boxes.
        whole = bytearray(data)
        _blacken_pixels(whole, value_at, dataset, regions, frames, np)
        return bytes(whole)
    if dataset.file_meta.TransferSyntaxUID.is_compressed and syntax != _DEFLATED:
        _whole_frames(dataset, frames)
        try:
            # Colours come out as RGB; the instance keeps its UID.
            dataset.decompress(generate_instance_uid=False)
        except (NotImplementedError, RuntimeError) as error:
            name = dataset.file_meta.TransferSyntaxUID.name
            raise CoverError(f"no decoder here reads its compression, {name}") from error
        for keyword in ("ExtendedOffsetTable", "ExtendedOffsetTableLengths"):
            if keyword in dataset:
                delattr(dataset, keyword)
    elif syntax == _DEFLATED:
        from pydicom.uid import ExplicitVRLittleEndian

        dataset.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    else:
        raise CoverError("big-endian pixels cannot be written again here")
    pixels = bytearray(dataset.PixelData)
    _whole(len(pixels), size)
    _blacken_pixels(pixels, 0, dataset, regions, frames, np)
    dataset.PixelData = bytes(pixels)
    return _written(dataset)


def _whole(held: int, stated: int) -> None:
    """The pixels are those the header states: a frame beyond them no viewer shows, so nobody
    could cover it, and it would leave as it is. (One byte pads an odd length.)"""
    if held < stated:
        raise CoverError("its pixel data is truncated")
    if held > stated + 1:
        raise CoverError("it holds more pixels than its header states, which nobody can see")


def _whole_frames(dataset: Any, frames: int) -> None:
    """The same of compressed pixels, by their table of frames, where they have one. Without it
    only the frames stated are decoded, and nothing else is written."""
    from pydicom.encaps import parse_basic_offsets

    table = dataset.get("ExtendedOffsetTable")
    held = len(table) // 8 if table else len(parse_basic_offsets(dataset.PixelData))
    if held and held != frames:
        raise CoverError("it holds another number of frames than its header states")


def _written(dataset: Any) -> bytes:
    out = io.BytesIO()
    dataset.save_as(out, enforce_file_format=True)
    return out.getvalue()


def _blacken_pixels(
    buffer: bytearray, at: int, dataset: Any, regions: Sequence[Region], frames: int, np: Any
) -> None:
    """Blacks out ``regions`` in the native, little-endian pixels at ``at`` of ``buffer``."""
    rows, columns = int(dataset.Rows), int(dataset.Columns)
    samples = int(dataset.get("SamplesPerPixel", 1))
    cell = np.dtype(f"<u{int(dataset.BitsAllocated) // 8}")
    count = frames * rows * columns * samples
    flat = np.frombuffer(buffer, cell, count, at)
    planar = samples > 1 and int(dataset.get("PlanarConfiguration", 0)) == 1
    pixels = (
        flat.reshape(frames, samples, rows, columns).transpose(0, 2, 3, 1)
        if planar
        else flat.reshape(frames, rows, columns, samples)
    )
    black = _dicom_black(dataset, pixels, samples, np)
    for region in regions:
        pixels[_clip(region.z, frames), _clip(region.y, rows), _clip(region.x, columns)] = black


def _dicom_black(dataset: Any, pixels: Any, samples: int, np: Any) -> Any:
    """The stored value(s) shown darkest, over the whole cell, so that bits above the stored ones
    (an old overlay) go too."""
    photometric = str(dataset.PhotometricInterpretation)
    allocated, stored = int(dataset.BitsAllocated), int(dataset.BitsStored)
    if samples == 3:
        if photometric not in _COLOUR:
            raise CoverError(f"colours stored as {photometric} cannot be written again here")
        scale = 1 << (stored - 8) if stored > 8 else 1
        return np.array([value * scale for value in _COLOUR[photometric]], pixels.dtype)
    if samples != 1:
        raise CoverError(f"pixels of {samples} values cannot be written again here")
    if photometric == "PALETTE COLOR":
        return _palette_black(dataset, np)
    if photometric not in ("MONOCHROME1", "MONOCHROME2"):
        raise CoverError(f"pixels stored as {photometric} cannot be written again here")
    try:
        falling = float(dataset.get("RescaleSlope") or 1) < 0
    except (TypeError, ValueError):
        falling = False
    bright = (photometric == "MONOCHROME1") != falling
    top = (1 << stored) - 1
    if int(dataset.get("PixelRepresentation", 0)) == 0:
        return pixels.dtype.type(top if bright else 0)
    # Two's complement in the stored bits: the extreme found, or 0.
    sign = 1 << (stored - 1)
    values = ((pixels & top).astype(np.int64) ^ sign) - sign
    extreme = max(0, int(values.max())) if bright else min(0, int(values.min()))
    return pixels.dtype.type(extreme & ((1 << allocated) - 1))


def _palette_black(dataset: Any, np: Any) -> Any:
    from pydicom.pixels.processing import apply_color_lut

    entries, first, _ = (int(v) for v in dataset.RedPaletteColorLookupTableDescriptor)
    entries = entries or 1 << 16
    index = np.arange(first, first + entries, dtype=np.int64)
    dtype = np.uint8 if int(dataset.BitsAllocated) == 8 else np.uint16
    index = index[(index >= 0) & (index <= np.iinfo(dtype).max)].astype(dtype)
    colours = apply_color_lut(index.reshape(1, -1), dataset).reshape(len(index), -1)
    sums = colours[:, :3].astype(np.int64).sum(axis=1)
    if not len(sums) or sums.min() != 0:
        raise CoverError("its palette has no black")
    return index[int(sums.argmin())]


def _remove_icons(dataset: Any) -> bool:
    """Deletes the icons of the instance and its references; any other picture inside it is one
    the boxes cannot reach."""
    found = False
    pending = [dataset]
    while pending:
        item = pending.pop()
        if "IconImageSequence" in item:
            del item.IconImageSequence
            found = True
        for element in item:
            if element.VR == "SQ":
                pending.extend(element.value)
        if item is not dataset and any(
            keyword in item for keyword in ("PixelData", "FloatPixelData", "DoubleFloatPixelData")
        ):
            raise CoverError("it holds a second picture, which the boxes do not reach")
    return found


def _clear_overlays(dataset: Any, regions: Sequence[Region], frames: int) -> bool:
    """Clears overlay planes (drawings and text over the picture, group 60xx) under the boxes, on
    every frame of the overlay."""
    import numpy as np

    found = False
    for group in range(0x6000, 0x6100, 2):
        if (group, 0x3000) not in dataset:
            continue
        rows, columns = int(dataset[group, 0x0010].value), int(dataset[group, 0x0011].value)
        origin = dataset[group, 0x0050].value if (group, 0x0050) in dataset else (1, 1)
        top, left = int(origin[0]) - 1, int(origin[1]) - 1
        value = bytearray(dataset[group, 0x3000].value)
        planes = int(dataset[group, 0x0015].value) if (group, 0x0015) in dataset else 1
        if len(value) * 8 < planes * rows * columns:
            raise CoverError("an overlay is truncated")
        bits = np.unpackbits(np.frombuffer(value, np.uint8), bitorder="little")
        shaped = bits[: planes * rows * columns].reshape(planes, rows, columns)
        for region in regions:
            y0, y1 = max(region.y[0] - top, 0), min(region.y[1] - top, rows - 1)
            x0, x1 = max(region.x[0] - left, 0), min(region.x[1] - left, columns - 1)
            if y0 <= y1 and x0 <= x1:
                shaped[:, y0 : y1 + 1, x0 : x1 + 1] = 0
        dataset[group, 0x3000].value = np.packbits(bits, bitorder="little").tobytes()
        found = True
    return found


# --- PNG and JPEG

_BLACK: dict[str, Any] = {
    "1": 0,
    "L": 0,
    "I;16": 0,
    "LA": (0, 255),
    "RGB": (0, 0, 0),
    "RGBA": (0, 0, 0, 255),
}
_COLOUR_CHUNKS = (b"cHRM", b"gAMA", b"sBIT", b"sRGB")
"""What says how a PNG's values look; every other extra chunk (text, previews) goes."""


@contextmanager
def _any_size() -> Iterator[None]:
    """Pillow refuses large pictures by itself; :func:`_fits` decides here."""
    from PIL import Image

    before = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = None
    try:
        yield
    finally:
        Image.MAX_IMAGE_PIXELS = before


def _picture(data: bytes, regions: Sequence[Region], limit: int) -> bytes:
    from PIL import Image
    from PIL.PngImagePlugin import PngInfo

    png = data[:8] == b"\x89PNG\r\n\x1a\n"
    if png and data[24] == 16 and data[25] != 0:
        raise CoverError("colour pictures of 16 bits per channel cannot be written again here")
    with _any_size(), Image.open(io.BytesIO(data), formats=("PNG", "JPEG", "MPO")) as image:
        if png and getattr(image, "n_frames", 1) != 1:
            raise CoverError("animated pictures cannot be written again here")
        _fits(image.width * image.height * (2 if image.mode == "I;16" else 4), limit)
        image.load()
        if image.mode == "P":
            image = _unindexed(image)
        kept = {k: image.info[k] for k in ("transparency", "dpi") if png and k in image.info}
        chunks = PngInfo()
        for name, chunk in _chunks(data) if png else ():
            if name in _COLOUR_CHUNKS:
                chunks.add(name, chunk)
        profile = image.info.get("icc_profile")
        return _written_png(image, regions, icc_profile=profile, pnginfo=chunks, **kept)


def _heic(data: bytes, regions: Sequence[Region], limit: int) -> bytes:
    """The main picture as viewers show it: cropped, turned and mirrored as the file says, which is
    the grid its size and its boxes are in. Its previews and depth maps go."""
    try:
        import pillow_heif
    except ImportError:
        raise CoverError("no decoder here reads HEIC photos: install pillow-heif") from None

    file = pillow_heif.open_heif(io.BytesIO(data), convert_hdr_to_8bit=False)
    picture = file[file.primary_index]
    if picture.info.get("bit_depth", 8) != 8:
        raise CoverError("HEIC photos of more than 8 bits per colour cannot be written again here")
    width, height = picture.size
    _fits(width * height * 4, limit)
    image = picture.to_pillow().convert("RGBA" if picture.has_alpha else "RGB")
    return _written_png(image, regions, icc_profile=picture.info.get("icc_profile"))


def _written_png(image: Any, regions: Sequence[Region], **kept: Any) -> bytes:
    """A picture in memory with ``regions`` black, as PNG with nothing else in it but ``kept``."""
    black = _BLACK.get(image.mode)
    if black is None:
        raise CoverError(f"{image.mode} pictures cannot be written again here")
    for region in regions:
        _clip(region.z, 1)
        x, y = _clip(region.x, image.width), _clip(region.y, image.height)
        image.paste(black, (x.start, y.start, x.stop, y.stop))
    out = io.BytesIO()
    image.info = {}
    image.save(out, "PNG", **kept)
    return out.getvalue()


def _unindexed(image: Any) -> Any:
    """An indexed picture in its own colours, which may have no black."""
    info = dict(image.info)
    plain = image.convert("RGBA" if "transparency" in info else "RGB")
    plain.info = {k: v for k, v in info.items() if k != "transparency"}
    return plain


def _chunks(data: bytes) -> Iterator[tuple[bytes, bytes]]:
    at = 8
    while at + 8 <= len(data):
        length = int.from_bytes(data[at : at + 4], "big")
        yield data[at + 4 : at + 8], data[at + 8 : at + 8 + length]
        at += 12 + length
