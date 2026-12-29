"""The export worker's loop (specs/export/api-v1.md, ``specs/export/native-v1.md``): claim an
export, verify and plan it, stream every granted object into numbered zip parts, complete it.

**Trust** is the processor runner's (:meth:`Runner.refresh`): the signed log is replayed against
the project's root, and the worker's own record must name entry ``export``, its keys, ``per-job``
and the SHA-256 of the descriptor it runs with. Every key is a grant bound to that root. Before it
opens any key of an export, the worker verifies the export's statement (YGG1 1.3 §6.3): an admin
of the replayed log signed this export ID, this worker, the lease's destination and days, and the
exact parameters, so a server can neither redirect an export nor make up its parameters (review
finding R1-H1).

**Planning** reads every input page by kind (patients, studies, series, annotations, assets),
opens every grant and every metadata or payload object, and assigns the objects to archive parts
in that order: a part ends before the object that would take it past the lease's
``partMaxBytes`` (asset ciphertext) or ``partMaxEntries`` (zip entries). The assignment is a pure
function of the ordered inputs and the limits, and is kept as one boundary per part, so a grant
that does not open fails the export before anything is uploaded, and memory does not grow with
the assets.

**Writing.** Part 1 holds the export manifest, which lists every file of every part with its
SHA-256, so it is written last: parts 2 to n in order, then part 1. Each asset's ciphertext is
read in Range windows of ``window_bytes``, decrypted chunk by chunk (:class:`AssetDecryptor`) into
a stored zip entry, and the zip stream goes to a sink: chunk uploads bound to their length and
SHA-256 for ``host`` (nothing on disk), a file under ``--output-dir`` for ``worker``. A part an
earlier lease stored (the lease lists it) is written again into a hash-only sink, which recovers
its files' digests for the manifest and checks that it comes out byte for byte the same.

**Heartbeats** go out every ``heartbeatSeconds`` with the progress. ``cancelled`` aborts the open
upload and stops; a lost lease drops the export without failing it (the server requeues it); any
other error fails it with details sealed to the epoch and signed by the worker.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import json
import logging
import math
import shutil
import socket
import time
import uuid
import zlib
from collections import Counter
from collections.abc import AsyncIterator, Iterable, Iterator
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx2
from opentelemetry import metrics, trace
from opentelemetry.trace import SpanKind, StatusCode

from ..client import ApiError, Backoff, Storage, retrying
from ..crypto import (
    AssetDecryptor,
    AssetHeader,
    BoundContext,
    Ygg1Error,
    open_bound_object,
    open_key,
    statement_hash,
    statement_parameters,
    uuid7,
    verify_export_statement,
)
from ..keys import ProcessorKeys
from ..labelmap import Geometry, LabelmapError
from ..payloads import PayloadError, annotation_log_schema, validate_annotation_log
from ..runner import Runner
from ..telemetry import error_type, span
from ..tracks import Keyframe, track_frames
from ..trust import (
    TrustError,
    check_derivation,
    check_manifest,
    check_member_signature,
    check_written_by,
)
from . import geojson, native, plugins, tables
from .api import ExportApi
from .covers import MAX_BYTES, Cover, CoverError, CoverPlan, blacken, covered_meta, covers_digest
from .labelmaps import frame_png, restrict
from .native import LABELMAPS, NATIVE, Names, Parameters, dumps
from .plugins import (
    AnnotationInfo,
    AssetInfo,
    EntityInfo,
    Exporter,
    ExporterError,
    ExportView,
    Output,
)
from .sinks import DirectorySink, HashSink, HostSink, Sink
from .tables import RECORDINGS_SEEN, Column, Spool, Table
from .zipstream import ZipStream

__all__ = ["DESCRIPTOR", "ExportFailure", "ExportWorker", "WorkerSettings"]


def _video_frames(meta: dict[str, Any] | None) -> int | None:
    """A video asset's frame count, from its metadata (`video.frames`); None for anything
    else."""
    video = meta.get("video") if meta else None
    frames = video.get("frames") if isinstance(video, dict) else None
    return frames if isinstance(frames, int) and frames > 0 else None


def _pixel_grid(meta: dict[str, Any]) -> Geometry | None:
    """The pixel grid an asset-level mask lies on (architecture §9): a video's frame size, a
    single-frame DICOM instance's Columns and Rows, a picture's stored size; None for anything
    else (a multi-frame instance, a slide, an asset without a size)."""
    try:
        video = meta.get("video")
        if isinstance(video, dict):
            return Geometry.pixel(int(video["width"]), int(video["height"]))
        dicom = meta.get("dicom")
        if isinstance(dicom, dict) and "rows" in dicom and "columns" in dicom:
            if int(dicom.get("frames", 1)) != 1:
                return None
            return Geometry.pixel(int(dicom["columns"]), int(dicom["rows"]))
        image = meta.get("image")
        if isinstance(image, dict) and "width" in image and "height" in image:
            return Geometry.pixel(int(image["width"]), int(image["height"]))
    except (KeyError, TypeError, ValueError):
        log.warning("an asset's size does not parse: its masks are exported unchecked")
    return None


log = logging.getLogger("yggdrasil_processor")
# Spans and metrics (..telemetry): the export's ID, destination and outcome, its parts'
# numbers and sizes, object and byte counts. Never a path, a name, a format's content or an
# error's message.
_TRACER = trace.get_tracer("yggdrasil_processor.export")
_METER = metrics.get_meter("yggdrasil_processor.export")
_EXPORT_DURATION = _METER.create_histogram(
    "ygg.exports.duration", unit="s", description="Duration of exports, by destination and outcome."
)
_EXPORT_INPUT_BYTES = _METER.create_counter(
    "ygg.exports.input_bytes", unit="By", description="Ciphertext bytes finished exports read."
)

DESCRIPTOR = Path(__file__).with_name("export-worker.json")
"""The descriptor this worker ships with; register it with its exact bytes."""

PHASES = ("patient", "study", "series", "annotation", "asset")
_MIB = 1 << 20
_MIN_CHUNK = 5 * _MIB
_MAX_CHUNK = 5 << 30
_MAX_PARTS = 9999
_MAX_CHUNKS = 9000
"""Chunks planned per part, below S3's 10,000 to leave room for what the estimate misses."""
_PAGE = 1000


class ExportFailure(Exception):
    """The export cannot be packaged: it fails, with this message in its sealed details."""


LEASE_LOST = "the lease was lost"


class StopExport(Exception):
    """The export must stop without failing: it was cancelled or its lease was lost."""


@dataclass(frozen=True)
class WorkerSettings:
    output_dir: Path | None = None
    """Where ``worker``-destination archives go; without it such exports fail."""
    chunk_bytes: int = 64 * _MIB
    """Multipart chunk size (at least 5 MiB); larger when a part needs it to stay under 10,000."""
    in_flight: int = 4
    """Chunks buffered at once, the one being filled included."""
    window_bytes: int = 8 * _MIB
    """Ciphertext read per Range request."""
    part_max_bytes: int = 50 << 30
    """Used when a lease names no limits (the reference server always does)."""
    part_max_entries: int = 100_000
    cover_max_bytes: int = MAX_BYTES
    """Decoded bytes of a picture with covered parts, which is held in memory (§14)."""
    purge_seconds: float = 300.0
    """How often the worker looks for archives of its own to delete (``worker`` destination)."""


@dataclass
class Boundary:
    phase: int
    after: str | None
    """The object before the part's first one in its phase (the inputs' ``after``)."""
    first: str


@dataclass(frozen=True)
class _LogBatch:
    """A batch of the process log, opened and checked (native-v1 §12)."""

    session: str
    seq: int
    reader: str
    discarded: bool
    level: str
    events: list[dict[str, Any]]


@dataclass
class PartPlan:
    number: int
    start: Boundary | None
    entries: int = 0
    bytes: int = 0


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _unb64(value: str) -> bytes:
    return base64.b64decode(value)


def _object_id(obj: dict[str, Any]) -> str:
    if obj["kind"] == "annotation":
        return str(obj["envelope"]["id"])
    return str(obj["id"])


def _canonical_uuid(value: Any) -> bool:
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except ValueError:
        return False


def _iso(when: datetime) -> str:
    return when.isoformat(timespec="milliseconds").replace("+00:00", "Z")


class _Records:
    """The export manifest's file list, kept deflated in memory as JSON lines."""

    def __init__(self) -> None:
        self._z = zlib.compressobj(6)
        self._blocks: list[bytes] = []
        self.count = 0

    def add(self, path: str, part: int, size: int, sha256: str, role: str) -> None:
        line = json.dumps(
            {"path": path, "part": part, "size": size, "sha256": sha256, "role": role},
            ensure_ascii=False,
            separators=(",", ":"),
        )
        self._blocks.append(self._z.compress(line.encode("utf-8") + b"\n"))
        self.count += 1

    def lines(self) -> Iterator[bytes]:
        self._blocks.append(self._z.flush())
        inflate = zlib.decompressobj()
        rest = b""
        for block in self._blocks:
            rest += inflate.decompress(block)
            *complete, rest = rest.split(b"\n")
            yield from complete
        rest += inflate.flush()
        if rest:
            yield rest


@dataclass
class _Plan:
    params: Parameters
    names: Names
    parts: list[PartPlan] = field(default_factory=list)
    counts: Counter[str] = field(default_factory=Counter)
    modalities: Counter[str] = field(default_factory=Counter)
    receipts: Counter[str] = field(default_factory=Counter)
    risk_flags: Counter[str] = field(default_factory=Counter)
    flagged_series: int = 0
    """Series whose receipts list risk flags."""
    pixel_checked: int = 0
    """Of those, series a person confirmed before upload (receipt 1.1's `pixelCheck`)."""
    derived: dict[str, str | None] = field(default_factory=dict)
    """Assets annotations reference, with the encoding their body names."""
    targeted_assets: set[str] = field(default_factory=set)
    asset_paths: dict[str, str] = field(default_factory=dict)
    """Archive paths of assets that annotations target or reference."""
    annotation_tasks: dict[str, str] = field(default_factory=dict)
    task_counts: Counter[str] = field(default_factory=Counter)
    task_versions: dict[str, set[int]] = field(default_factory=dict)
    statuses: Counter[str] = field(default_factory=Counter)
    manifests: dict[int, dict[str, Any]] = field(default_factory=dict)
    table_formats: list[str] = field(default_factory=list)
    """File extensions of the table formats asked for (§7)."""
    tables: dict[str, Spool] = field(default_factory=dict)
    """Per task, the annotations its table lists, as spooled records."""
    patients: Spool = field(default_factory=Spool)
    """The exported patients' clinical form answers, for the form's table."""
    seen_options: dict[str, set[str]] = field(default_factory=dict)
    """Options multiple-choice answers hold, per task (or ``form:<field>``)."""
    geometries: dict[str, Geometry] = field(default_factory=dict)
    """Series' canonical geometries, from their metadata."""
    sites: Counter[str] = field(default_factory=Counter)
    """Exported patients per site ID."""
    asset_series: dict[str, str] = field(default_factory=dict)
    """The series of each asset an annotation targets."""
    annotation_targets: dict[str, tuple[str, str]] = field(default_factory=dict)
    labelmaps: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    """Per mask asset, the labelmap annotations that reference it (task, target, segments; and
    for a mask of a video frame, its `frame` and `reader`)."""
    pixel_grids: dict[str, Geometry] = field(default_factory=dict)
    """The pixel grids of the videos annotations target (their frames' masks lie on them)."""
    video_frames: dict[str, int] = field(default_factory=dict)
    """Frame counts of the exported videos, by asset and by series (one video per series): how
    far tracked shapes are held after their last keyframe (``trackFrames``)."""
    slide_shapes: dict[tuple[str, str, str], Spool] = field(default_factory=dict)
    """Shapes on whole-slide images per task, target and reader, for their GeoJSON (§10)."""
    exporters: list[Exporter] = field(default_factory=list)
    """The exporter plugins of the formats asked for (§11)."""
    wanted: dict[str, tuple[dict[str, Any], str | None]] = field(default_factory=dict)
    """Assets exporters will read, with the input before each (to fetch it again)."""
    patient_ids: set[str] = field(default_factory=set)
    """The exported patients: the process log keeps only their items' events (§12)."""
    patient_folders: dict[str, str] = field(default_factory=dict)
    """The folder of each exported patient that is in one (§13)."""
    pseudonyms: dict[str, str] = field(default_factory=dict)
    """The exported patients' pseudonyms, only when there are covers: an error names whose file
    it is about."""
    covers: CoverPlan = field(default_factory=CoverPlan)
    """The boxes to black out, and the files they fall on (§14)."""
    logs: list[_LogBatch] = field(default_factory=list)
    """The process log's batches, by session and place (§12)."""
    spool_tables: bool = False
    """Whether annotations' rows are spooled: table formats, or an exporter that reads them."""


class _View(ExportView):
    """The exporter API's view of one export (plugins.ExportView)."""

    def __init__(self, run: _Export, plan: _Plan) -> None:
        self._run = run
        self._plan = plan
        self.export_id = run.export_id
        self.created = run.created
        self.project = run.project_info()
        self.params = plan.params
        self.names = plan.names
        self.generator = run.generator()

    def geometry(self, series_id: str) -> Geometry | None:
        return self._plan.geometries.get(series_id)

    def task(self, task_id: str) -> dict[str, Any]:
        return self._run.definition(self._plan, task_id)

    def terms(self, task_id: str, key: str = "labels") -> list[dict[str, Any]]:
        return self._run.terms(self._plan, self._run.definition(self._plan, task_id), key)

    def card(self) -> dict[str, Any]:
        return self._run.card(self._plan)

    def tables(self) -> list[Table]:
        return self._run.tables(self._plan)

    def _wanted(self, asset_id: str) -> tuple[dict[str, Any], str | None]:
        found = self._plan.wanted.get(asset_id)
        if found is None:
            raise ExporterError(f"asset {asset_id} was not asked for while planning")
        return found

    async def read(self, asset_id: str) -> bytes:
        obj, before = self._wanted(asset_id)
        key = self._run.open_grant(asset_id, obj["key"])
        if self._plan.covers.covered(asset_id):
            return await self._run.covered(self._plan, key, obj, before)
        return await self._run.decrypted(key, obj, before)

    async def head(self, asset_id: str, limit: int) -> bytes:
        obj, before = self._wanted(asset_id)
        key = self._run.open_grant(asset_id, obj["key"])
        if self._plan.covers.covered(asset_id):
            # The first bytes of a picture may hold pixels, or an icon of it.
            return (await self._run.covered(self._plan, key, obj, before))[:limit]
        return await self._run.decrypted(key, obj, before, limit=limit)

    def check(self) -> None:
        self._run.check()


class _Export:
    """One lease being worked on."""

    def __init__(self, worker: ExportWorker, lease: dict[str, Any]) -> None:
        self.worker = worker
        self.lease = lease
        self.stopped = asyncio.Event()
        self.reason = ""
        self.objects_done = 0
        self.bytes_done = 0
        self.open_sink: Sink | None = None
        self.statement: bytes | None = None
        """The hash of the export's statement once it verified: notes bind it (YGG1 1.3 §6.2)."""
        self.created = native.uuid7_time(self.export_id)
        limits = lease.get("limits") or {}
        settings = worker.settings
        self.part_max_bytes = int(limits.get("partMaxBytes", settings.part_max_bytes))
        self.part_max_entries = int(limits.get("partMaxEntries", settings.part_max_entries))

    @property
    def export_id(self) -> str:
        return str(self.lease["export"])

    @property
    def lease_id(self) -> str:
        return str(self.lease["lease"])

    @property
    def api(self) -> ExportApi:
        return self.worker.api

    @property
    def project(self) -> str:
        return self.worker.runner.project

    # --- Stopping -----------------------------------------------------------------------------

    def stop(self, reason: str) -> None:
        if not self.stopped.is_set():
            self.reason = reason
            self.stopped.set()
            log.warning("export %s stops: %s", self.export_id, reason)

    def check(self) -> None:
        if self.stopped.is_set():
            raise StopExport(self.reason)

    def guard(self, error: ApiError) -> None:
        if error.slug == "lease-lost":
            self.stop(LEASE_LOST)
            raise StopExport(self.reason) from error

    def progress(self) -> dict[str, int]:
        totals = self.lease["totals"]
        return {
            "objects": min(self.objects_done, int(totals["objects"])),
            "bytes": min(self.bytes_done, int(totals["bytes"])),
        }

    async def heartbeats(self) -> None:
        interval = max(1, int(self.lease["heartbeatSeconds"]))
        while not self.stopped.is_set():
            await asyncio.sleep(interval)
            try:
                beat = await self.api.beat(self.export_id, self.lease_id, progress=self.progress())
                if beat.get("status") == "cancelled":
                    self.stop("the export was cancelled")
                    return
            except ApiError as error:
                if error.slug == "lease-lost":
                    self.stop(LEASE_LOST)
                    return
                log.warning("export %s: heartbeat failed: %s", self.export_id, error)
            except httpx2.TransportError as error:
                log.warning("export %s: heartbeat failed: %s", self.export_id, error)

    async def report(self) -> None:
        """A heartbeat with the progress now (after each part), besides the periodic ones."""
        try:
            beat = await self.api.beat(self.export_id, self.lease_id, progress=self.progress())
        except ApiError as error:
            self.guard(error)
            raise
        if beat.get("status") == "cancelled":
            self.stop("the export was cancelled")
            raise StopExport(self.reason)

    async def start(self) -> None:
        try:
            beat = await self.api.beat(self.export_id, self.lease_id, status="running")
        except ApiError as error:
            self.guard(error)
            raise
        if beat.get("status") == "cancelled":
            self.stop("the export was cancelled")
            raise StopExport(self.reason)

    # --- Opening ------------------------------------------------------------------------------

    def open_grant(self, object_id: str, access: dict[str, Any]) -> bytes:
        """A key the admin's client granted for this export (YGG1 1.2 §6.1, `export-key-grant`):
        bound to the root of the log this worker replayed against its anchor and to the export
        of the lease, so a grant made for another export, or for a job (`bound-object-key-grant`),
        does not open (review finding G2-H2)."""
        if "grant" not in access:
            raise TrustError(f"{object_id} comes without a grant; exports are per-job")
        epoch = int(access["epoch"])
        try:
            return open_key(
                self.worker.keys.x25519_private,
                _unb64(access["grant"]),
                purpose="export-key-grant",
                subject_id=object_id,
                epoch=epoch,
                root=self.worker.runner.context.state.root,
                export_id=self.export_id,
            )
        except Ygg1Error as error:
            raise TrustError(
                f"the key granted for {object_id} does not open for export {self.export_id} "
                f"under this project's root ({error.code})"
            ) from None

    def check_statement(self) -> None:
        """The export statement (YGG1 1.3 §6.3; review finding R1-H1): signed by an admin of the
        log this worker replayed, for this export, this worker, the lease's destination and days,
        and the exact parameters the lease carries. Grants and bound parameters say which export
        a key belongs to, never who asked: without this check, a server could seal parameters of
        its own for the `host` destination and requeue an institution's `worker` export."""
        signed = self.lease.get("statement")
        if not isinstance(signed, dict):
            raise TrustError(
                f"export {self.export_id} carries no signed statement (created before YGG1 1.3, "
                "or not by an admin's client): create it again"
            )
        granted = self.lease["parameters"]
        data = _unb64(signed["statement"])
        try:
            verify_export_statement(
                self.worker.runner.context.state,
                data,
                _unb64(signed["signature"]),
                export_id=self.export_id,
                worker_id=self.worker.runner.processor_id,
                destination=str(self.lease["destination"]),
                days=int(self.lease["days"]),
                parameters=statement_parameters(
                    str(granted["id"]), int(granted["epoch"]), _unb64(granted["ciphertext"])
                ),
            )
        except Ygg1Error as error:
            raise TrustError(
                f"the statement of export {self.export_id} does not verify: no admin of the "
                f"signed log asked for it as the lease states it ({error.code}: {error})"
            ) from None
        self.statement = statement_hash(data)

    def parameters(self) -> Parameters:
        """The admin's choices (YGG1 1.2 §4.3): bound to the export ID and the destination of
        the lease, so parameters served for another export, or for this one with another
        destination, do not open (review finding G2-H2); nor does a 1.1 `export-parameters`
        object, bound to the project only."""
        granted = self.lease["parameters"]
        key = self.open_grant(granted["id"], {"epoch": granted["epoch"], "grant": granted["key"]})
        destination = str(self.lease["destination"])
        try:
            plaintext = open_bound_object(
                key,
                _unb64(granted["ciphertext"]),
                BoundContext.export_parameters(self.project, self.export_id, destination),
                object_id=granted["id"],
            )
        except Ygg1Error as error:
            raise TrustError(
                f"the export's parameters do not verify for export {self.export_id} to the "
                f"{destination} destination ({error.code})"
            ) from None
        try:
            params = Parameters.parse(json.loads(plaintext))
        except (ValueError, native.ParameterError) as error:
            raise ExportFailure(f"invalid export parameters: {error}") from None
        known = native.SUPPORTED_FORMATS | set(self.worker.exporters)
        offered = known & set(self.worker.runner.descriptor.get("formats") or ())
        unsupported = sorted(set(params.formats) - offered)
        if unsupported:
            raise ExportFailure(f"this worker does not write {', '.join(unsupported)}")
        for format_id in params.formats:
            exporter = self.worker.exporters.get(format_id)
            missing = exporter.missing() if exporter is not None else None
            if missing:
                raise ExportFailure(f"{format_id} needs {missing}")
        if NATIVE not in params.formats:
            raise ExportFailure(f"the formats must include {NATIVE}, which every export holds")
        if "tables-parquet" in params.formats and not tables.parquet_available():
            raise ExportFailure(
                "Parquet tables need pyarrow: install yggdrasil-processor[export,parquet]"
            )
        return params

    def meta(self, key: bytes, obj: dict[str, Any]) -> dict[str, Any] | None:
        if not obj.get("meta"):
            return None
        kind, object_id = obj["kind"], obj["id"]
        parent = obj.get("parent")
        # A derived series and its assets (YGG1 1.8, architecture §39): their processor's
        # signature over the metadata, under the key it sealed, before it is opened.
        found = obj.get("writtenBy")
        written: dict[str, Any] = found if isinstance(found, dict) else {}
        signed = (kind != "asset" and bool(written)) or "metaSignature" in written
        if signed:
            by = dict(written)
            if kind == "asset":
                by["signature"] = written["metaSignature"]
            check_written_by(
                self.worker.runner.context.state,
                {**obj, "writtenBy": by},
                "entity-meta",
                str(object_id),
                _unb64(obj["meta"]),
                int(obj.get("metaRevision", 0)),
            )
        try:
            plaintext = open_bound_object(
                key,
                _unb64(obj["meta"]),
                BoundContext.entity_meta(self.project, kind, parent),
                object_id=object_id,
                revision=int(obj.get("metaRevision", 0)),
            )
        except Ygg1Error as error:
            raise TrustError(
                f"the metadata of {kind} {object_id} could not be opened with the granted key "
                f"(wrong key, or not stored under parent {parent}: {error.code})"
            ) from None
        document = json.loads(plaintext)
        if not isinstance(document, dict) or document.get("kind") != kind:
            raise TrustError(f"the metadata of {kind} {object_id} is of another kind")
        check_derivation(obj, document, signed)
        return document

    def payload(self, obj: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        envelope = obj["envelope"]
        annotation_id = str(envelope["id"])
        key = self.open_grant(annotation_id, obj["key"])
        target = envelope["target"]
        try:
            plaintext = open_bound_object(
                key,
                _unb64(obj["payload"]),
                BoundContext.annotation_payload(
                    self.project, target["kind"], target["id"], envelope["task"]
                ),
                object_id=annotation_id,
                revision=int(envelope["revision"]),
            )
        except Ygg1Error as error:
            raise TrustError(
                f"the payload of annotation {annotation_id} does not verify for its target and "
                f"task ({error.code})"
            ) from None
        payload = json.loads(plaintext)
        if not isinstance(payload, dict) or not isinstance(payload.get("body"), dict):
            raise TrustError(f"the payload of annotation {annotation_id} has no body")
        if envelope["provenance"]["actor"]["kind"] == "user":
            self.check_author(obj, key_epoch=int(obj["key"]["epoch"]))
        else:
            check_written_by(
                self.worker.runner.context.state,
                obj,
                "annotation-payload",
                annotation_id,
                _unb64(obj["payload"]),
                int(envelope["revision"]),
            )
        return envelope, payload

    def check_author(self, obj: dict[str, Any], *, key_epoch: int) -> None:
        """A member's revision must carry the annotation signature (YGG1 1.7 §6.5) of who the
        envelope says wrote it, verified against the replayed log; the server cannot then pass
        one member's annotation off as another's (``trust.check_member_signature``)."""
        check_member_signature(
            self.worker.runner.context.state, self.project, obj, key_epoch=key_epoch
        )

    def check_header(self, obj: dict[str, Any], header: AssetHeader) -> None:
        """An asset's container header, before any chunk: sealed to its key's epoch and, for a
        processor's output (key mode ``sealed``, which every chunk's AAD binds), signed by a
        processor of the replayed log over the key it sealed (contracts 1.27.0)."""
        access = obj["key"]
        if header.epoch != int(access["epoch"]):
            raise TrustError(f"asset {obj['id']} is sealed to another epoch than its key")
        if header.key_mode == "sealed":
            check_written_by(
                self.worker.runner.context.state, obj, "asset", str(obj["id"]), header.raw, 0
            )

    # --- Inputs -------------------------------------------------------------------------------

    async def page(self, kind: str, after: str | None) -> dict[str, Any]:
        try:
            return await self.api.inputs(self.export_id, self.lease_id, kind, after, _PAGE)
        except ApiError as error:
            self.guard(error)
            raise

    async def objects(
        self, phase: int, after: str | None
    ) -> AsyncIterator[tuple[dict[str, Any], str | None]]:
        """The inputs of one kind after ``after``, each with the ID before it."""
        while True:
            self.check()
            page = await self.page(PHASES[phase], after)
            for obj in page["objects"]:
                if obj["kind"] != PHASES[phase]:
                    raise TrustError(f"an input page of {PHASES[phase]}s lists a {obj['kind']}")
                yield obj, after
                after = _object_id(obj)
            following = page.get("next")
            if following is None:
                return
            after = str(following)

    # --- Planning -----------------------------------------------------------------------------

    async def plan(self, params: Parameters) -> _Plan:
        plan = _Plan(params, Names(params.names))
        plan.table_formats = [
            extension
            for format_id, extension in tables.TABLE_FORMATS.items()
            if format_id in params.formats
        ]
        found = self.worker.exporters
        for cls in dict.fromkeys(found[f] for f in params.formats if f in found):
            plan.exporters.append(cls(frozenset(f for f in params.formats if found.get(f) is cls)))
        plan.spool_tables = bool(plan.table_formats) or any(e.tables for e in plan.exporters)
        self.view = _View(self, plan)
        await self.read_covers(plan)
        for phase, kind in enumerate(PHASES):
            async for obj, before in self.objects(phase, None):
                entries, size = await self.survey(plan, kind, obj, before)
                self.assign(plan, phase, before, _object_id(obj), entries, size)
            if kind == "series":
                plan.names.finish()
            if kind == "annotation":
                await self.load_manifests(plan)
        try:
            plan.covers.check()
        except CoverError as error:
            raise ExportFailure(f"A covered part cannot be blacked out. {error}") from None
        await self.read_logs(plan)
        if not plan.parts:
            plan.parts.append(PartPlan(1, None))
        if len(plan.parts) > _MAX_PARTS:
            raise ExportFailure(f"the export needs more than {_MAX_PARTS} archive parts")
        return plan

    def assign(
        self, plan: _Plan, phase: int, before: str | None, object_id: str, entries: int, size: int
    ) -> None:
        current = plan.parts[-1] if plan.parts else None
        if current is None or (
            current.entries > 0
            and (
                current.entries + entries > self.part_max_entries
                or current.bytes + size > self.part_max_bytes
            )
        ):
            current = PartPlan(len(plan.parts) + 1, Boundary(phase, before, object_id))
            plan.parts.append(current)
        current.entries += entries
        current.bytes += size

    async def survey(
        self, plan: _Plan, kind: str, obj: dict[str, Any], before: str | None
    ) -> tuple[int, int]:
        """Opens an input's key and metadata (or payload) and notes what the card and the paths
        need. Returns its zip entries and its asset bytes."""
        if kind == "annotation":
            envelope, payload = self.payload(obj)
            task_id, _, version = str(envelope["task"]).partition("@")
            plan.counts["annotations"] += 1
            plan.task_counts[task_id] += 1
            plan.task_versions.setdefault(task_id, set()).add(int(version))
            plan.statuses[str(envelope["status"])] += 1
            annotation_id = str(envelope["id"])
            plan.annotation_tasks[annotation_id] = task_id
            target = envelope["target"]
            plan.annotation_targets[annotation_id] = (str(target["kind"]), str(target["id"]))
            for asset, encoding in native.asset_references(payload["body"]).items():
                plan.derived.setdefault(asset, encoding)
            if target["kind"] == "asset":
                plan.targeted_assets.add(str(target["id"]))
            self.note_annotation(plan, envelope, payload)
            if plan.exporters:
                info = AnnotationInfo(
                    envelope,
                    self.selected_segments(plan, envelope, payload),
                    self.reader(envelope),
                )
                for exporter in plan.exporters:
                    exporter.annotation(self.view, info)
            return 1, 0
        key = self.open_grant(str(obj["id"]), obj["key"])
        meta = self.meta(key, obj)
        if kind == "asset":
            meta = self.place_covers(plan, obj, meta)
            asset_id = str(obj["id"])
            if asset_id in plan.derived:
                plan.counts["derivedAssets"] += 1
            else:
                plan.counts["assets"] += 1
            if asset_id in plan.derived or asset_id in plan.targeted_assets:
                plan.asset_paths[asset_id] = self.asset_path(plan, obj, meta)
            if asset_id in plan.targeted_assets:
                plan.asset_series[asset_id] = str(obj["parent"])
            frames = _video_frames(meta)
            if frames is not None:
                plan.video_frames[asset_id] = frames
                plan.video_frames.setdefault(str(obj["parent"]), frames)
            if asset_id in plan.targeted_assets and meta is not None:
                grid = _pixel_grid(meta)
                if grid is not None:
                    plan.pixel_grids[asset_id] = grid
            if plan.exporters:
                asset_info = AssetInfo(
                    asset_id,
                    str(obj["parent"]),
                    meta,
                    int(obj["size"]),
                    plan.asset_paths.get(asset_id) or self.asset_path(plan, obj, meta),
                    asset_id in plan.derived,
                )
                # Every exporter sees every asset (no short-circuit).
                answers = [exporter.asset(self.view, asset_info) for exporter in plan.exporters]
                if any(answers):
                    plan.wanted[asset_id] = (obj, before)
            entries = 1 + (1 if meta is not None else 0)
            if asset_id in plan.derived:
                uses = plan.labelmaps.get(asset_id, ())
                if LABELMAPS in plan.params.formats:
                    entries += 2 * len(uses)
                # Masks of video frames are also written as PNG (§9), in every export.
                entries += 2 * sum(1 for use in uses if "frame" in use)
            return entries, int(obj["size"])
        if meta is None:
            raise TrustError(f"{kind} {obj['id']} has no metadata")
        plan.names.add(kind, str(obj["id"]), obj.get("parent"), meta)
        plan.counts[{"patient": "patients", "study": "studies", "series": "series"}[kind]] += 1
        if plan.exporters:
            entity_info = EntityInfo(
                kind,
                str(obj["id"]),
                obj.get("parent"),
                meta,
                obj.get("modality"),
                obj.get("site"),
            )
            for exporter in plan.exporters:
                exporter.entity(self.view, entity_info)
        if kind == "patient":
            plan.patient_ids.add(str(obj["id"]))
            if plan.covers.covers:
                plan.pseudonyms[str(obj["id"])] = str(meta.get("pseudonym") or "")
            if obj.get("folder"):
                plan.patient_folders[str(obj["id"])] = str(obj["folder"])
            plan.sites[str(obj.get("site") or "")] += 1
            if plan.spool_tables:
                found = meta.get("form")
                form: dict[str, Any] = found if isinstance(found, dict) else {}
                for field_id, answer in form.items():
                    if isinstance(answer, dict) and isinstance(answer.get("choices"), list):
                        seen = plan.seen_options.setdefault(f"form:{field_id}", set())
                        seen.update(str(c) for c in answer["choices"])
                plan.patients.add(
                    {
                        "id": str(obj["id"]),
                        "pseudonym": meta.get("pseudonym"),
                        "site": obj.get("site"),
                        "form": form,
                    }
                )
        if kind == "series" and isinstance(meta.get("geometry"), dict):
            try:
                plan.geometries[str(obj["id"])] = Geometry.from_json(meta["geometry"])
            except (KeyError, TypeError, ValueError):
                log.warning("series %s: its geometry does not parse", obj["id"])
        if kind == "series":
            plan.modalities[str(obj.get("modality") or "unknown")] += 1
            if isinstance(meta.get("derivedFrom"), dict):
                plan.counts["derivedSeries"] += 1
            receipt = obj.get("deidReceipt")
            if isinstance(receipt, dict):
                profile = {
                    k: receipt[k]
                    for k in ("profile", "options", "tool", "standard")
                    if k in receipt
                }
                plan.receipts[json.dumps(profile, sort_keys=True)] += 1
                flags = receipt.get("riskFlags") or []
                for flag in flags:
                    plan.risk_flags[str(flag)] += 1
                # As the web app counts a confirmed series: any client's confirmation (web or
                # cli), and only beside risk flags (the receipt schema refuses it alone).
                if flags:
                    plan.flagged_series += 1
                    if isinstance(receipt.get("pixelCheck"), dict):
                        plan.pixel_checked += 1
        return 1, 0

    async def read_covers(self, plan: _Plan) -> None:
        """The boxes over parts of the pictures (native-v1 §14), before any file is surveyed:
        opened and checked as annotations are, and exactly those the admin's client granted."""
        found: list[tuple[str, int]] = []
        stated = plan.params.covers
        after: str | None = None
        while True:
            self.check()
            try:
                page = await self.page("cover", after)
            except ApiError as error:
                if stated is None and error.status == 422:
                    return  # A server from before covers (1.85.0) knows no such inputs.
                raise
            for obj in page["objects"]:
                if obj["kind"] != "cover":
                    raise TrustError(f"an input page of covers lists a {obj['kind']}")
                envelope, payload = self.payload(obj)
                if envelope["provenance"]["actor"]["kind"] != "user":
                    raise TrustError(f"cover {envelope['id']} is not a person's")
                try:
                    plan.covers.add(Cover.parse(envelope, payload))
                except CoverError as error:
                    raise ExportFailure(str(error)) from None
                found.append((str(envelope["id"]), int(envelope["revision"])))
            following = page.get("next")
            if following is None:
                break
            after = str(following)
        if stated is not None and stated["apply"]:
            if (len(found), covers_digest(found)) != (stated["count"], stated["sha256"]):
                raise TrustError(
                    "the boxes over parts of the pictures are not those the admin's client "
                    "listed: some are missing or changed; start a new export"
                )
        elif found:
            raise TrustError("the export lists covered parts that its parameters do not state")

    def place_covers(
        self, plan: _Plan, obj: dict[str, Any], meta: dict[str, Any] | None
    ) -> dict[str, Any] | None:
        """Works out which covers fall on an asset; the metadata of the file as it is exported."""
        asset_id, series_id = str(obj["id"]), str(obj["parent"])
        if plan.covers.covers and asset_id not in plan.derived:
            try:
                plan.covers.asset(
                    asset_id,
                    series_id,
                    self.file_name(plan, obj, meta),
                    meta,
                    plan.geometries.get(series_id),
                )
            except CoverError as error:
                raise self.not_covered(plan, obj, meta, error) from None
        return self.exported_meta(plan, asset_id, meta)

    @staticmethod
    def exported_meta(
        plan: _Plan, asset_id: str, meta: dict[str, Any] | None
    ) -> dict[str, Any] | None:
        if meta is None or not plan.covers.covered(asset_id):
            return meta
        return covered_meta(meta)

    def file_name(self, plan: _Plan, obj: dict[str, Any], meta: dict[str, Any] | None) -> str:
        """A file as an error names it: its patient's pseudonym and its path in the archive."""
        patient = self.ancestry(plan, "series", str(obj["parent"]))["patient"]
        path = self.asset_path(plan, obj, meta)
        pseudonym = plan.pseudonyms.get(str(patient))
        return f"{path} (patient {pseudonym})" if pseudonym else path

    def not_covered(
        self, plan: _Plan, obj: dict[str, Any], meta: dict[str, Any] | None, error: CoverError
    ) -> ExportFailure:
        return ExportFailure(
            f"A covered part of {self.file_name(plan, obj, meta)} cannot be blacked out: {error}. "
            "Leave the file out of the release, or remove its boxes."
        )

    async def covered(
        self, plan: _Plan, key: bytes, obj: dict[str, Any], before: str | None
    ) -> bytes:
        """A picture's plaintext with its covered parts black (§14), in memory. The only place
        a covered file is read for the archive: the native copy and every exporter come here."""
        meta = self.meta(key, obj) or {}
        limit = self.worker.settings.cover_max_bytes
        try:
            if int(obj["size"]) > limit:
                raise CoverError(f"the file is larger than {limit >> 20} MiB")
            plaintext = await self.decrypted(key, obj, before)
            regions = plan.covers.regions[str(obj["id"])]
            return await asyncio.to_thread(blacken, plaintext, meta, regions, limit)
        except CoverError as error:
            raise self.not_covered(plan, obj, meta, error) from None

    async def read_logs(self, plan: _Plan) -> None:
        """The process log's batches (native-v1 §12): each opened with its session and place
        and validated, or the export fails. Not part of any part's count: part 1 holds them."""
        after: str | None = None
        while True:
            self.check()
            page = await self.page("annotation-log", after)
            for obj in page["objects"]:
                if obj["kind"] != "annotation-log":
                    raise TrustError(f"an input page of log batches lists a {obj['kind']}")
                plan.logs.append(self.log_batch(obj))
            following = page.get("next")
            if following is None:
                break
            after = str(following)
        plan.logs.sort(key=lambda batch: (batch.session, batch.seq))

    def log_batch(self, obj: dict[str, Any]) -> _LogBatch:
        batch_id, session, seq = str(obj["id"]), str(obj["session"]), int(obj["seq"])
        key = self.open_grant(batch_id, obj["key"])
        try:
            plaintext = open_bound_object(
                key,
                _unb64(obj["payload"]),
                BoundContext.annotation_log(self.project, session, seq),
                object_id=batch_id,
            )
        except Ygg1Error as error:
            raise TrustError(
                f"log batch {batch_id} does not open for its session and place ({error.code})"
            ) from None
        try:
            document = json.loads(plaintext)
            validate_annotation_log(document, f"log batch {batch_id}")
        except (ValueError, PayloadError) as error:
            raise ExportFailure(str(error)) from None
        if (document["session"], document["seq"]) != (session, seq):
            raise TrustError(f"log batch {batch_id} names another session or place")
        return _LogBatch(
            session,
            seq,
            str(obj["reader"]),
            bool(obj["discarded"]),
            str(document["level"]),
            list(document["events"]),
        )

    @staticmethod
    def log_lines(plan: _Plan) -> Iterator[bytes]:
        """``annotation_log.jsonl``: the events of exported items, and those of none (§12)."""
        for batch in plan.logs:
            for event in batch.events:
                item = event.get("item")
                if isinstance(item, dict) and str(item.get("patient")) not in plan.patient_ids:
                    continue
                line = {
                    "session": batch.session,
                    "reader": batch.reader,
                    "seq": batch.seq,
                    "level": batch.level,
                    "discarded": batch.discarded,
                    "event": event,
                }
                yield (json.dumps(line, ensure_ascii=False, separators=(",", ":")) + "\n").encode()

    def note_annotation(
        self, plan: _Plan, envelope: dict[str, Any], payload: dict[str, Any]
    ) -> None:
        """What the tables and the labelmaps need of an annotation (§7, §8)."""
        type_ref = str(envelope["type"])
        family = type_ref.split("@")[0]
        task_id = str(envelope["task"]).partition("@")[0]
        body = payload["body"]
        if family == "ygg.segmentation.labelmap":
            mask = body.get("mask")
            if isinstance(mask, dict) and isinstance(mask.get("asset"), str):
                segments = [
                    {"value": int(s["value"]), "label": str(s["label"])}
                    for s in body.get("segments") or []
                    if isinstance(s, dict) and isinstance(s.get("value"), int) and "label" in s
                ]
                use: dict[str, Any] = {
                    "annotation": str(envelope["id"]),
                    "task": str(envelope["task"]),
                    "target": dict(envelope["target"]),
                    "segments": segments,
                }
                if envelope.get("reading") == 2:
                    use["reading"] = 2
                frame = self.video_frame(envelope, payload)
                if frame is not None:
                    use["frame"] = frame
                    use["reader"] = self.reader(envelope)
                plan.labelmaps.setdefault(mask["asset"], []).append(use)
            return
        actor = envelope["provenance"]["actor"]
        reader = (
            ["dataset", str(envelope["dataset"])]
            if envelope.get("dataset")
            else [str(actor.get("kind")), str(actor.get("id"))]
        )
        record = {
            "id": str(envelope["id"]),
            "task": str(envelope["task"]),
            "type": type_ref,
            "target": [str(envelope["target"]["kind"]), str(envelope["target"]["id"])],
            "actor": reader,
            "consensus": envelope.get("consensus"),
            "reading": 2 if envelope.get("reading") == 2 else 1,
            "derived_from": envelope["provenance"].get("derivedFrom"),
            "status": envelope["status"],
            "revision": envelope["revision"],
            "created": envelope.get("created"),
            "modified": envelope.get("modified"),
            "archived": (envelope.get("archived") or {}).get("manifestVersion"),
            "body": body,
            "selector": payload.get("selector"),
        }
        if envelope.get("dataset") and payload.get("origin") is not None:
            record["origin"] = payload["origin"]
        if payload.get("track") is not None:
            record["track"] = payload["track"]
        if payload.get("outside") is True:
            record["outside"] = True
        selector = payload.get("selector")
        slide = isinstance(selector, dict) and selector.get("space") == "slide"
        if family.startswith("ygg.geometry.") and slide:
            # Shapes on slides are also written as GeoJSON, in every export (§10).
            key = (task_id, str(envelope["target"]["id"]), self.reader(envelope))
            plan.slide_shapes.setdefault(key, Spool()).add(record)
        if not plan.spool_tables:
            return
        if family == "ygg.classification.multi" and isinstance(body.get("choices"), list):
            plan.seen_options.setdefault(task_id, set()).update(str(c) for c in body["choices"])
        if family == "ygg.value.text" and body.get("recordings"):
            # Dictation recordings get their column even after the task stopped keeping
            # voices: they were kept when it did.
            plan.seen_options.setdefault(task_id, set()).add(RECORDINGS_SEEN)
        plan.tables.setdefault(task_id, Spool()).add(record)

    async def load_manifests(self, plan: _Plan) -> None:
        """The current manifest and every version an exported annotation names, each checked
        against the signed log by the SHA-256 of its exact text (review finding G2-M6)."""
        context = self.worker.runner.context
        versions = {context.manifest_version}
        for found in plan.task_versions.values():
            versions |= found
        if max(versions) not in context.state.manifests:
            # A version published since the last sync: read the log again.
            context = await self.worker.runner.refresh()
        for version in sorted(versions):
            if version == context.manifest_version:
                plan.manifests[version] = context.manifest
                continue
            try:
                answer = await self.api.manifest_version(self.export_id, self.lease_id, version)
            except ApiError as error:
                self.guard(error)
                raise
            plan.manifests[version] = check_manifest(context.state, version, answer)

    def asset_path(self, plan: _Plan, obj: dict[str, Any], meta: dict[str, Any] | None) -> str:
        asset_id = str(obj["id"])
        if asset_id in plan.derived:
            return (
                f"annotations/assets/{asset_id}{native.asset_suffix(meta, plan.derived[asset_id])}"
            )
        folder = plan.names.folder(str(obj["parent"]))
        # A WFDB record's files keep the names its header gives them: `record.hea` and
        # `record.dat`, one record per series folder, so WFDB readers open `{folder}/record`.
        wfdb = native.wfdb_name(meta)
        if wfdb is not None:
            return f"{folder}/{wfdb}"
        return f"{folder}/{asset_id}{native.asset_suffix(meta)}"

    # --- Writing ------------------------------------------------------------------------------

    def chunk_size(self, plan: _Plan, part: PartPlan) -> int:
        estimate = part.bytes + part.entries * 4096
        if part.number == 1:
            estimate += sum(plan.counts.values()) * 1024 + 16 * _MIB
            # Exporters' files: about what they read, converted (DICOM to NIfTI, masks).
            estimate += 2 * sum(int(obj["size"]) for obj, _ in plan.wanted.values())
        wanted = max(self.worker.settings.chunk_bytes, math.ceil(estimate / _MAX_CHUNKS))
        wanted = math.ceil(wanted / _MIB) * _MIB
        return min(max(wanted, _MIN_CHUNK), _MAX_CHUNK)

    def sink(self, plan: _Plan, part: PartPlan, kept: dict[str, Any] | None) -> Sink:
        if kept is not None:
            return HashSink()
        destination = self.lease["destination"]
        if destination == "worker":
            output = self.worker.settings.output_dir
            if output is None:
                raise ExportFailure("this worker keeps no archives (start it with --output-dir)")
            return DirectorySink(output / self.export_id / f"part-{part.number:04d}.zip")
        return HostSink(
            self.api,
            self.worker.storage,
            export=self.export_id,
            lease=self.lease_id,
            part=part.number,
            chunk_size=self.chunk_size(plan, part),
            in_flight=self.worker.settings.in_flight,
        )

    async def units(
        self, start: Boundary | None, end: Boundary | None
    ) -> AsyncIterator[tuple[int, dict[str, Any], str | None]]:
        if start is None:
            return
        for phase in range(start.phase, len(PHASES)):
            if end is not None and phase > end.phase:
                return
            after = start.after if phase == start.phase else None
            async for obj, before in self.objects(phase, after):
                if end is not None and phase == end.phase and _object_id(obj) >= end.first:
                    return
                yield phase, obj, before

    async def write_part(
        self, plan: _Plan, part: PartPlan, records: _Records, kept: dict[str, Any] | None
    ) -> dict[str, Any]:
        parts = plan.parts
        end = parts[part.number].start if part.number < len(parts) else None
        sink = self.sink(plan, part, kept)
        self.open_sink = sink
        stream = ZipStream(sink.feed, when=self.created)
        try:
            async for phase, obj, before in self.units(part.start, end):
                await self.write_unit(
                    plan, part.number, stream, sink, records, PHASES[phase], obj, before
                )
                self.objects_done += 1
            if part.number == 1:
                await self.write_front(plan, stream, sink, records)
            stream.finish()
            await sink.pump()
            self.check()
            size, sha256 = await sink.close()
        except BaseException:
            if not isinstance(sink, HashSink):
                await sink.abort()
            raise
        finally:
            self.open_sink = None
        if kept is not None and (size, sha256) != (int(kept["size"]), str(kept["sha256"])):
            raise ExportFailure(
                f"part {part.number}, stored under an earlier lease, does not come out the same "
                "again (another worker version, or inputs deleted since); start a new export"
            )
        log.info("export %s: part %d done (%d bytes)", self.export_id, part.number, size)
        return {"number": part.number, "size": size, "sha256": sha256}

    async def write_unit(
        self,
        plan: _Plan,
        number: int,
        stream: ZipStream,
        sink: Sink,
        records: _Records,
        kind: str,
        obj: dict[str, Any],
        before: str | None,
    ) -> None:
        if kind == "annotation":
            envelope, payload = self.payload(obj)
            task_id = str(envelope["task"]).partition("@")[0]
            payload = self.selected_segments(plan, envelope, payload)
            path = f"annotations/{task_id}/{envelope['id']}.json"
            assets = {
                asset: plan.asset_paths[asset]
                for asset in native.asset_references(payload["body"])
                if asset in plan.asset_paths
            }
            annotation = native.annotation_document(
                envelope,
                payload,
                target_path=self.target_path(plan, envelope),
                assets=assets,
                signed_by=obj.get("signedBy"),
            )
            size, digest = stream.add(path, dumps(annotation))
            records.add(path, number, size, digest, "annotation")
            await sink.pump()
            return
        key = self.open_grant(str(obj["id"]), obj["key"])
        meta = self.exported_meta(plan, str(obj["id"]), self.meta(key, obj))
        if kind != "asset":
            folder = plan.names.folder(str(obj["id"]))
            path = f"{folder}/{kind}.json"
            document: dict[str, Any] = {"id": obj["id"], "kind": kind}
            if obj.get("parent"):
                document["parent"] = obj["parent"]
            if kind == "series":
                if obj.get("modality"):
                    document["modality"] = obj["modality"]
                if obj.get("deidReceipt"):
                    document["deidReceipt"] = obj["deidReceipt"]
                # A derived series' provenance, from its verified metadata (contracts 1.28.0).
                if meta is not None and isinstance(meta.get("derivedFrom"), dict):
                    document["derivedFrom"] = meta["derivedFrom"]
            document["meta"] = meta
            size, digest = stream.add(path, dumps(document))
            records.add(path, number, size, digest, "metadata")
            await sink.pump()
            return
        path = self.asset_path(plan, obj, meta)
        role = "derived" if str(obj["id"]) in plan.derived else "original"
        if self.labelmap_work(plan, str(obj["id"])):
            await self.write_labelmap_asset(
                plan, number, stream, sink, records, path, key, obj, before
            )
        elif plan.covers.covered(str(obj["id"])):
            data = await self.covered(plan, key, obj, before)
            size, digest = stream.add(path, data, compress=False)
            records.add(path, number, size, digest, role)
            await sink.pump()
        else:
            size, digest = await self.write_asset(stream, sink, path, key, obj, before)
            records.add(path, number, size, digest, role)
        if meta is not None:
            meta_path = path.rsplit("/", 1)[0] + f"/{obj['id']}.json"
            described = {"id": obj["id"], "kind": "asset", **self.filed(plan, obj), "meta": meta}
            if plan.covers.covered(str(obj["id"])):
                described["covered"] = True
            size, digest = stream.add(meta_path, dumps(described))
            records.add(meta_path, number, size, digest, "metadata")
            await sink.pump()

    def target_path(self, plan: _Plan, envelope: dict[str, Any]) -> str | None:
        target = envelope["target"]
        kind, target_id = target["kind"], str(target["id"])
        if kind in ("patient", "study", "series"):
            return plan.names.folder(target_id) if plan.names.kind(target_id) else None
        if kind == "asset":
            return plan.asset_paths.get(target_id)
        task = plan.annotation_tasks.get(target_id)
        return f"annotations/{task}/{target_id}.json" if task is not None else None

    # --- Labelmaps (§8) ------------------------------------------------------------------------

    @staticmethod
    def kept_values(plan: _Plan, use: dict[str, Any]) -> set[int]:
        """The voxel values of a labelmap annotation whose labels were selected."""
        selected = plan.params.labels_of(str(use["task"]).partition("@")[0])
        return {s["value"] for s in use["segments"] if selected is None or s["label"] in selected}

    def native_filter(self, plan: _Plan, asset_id: str) -> set[int] | None:
        """The values the native copy of a mask keeps, or None when it is copied as stored: a
        mask is filtered only when the selection leaves some of its labels out."""
        uses = plan.labelmaps.get(asset_id) or []
        every = {s["value"] for use in uses for s in use["segments"]}
        kept: set[int] = set()
        for use in uses:
            kept |= self.kept_values(plan, use)
        return kept if kept != every else None

    def labelmap_work(self, plan: _Plan, asset_id: str) -> bool:
        if asset_id not in plan.labelmaps:
            return False
        return (
            LABELMAPS in plan.params.formats
            or self.native_filter(plan, asset_id) is not None
            or any("frame" in use for use in plan.labelmaps[asset_id])
        )

    @staticmethod
    def video_frame(envelope: dict[str, Any], payload: dict[str, Any]) -> int | None:
        """The frame of a mask of one video frame (the envelope's `frame`, which its payload's
        `pixel` selector names too; §9), else None."""
        frame = envelope.get("frame")
        if not isinstance(frame, int) or isinstance(frame, bool) or frame < 0:
            return None
        selector = payload.get("selector")
        if not isinstance(selector, dict) or selector.get("space") != "pixel":
            raise TrustError(f"annotation {envelope['id']}: a frame's mask has no pixel selector")
        if selector.get("frame", 0) != frame:
            raise TrustError(f"annotation {envelope['id']}: its frame is not its selector's")
        return frame

    @staticmethod
    def reader(envelope: dict[str, Any]) -> str:
        """A folder name for whose masks a sequence holds (§9): a reader's second reading of a
        hidden repeat item is apart from their first (``user-<id>-reading-2``)."""
        if envelope.get("consensus"):
            return "consensus"
        if envelope.get("dataset"):
            return native.safe_segment(f"dataset-{envelope['dataset']}") or "dataset"
        actor = envelope["provenance"]["actor"]
        if actor.get("kind") == "processor":
            return native.safe_segment(f"processor-{actor['id']}") or "processor"
        if envelope.get("reading") == 2:
            return f"user-{actor['id']}-reading-2"
        return f"user-{actor['id']}"

    def selected_segments(
        self, plan: _Plan, envelope: dict[str, Any], payload: dict[str, Any]
    ) -> dict[str, Any]:
        """A labelmap payload whose segments are those of the selected labels (the native copy
        of its mask is filtered to match); other payloads as they are."""
        if not str(envelope["type"]).startswith("ygg.segmentation.labelmap@"):
            return payload
        selected = plan.params.labels_of(str(envelope["task"]).partition("@")[0])
        segments = payload["body"].get("segments")
        if selected is None or not isinstance(segments, list):
            return payload
        kept = [s for s in segments if isinstance(s, dict) and s.get("label") in selected]
        if len(kept) == len(segments):
            return payload
        return {**payload, "body": {**payload["body"], "segments": kept}}

    def labelmap_geometry(self, plan: _Plan, target: dict[str, Any]) -> Geometry | None:
        if target.get("kind") == "series":
            return plan.geometries.get(str(target.get("id")))
        if target.get("kind") == "asset":
            # A video's frames' masks, and a single-frame image's mask, lie on its pixel grid
            # (§9).
            return plan.pixel_grids.get(str(target.get("id")))
        return None

    def label_names(self, plan: _Plan, task_id: str) -> dict[str, str]:
        return {
            term["id"]: term["name"]
            for term in self.terms(plan, self.definition(plan, task_id), "labels")
        }

    async def decrypted(
        self, key: bytes, obj: dict[str, Any], before: str | None, *, limit: int | None = None
    ) -> bytes:
        """A (small) asset's whole plaintext: a mask, compressed; or, with ``limit``, its first
        bytes (each chunk is authenticated on its own, so a head needs no more of the
        ciphertext)."""

        def header_ok(header: AssetHeader) -> None:
            self.check_header(obj, header)

        decryptor = AssetDecryptor(
            key, str(obj["id"]), length=int(obj["size"]), on_header=header_ok
        )
        digest = hashlib.sha256()
        out = bytearray()

        def push(data: bytes) -> None:
            digest.update(data)
            for block in decryptor.update(data):
                out.extend(block)

        try:
            async for data in self.ciphertext(obj, before):
                await asyncio.to_thread(push, data)
                if limit is not None and len(out) >= limit:
                    return bytes(out[:limit])
            decryptor.finish()
        except Ygg1Error as error:
            raise ExportFailure(
                f"asset {obj['id']} does not decrypt ({error.code}): its ciphertext is damaged"
            ) from None
        if digest.hexdigest() != obj["sha256"]:
            raise ExportFailure(f"asset {obj['id']} does not have the SHA-256 the inputs state")
        return bytes(out)

    async def write_labelmap_asset(
        self,
        plan: _Plan,
        number: int,
        stream: ZipStream,
        sink: Sink,
        records: _Records,
        path: str,
        key: bytes,
        obj: dict[str, Any],
        before: str | None,
    ) -> None:
        """A mask: its native copy (filtered when the selection leaves labels out) and, for the
        ``nifti-labelmaps`` format, one NIfTI per annotation with its sidecar (§8). The mask's
        plaintext is held (it is compressed); the volume is mapped in windows."""
        asset_id = str(obj["id"])
        plaintext = await self.decrypted(key, obj, before)
        uses = sorted(plan.labelmaps[asset_id], key=lambda use: str(use["annotation"]))
        keep = self.native_filter(plan, asset_id)

        def restricted(values: set[int], geometry: Geometry | None) -> Any:
            try:
                return restrict(plaintext, values, geometry)
            except LabelmapError as error:
                raise ExportFailure(
                    f"the mask {asset_id} is not a valid labelmap: {error}"
                ) from None

        native_copy = plaintext
        if keep is not None:
            geometry = self.labelmap_geometry(plan, uses[0]["target"])
            native_copy = (await asyncio.to_thread(restricted, keep, geometry)).data
        size, digest = stream.add(path, native_copy, compress=False)
        records.add(path, number, size, digest, "derived")
        await sink.pump()
        if LABELMAPS in plan.params.formats:
            for use in uses:
                task_ref = str(use["task"])
                task_id = task_ref.partition("@")[0]
                geometry = self.labelmap_geometry(plan, use["target"])
                values = self.kept_values(plan, use)
                result = await asyncio.to_thread(restricted, values, geometry)
                base = f"labelmaps/{task_id}/{use['annotation']}"
                size, digest = stream.add(f"{base}.nii.gz", result.data, compress=False)
                records.add(f"{base}.nii.gz", number, size, digest, "labelmap")
                names = self.label_names(plan, task_id)
                target = use["target"]
                sidecar: dict[str, Any] = {
                    "annotation": use["annotation"],
                    "task": task_ref,
                    "target": {"kind": target["kind"], "id": target["id"]},
                    **({"reading": 2} if use.get("reading") == 2 else {}),
                }
                source = self.target_path(plan, {"target": target})
                if source is not None:
                    sidecar["target"]["source"] = source
                sidecar.update(
                    {
                        "mask": path,
                        "datatype": result.datatype,
                        "geometry": result.geometry.to_json(),
                        "labels": [
                            {
                                "value": s["value"],
                                "label": s["label"],
                                "name": names.get(s["label"], s["label"]),
                            }
                            for s in sorted(use["segments"], key=lambda s: int(s["value"]))
                            if s["value"] in values
                        ],
                    }
                )
                size, digest = stream.add(f"{base}.json", dumps(sidecar))
                records.add(f"{base}.json", number, size, digest, "labelmap")
                await sink.pump()
        for use in uses:
            if "frame" in use:
                await self.write_frame_png(
                    plan, number, stream, sink, records, path, plaintext, use
                )
        if obj.get("meta"):
            meta = self.meta(key, obj)
            meta_path = path.rsplit("/", 1)[0] + f"/{obj['id']}.json"
            described = {"id": obj["id"], "kind": "asset", **self.filed(plan, obj), "meta": meta}
            size, digest = stream.add(meta_path, dumps(described))
            records.add(meta_path, number, size, digest, "metadata")
            await sink.pump()

    async def write_frame_png(
        self,
        plan: _Plan,
        number: int,
        stream: ZipStream,
        sink: Sink,
        records: _Records,
        mask_path: str,
        plaintext: bytes,
        use: dict[str, Any],
    ) -> None:
        """A mask of one video frame as a PNG of an image sequence, with its sidecar (§9)."""
        task_ref = str(use["task"])
        task_id = task_ref.partition("@")[0]
        target = use["target"]
        geometry = self.labelmap_geometry(plan, target)
        values = self.kept_values(plan, use)
        try:
            result = await asyncio.to_thread(frame_png, plaintext, values, geometry)
        except LabelmapError as error:
            raise ExportFailure(
                f"the mask of annotation {use['annotation']} is not a video frame's: {error}"
            ) from None
        frame = int(use["frame"])
        base = f"frames/{task_id}/{target['id']}/{use['reader']}/{frame:06d}"
        size, digest = stream.add(f"{base}.png", result.data, compress=False)
        records.add(f"{base}.png", number, size, digest, "labelmap")
        names = self.label_names(plan, task_id)
        sidecar: dict[str, Any] = {
            "annotation": use["annotation"],
            "task": task_ref,
            "target": {"kind": target["kind"], "id": target["id"]},
            "frame": frame,
            **({"reading": 2} if use.get("reading") == 2 else {}),
        }
        source = self.target_path(plan, {"target": target})
        if source is not None:
            sidecar["target"]["source"] = source
        sidecar.update(
            {
                "mask": mask_path,
                "datatype": result.datatype,
                "width": result.width,
                "height": result.height,
                "labels": [
                    {
                        "value": s["value"],
                        "label": s["label"],
                        "name": names.get(s["label"], s["label"]),
                    }
                    for s in sorted(use["segments"], key=lambda s: int(s["value"]))
                    if s["value"] in values
                ],
            }
        )
        size, digest = stream.add(f"{base}.json", dumps(sidecar))
        records.add(f"{base}.json", number, size, digest, "labelmap")
        await sink.pump()

    def filed(self, plan: _Plan, obj: dict[str, Any]) -> dict[str, Any]:
        """Where an asset is filed: ``series``, or for an attachment of a study or a patient
        ``study`` or ``patient``, as far as the export holds that row."""
        parent = str(obj["parent"])
        kind = plan.names.kind(parent)
        return {kind if kind in ("study", "patient") else "series": parent}

    # --- Tables (§7) ----------------------------------------------------------------------------

    def ancestry(self, plan: _Plan, kind: str | None, object_id: str | None) -> dict[str, Any]:
        """The patient, study, series and asset a target lies in, as far as the export knows."""
        out: dict[str, Any] = {"patient": None, "study": None, "series": None, "asset": None}
        for _ in range(16):
            if kind is None or object_id is None:
                break
            if kind == "annotation":
                kind, object_id = plan.annotation_targets.get(object_id, (None, None))
                continue
            if kind == "asset":
                out["asset"] = object_id
                parent = plan.asset_series.get(object_id)
                kind, object_id = ("series", parent) if parent else (None, None)
                continue
            if kind not in out:
                break
            out[kind] = object_id
            object_id = plan.names.parent(object_id)
            kind = {"series": "study", "study": "patient"}.get(kind)
        return out

    def tables(self, plan: _Plan) -> list[Table]:
        if not plan.spool_tables:
            return []
        found = [self.task_table(plan, task_id) for task_id in sorted(plan.tables)]
        form = self.form_table(plan)
        if form is not None:
            found.append(form)
        if plan.patient_folders:
            found.append(self.folder_table(plan))
        return found

    def option_names(self, plan: _Plan, task_id: str, fields: str) -> dict[str, str]:
        """Names of a task's options, levels or labels across the exported manifest versions
        (later versions win)."""
        names: dict[str, str] = {}
        for version in sorted(plan.task_versions.get(task_id, ())):
            definition = self.task_in(plan.manifests.get(version, {}), task_id)
            if definition is not None:
                for term in self.terms(plan, definition, fields):
                    names[term["id"]] = term["name"]
        latest = self.definition(plan, task_id)
        for term in self.terms(plan, latest, fields):
            names.setdefault(term["id"], term["name"])
        return names

    def task_table(self, plan: _Plan, task_id: str) -> Table:
        definition = self.definition(plan, task_id)
        type_ref = str(definition.get("type") or "")
        config = definition.get("config") or {}
        spool = plan.tables[task_id]
        common = [
            Column("annotation", "string"),
            Column("task", "string"),
            Column("manifest_version", "integer"),
            Column("type", "string"),
            Column("target_kind", "string"),
            Column("target", "string"),
            Column("patient", "string"),
            Column("study", "string"),
            Column("series", "string"),
            Column("asset", "string"),
            Column("reader_kind", "string"),
            Column("reader", "string"),
            Column("consensus", "string"),
            Column("reading", "integer"),
            Column("derived_from", "json"),
            Column("status", "string"),
            Column("revision", "integer"),
            Column("created", "string"),
            Column("modified", "string"),
            Column("archived", "integer"),
            Column("origin", "json"),
        ]
        first = next(iter(spool), None)
        type_ref = type_ref or (str(first["type"]) if first else "")
        geometry = type_ref.startswith("ygg.geometry.")
        if geometry:
            answers = list(tables.GEOMETRY_COLUMNS) + tables.measurement_columns(type_ref)
            names = self.option_names(plan, task_id, "labels")
        else:
            answers = tables.answer_columns(
                None, type_ref, config, plan.seen_options.get(task_id, ())
            )
            fields = (
                "scale"
                if type_ref.startswith("ygg.classification.ordinal")
                else "terms"
                if type_ref.startswith("ygg.ontology.")
                else "labels"
                if type_ref.startswith(("ygg.temporal.", "ygg.signal."))
                else "options"
            )
            names = self.option_names(plan, task_id, fields)
        columns = common + answers

        def row_of(record: dict[str, Any], interpolated: bool = False) -> dict[str, Any]:
            target_kind, target_id = record["target"]
            row: dict[str, Any] = {
                "annotation": record["id"],
                "task": task_id,
                "manifest_version": int(str(record["task"]).partition("@")[2] or 0),
                "type": record["type"],
                "target_kind": target_kind,
                "target": target_id,
                **self.ancestry(plan, target_kind, target_id),
                "reader_kind": record["actor"][0],
                "reader": record["actor"][1],
                "consensus": record.get("consensus"),
                "reading": record.get("reading", 1),
                "derived_from": record.get("derived_from"),
                "status": record["status"],
                "revision": record["revision"],
                "created": record["created"],
                "modified": record["modified"],
                "archived": record.get("archived"),
                "origin": record.get("origin"),
            }
            if geometry:
                series = row["series"] if target_kind == "series" else None
                values = {
                    **tables.geometry_values(
                        record["body"],
                        record["selector"],
                        plan.geometries.get(series) if series else None,
                        names,
                        track=record.get("track") or record["id"],
                        outside=record.get("outside") is True,
                        interpolated=interpolated,
                    ),
                    **tables.measurement_values(record["body"], type_ref),
                }
            else:
                values = tables.answer_values(
                    None, type_ref, config, record["body"], names, plan.asset_paths
                )
            return {**row, **tables.finish_values(values, answers)}

        def rows() -> Iterator[dict[str, Any]]:
            for record in spool:
                yield row_of(record)
            if geometry and plan.params.track_frames:
                yield from interpolated()

        def interpolated() -> Iterator[dict[str, Any]]:
            # Tracked shapes on the frames between and after their keyframes (§7, volume-v1
            # §8), track by track, each row the keyframe before it with that frame's shape.
            groups: dict[tuple[Any, ...], list[Keyframe[dict[str, Any]]]] = {}
            for record in spool:
                selector = record.get("selector")
                if not isinstance(selector, dict) or selector.get("space") != "pixel":
                    continue
                frame, shape = selector.get("frame"), selector.get("geometry")
                if not isinstance(frame, int) or not isinstance(shape, dict):
                    continue
                author = (
                    tuple(record["target"]),
                    tuple(record["actor"]),
                    record.get("consensus") is not None,
                    record.get("reading", 1),
                )
                groups.setdefault(author, []).append(
                    Keyframe(
                        str(record.get("track") or record["id"]),
                        frame,
                        shape,
                        record,
                        record.get("outside") is True,
                    )
                )
            for (target, *_), keyframes in groups.items():
                count = plan.video_frames.get(str(target[1]))
                for shown in track_frames(keyframes, count - 1 if count else None):
                    record = shown.origin
                    body = {k: v for k, v in record["body"].items() if k != "measurements"}
                    moved = {
                        **record,
                        "body": body,
                        "selector": {
                            **record["selector"],
                            "frame": shown.frame,
                            "geometry": shown.geometry,
                        },
                    }
                    yield row_of(moved, interpolated=True)

        return Table(f"tables/tasks/{task_id}", columns, rows)

    def form_table(self, plan: _Plan) -> Table | None:
        if plan.patients.count == 0:
            return None
        latest = plan.manifests.get(max(plan.manifests)) if plan.manifests else None
        fields = [
            f
            for f in ((latest or {}).get("structure") or {}).get("clinicalForm") or []
            if isinstance(f, dict) and "id" in f and "type" in f
        ]
        if not fields:
            return None
        site_names = self.site_names()
        columns = [
            Column("patient", "string"),
            Column("pseudonym", "string"),
            Column("site", "string"),
        ]
        parts = []
        for field_def in fields:
            field_id = str(field_def["id"])
            type_ref = str(field_def["type"])
            config = field_def.get("config") or {}
            answer = tables.answer_columns(
                field_id, type_ref, config, plan.seen_options.get(f"form:{field_id}", ())
            )
            key = "scale" if type_ref.startswith("ygg.classification.ordinal") else "options"
            names = {term["id"]: term["name"] for term in self.terms(plan, field_def, key)}
            parts.append((field_id, type_ref, config, answer, names))
            columns += answer

        def rows() -> Iterator[dict[str, Any]]:
            for record in plan.patients:
                row: dict[str, Any] = {
                    "patient": record["id"],
                    "pseudonym": record["pseudonym"],
                    "site": site_names.get(str(record["site"] or "")),
                }
                form = record["form"] or {}
                for field_id, type_ref, config, answer, names in parts:
                    body = form.get(field_id)
                    values = tables.answer_values(
                        field_id, type_ref, config, body if isinstance(body, dict) else None, names
                    )
                    row.update(tables.finish_values(values, answer))
                yield row

        return Table("tables/clinical-form", columns, rows)

    def folders(self, plan: _Plan) -> list[dict[str, Any]]:
        """The folders that hold exported patients (§13), in the project's order: the readers as
        the lease names them, the name as the admin's client opened it (None otherwise)."""
        used = set(plan.patient_folders.values())
        given = (self.lease.get("project") or {}).get("folders") or []
        return [
            {
                "id": str(folder["id"]),
                "name": plan.params.texts.get(str(folder["id"])),
                "readers": [str(user) for user in folder.get("readers") or []],
            }
            for folder in given
            if isinstance(folder, dict) and str(folder.get("id")) in used
        ]

    def folder_table(self, plan: _Plan) -> Table:
        folders = {folder["id"]: folder for folder in self.folders(plan)}
        columns = [
            Column("patient", "string"),
            Column("pseudonym", "string"),
            Column("folder", "string"),
            Column("folder.name", "string"),
            Column("folder.readers", "json"),
        ]

        def rows() -> Iterator[dict[str, Any]]:
            for record in plan.patients:
                folder_id = plan.patient_folders.get(record["id"])
                folder = folders.get(folder_id or "")
                yield {
                    "patient": record["id"],
                    "pseudonym": record["pseudonym"],
                    "folder": folder_id,
                    "folder.name": folder["name"] if folder else None,
                    "folder.readers": folder["readers"] if folder else None,
                }

        return Table("tables/patient-folders", columns, rows)

    def site_names(self) -> dict[str, str]:
        given = (self.lease.get("project") or {}).get("sites") or []
        return {str(site["id"]): str(site["name"]) for site in given if isinstance(site, dict)}

    # --- Manifest definitions -------------------------------------------------------------------

    @staticmethod
    def task_in(manifest: dict[str, Any], task_id: str) -> dict[str, Any] | None:
        return next(
            (
                t
                for t in manifest.get("tasks", [])
                if isinstance(t, dict) and t.get("id") == task_id
            ),
            None,
        )

    def definition(self, plan: _Plan, task_id: str) -> dict[str, Any]:
        """A task's definition in the latest manifest version its exported annotations name
        (else in the latest manifest), or an empty one."""
        for version in sorted(plan.task_versions.get(task_id, ()), reverse=True):
            found = self.task_in(plan.manifests.get(version, {}), task_id)
            if found is not None:
                return found
        for version in sorted(plan.manifests, reverse=True):
            found = self.task_in(plan.manifests[version], task_id)
            if found is not None:
                return found
        return {}

    def terms(self, plan: _Plan, definition: dict[str, Any], key: str) -> list[dict[str, Any]]:
        """A definition's labels, options or levels for the card: names opened from the texts
        the client gave (else the ID), guidelines when opened, codes."""
        out = []
        for item in (definition.get("config") or {}).get(key) or []:
            if not isinstance(item, dict) or "id" not in item:
                continue
            term: dict[str, Any] = {
                "id": item["id"],
                "name": plan.params.text(item.get("name")) or str(item["id"]),
            }
            guideline = plan.params.text(item.get("guideline"))
            if guideline:
                term["guideline"] = guideline
            if isinstance(item.get("code"), dict):
                term["code"] = item["code"]
            out.append(term)
        return out

    async def fresh(self, obj: dict[str, Any], before: str | None) -> dict[str, Any]:
        """The asset's input again, for a presigned GET that does not expire in the next
        minutes: a page lists a thousand assets, which can take longer than a URL lives."""
        expires = datetime.fromisoformat(str(obj["urlExpires"]).replace("Z", "+00:00"))
        if expires - datetime.now(timezone.utc) > timedelta(minutes=5):
            return obj
        page = await self.api.inputs(self.export_id, self.lease_id, "asset", before, 1)
        found = page["objects"][0] if page["objects"] else None
        if found is None or found.get("id") != obj["id"] or found.get("sha256") != obj["sha256"]:
            raise ExportFailure(f"asset {obj['id']} is no longer among the inputs")
        return dict(found)

    async def ciphertext(self, obj: dict[str, Any], before: str | None) -> AsyncIterator[bytes]:
        """The asset's ciphertext in Range windows, each retried on its own."""
        total = int(obj["size"])
        window = self.worker.settings.window_bytes
        http = self.worker.storage.http
        offset = 0
        asset_id = obj["id"]
        while offset < total:
            self.check()
            last = min(total, offset + window) - 1
            obj = await self.fresh(obj, before)

            async def once(first: int = offset, end: int = last, url: str = obj["url"]) -> bytes:
                response = await http.get(url, headers={"Range": f"bytes={first}-{end}"})
                if response.status_code == 200 and first == 0 and end == total - 1:
                    return response.content
                if response.status_code != 206:
                    raise ApiError(response.status_code, None, f"reading asset {asset_id}")
                return response.content

            data = await retrying(once, f"reading asset {obj['id']}")
            if len(data) != last - offset + 1:
                raise ExportFailure(f"asset {obj['id']}: storage returned another byte range")
            offset += len(data)
            self.bytes_done += len(data)
            yield data

    async def write_asset(
        self,
        stream: ZipStream,
        sink: Sink,
        path: str,
        key: bytes,
        obj: dict[str, Any],
        before: str | None,
    ) -> tuple[int, str]:

        def header_ok(header: AssetHeader) -> None:
            self.check_header(obj, header)

        decryptor = AssetDecryptor(
            key, str(obj["id"]), length=int(obj["size"]), on_header=header_ok
        )
        digest = hashlib.sha256()
        entry = stream.open(path, compress=False)

        def push(data: bytes) -> None:
            digest.update(data)
            for block in decryptor.update(data):
                entry.write(block)

        try:
            async for data in self.ciphertext(obj, before):
                await asyncio.to_thread(push, data)
                await sink.pump()
            decryptor.finish()
        except Ygg1Error as error:
            raise ExportFailure(
                f"asset {obj['id']} does not decrypt ({error.code}): its ciphertext is damaged"
            ) from None
        if digest.hexdigest() != obj["sha256"]:
            raise ExportFailure(f"asset {obj['id']} does not have the SHA-256 the inputs state")
        size, sha256 = entry.close()
        await sink.pump()
        return size, sha256

    async def write_front(
        self, plan: _Plan, stream: ZipStream, sink: Sink, records: _Records
    ) -> None:
        """Part 1's own files: the project manifests, the dataset card and the export manifest."""
        for version in sorted(plan.manifests):
            path = f"project/manifest-v{version}.json"
            size, digest = stream.add(path, dumps(plan.manifests[version]))
            records.add(path, 1, size, digest, "project-manifest")
        if plan.patient_folders:
            held: dict[str, list[str]] = {}
            for patient in sorted(plan.patient_folders):
                held.setdefault(plan.patient_folders[patient], []).append(patient)
            document = {
                "folders": [
                    {
                        "id": folder["id"],
                        "name": folder["name"],
                        "readers": [
                            {"id": f"urn:uuid:{user}", "type": "Person"}
                            for user in folder["readers"]
                        ],
                        "patients": held[folder["id"]],
                    }
                    for folder in self.folders(plan)
                ]
            }
            size, digest = stream.add("project/folders.json", dumps(document))
            records.add("project/folders.json", 1, size, digest, "metadata")
        await sink.pump()
        for table in self.tables(plan):
            for extension in plan.table_formats:
                path = f"{table.path}.{extension}"
                entry = stream.open(path, compress=extension != "parquet")
                for _ in tables.write_table(entry, table, extension):
                    await sink.pump()
                    self.check()
                size, digest = entry.close()
                records.add(path, 1, size, digest, "table")
                await sink.pump()
        for (task_id, target_id, reader), spool in sorted(plan.slide_shapes.items()):
            names = self.option_names(plan, task_id, "labels")
            features = [found for record in spool if (found := geojson.feature(record, names))]
            path = f"geojson/{task_id}/{target_id}/{reader}.geojson"
            size, digest = stream.add(path, dumps(geojson.collection(features)))
            records.add(path, 1, size, digest, "geojson")
            await sink.pump()
        if plan.logs:
            entry = stream.open("annotation_log.jsonl", compress=True)
            for line in self.log_lines(plan):
                entry.write(line)
                await sink.pump()
            size, digest = entry.close()
            records.add("annotation_log.jsonl", 1, size, digest, "process-log")
            size, digest = stream.add("annotation_log.schema.json", annotation_log_schema())
            records.add("annotation_log.schema.json", 1, size, digest, "process-log")
            self.objects_done += len(plan.logs)
            await sink.pump()
        self.objects_done += len(plan.covers.covers)
        await self.write_exporters(plan, stream, sink, records)
        card = self.card(plan)
        for path, data in (
            ("dataset-card.md", native.card_markdown(card)),
            ("dataset-card.json", dumps(card)),
        ):
            size, digest = stream.add(path, data)
            records.add(path, 1, size, digest, "dataset-card")
        await sink.pump()
        await self.write_manifest(plan, stream, sink, records)

    async def write_exporters(
        self, plan: _Plan, stream: ZipStream, sink: Sink, records: _Records
    ) -> None:
        """The exporter plugins' files (§11), in part 1 under their formats' folders."""

        async def add(path: str, data: bytes, compress: bool) -> None:
            size, digest = stream.add(path, data, compress=compress)
            records.add(path, 1, size, digest, "exporter")
            await sink.pump()
            self.check()

        async def streamed(path: str, chunks: Iterable[bytes], compress: bool) -> None:
            entry = stream.open(path, compress=compress)
            pending = 0
            for chunk in chunks:
                entry.write(chunk)
                pending += len(chunk)
                if pending >= _MIB:
                    pending = 0
                    await sink.pump()
                    self.check()
            size, digest = entry.close()
            records.add(path, 1, size, digest, "exporter")
            await sink.pump()
            self.check()

        for exporter in plan.exporters:
            try:
                await exporter.write(self.view, Output(exporter.selected, add, streamed))
            except ExporterError as error:
                raise ExportFailure(str(error)) from None
            self.check()

    def counts(self, plan: _Plan) -> dict[str, int]:
        keys = ("patients", "studies", "series", "assets", "annotations", "derivedAssets")
        counts = {key: plan.counts[key] for key in keys}
        if plan.counts["derivedSeries"]:
            counts["derivedSeries"] = plan.counts["derivedSeries"]
        return counts

    def project_info(self) -> dict[str, str]:
        given = self.lease.get("project") or {}
        return {
            "id": self.project,
            "slug": str(given.get("slug") or self.project),
            "title": str(given.get("title") or self.project),
        }

    def card(self, plan: _Plan) -> dict[str, Any]:
        params = plan.params
        project = self.project_info()
        tasks = []
        for task_id in sorted(plan.task_counts):
            versions = sorted(plan.task_versions[task_id])
            definition = self.definition(plan, task_id)
            type_ref = str(definition.get("type", ""))
            labels = self.terms(plan, definition, "labels")
            selected = params.labels_of(task_id)
            if selected is not None:
                labels = [label for label in labels if label["id"] in selected]
            entry: dict[str, Any] = {
                "task": task_id,
                "name": params.text(definition.get("name")) or task_id,
                "type": type_ref,
            }
            if definition.get("level") in ("patient", "study", "series", "asset", "region"):
                entry["level"] = definition["level"]
            entry["readers"] = int(definition.get("readers", 1))
            if definition.get("correction") is True:
                entry["correction"] = True
            config = definition.get("config") or {}
            if isinstance(config.get("unit"), str):
                entry["unit"] = config["unit"]
            key = "scale" if type_ref.startswith("ygg.classification.ordinal") else "options"
            options = self.terms(plan, definition, key)
            if options:
                entry["options"] = options
            entry.update(
                {
                    "manifestVersions": versions,
                    "labels": labels,
                    "annotations": plan.task_counts[task_id],
                }
            )
            tasks.append(entry)
        protocol: dict[str, Any] = {
            "tasks": tasks,
            "statuses": params.statuses or sorted(plan.statuses),
        }
        if "protocol" in params.card:
            protocol["text"] = params.card["protocol"]
        site_names = self.site_names()
        sites = Counter[str]()
        for site_id, patients in plan.sites.items():
            sites[site_names.get(site_id, "unknown")] += patients
        card: dict[str, Any] = {
            "title": params.card.get("title", project["title"]),
        }
        if "summary" in params.card:
            card["summary"] = params.card["summary"]
        card.update(
            {
                "export": self.export_id,
                "created": _iso(self.created),
                "project": {"slug": project["slug"], "title": project["title"]},
                "formats": list(params.formats),
                "names": params.names,
                **({"snapshot": params.snapshot} if params.snapshot else {}),
                "counts": self.counts(plan),
                "sites": [{"name": name, "patients": sites[name]} for name in sorted(sites)],
                "modalities": native.modalities(plan.modalities),
                "deidentification": native.deid_profiles(plan.receipts.items()),
                "riskFlags": dict(sorted(plan.risk_flags.items())),
                **(
                    {"pixelCheck": {"flagged": plan.flagged_series, "checked": plan.pixel_checked}}
                    if plan.flagged_series
                    else {}
                ),
                "annotationProtocol": protocol,
                "licence": params.licence,
            }
        )
        if "notes" in params.card:
            card["notes"] = params.card["notes"]
        card["excluded"] = self.excluded(plan)
        card["citation"] = native.citation(card)
        card["attribution"] = native.ATTRIBUTION
        card["generator"] = self.generator()
        return card

    def excluded(self, plan: _Plan) -> dict[str, Any]:
        """What the selection left out: tasks, labels of exported tasks, statuses."""
        params = plan.params
        latest = plan.manifests.get(max(plan.manifests)) if plan.manifests else {}
        defined = [
            str(t["id"])
            for t in (latest or {}).get("tasks", [])
            if isinstance(t, dict) and "id" in t
        ]
        labels = []
        for task_id in sorted(plan.task_counts):
            selected = params.labels_of(task_id)
            if selected is None:
                continue
            every = [t["id"] for t in self.terms(plan, self.definition(plan, task_id), "labels")]
            left = [label for label in every if label not in selected]
            if left:
                labels.append({"task": task_id, "labels": left})
        statuses = (
            [s for s in native.STATUSES if s not in params.statuses] if params.statuses else []
        )
        return {
            "tasks": sorted(t for t in defined if t not in plan.task_counts),
            "labels": labels,
            "statuses": statuses,
        }

    def generator(self) -> dict[str, str]:
        descriptor = self.worker.runner.descriptor
        return {
            "id": str(descriptor.get("id")),
            "version": str(descriptor.get("version")),
            "worker": self.worker.runner.processor_id,
        }

    @staticmethod
    def stated_covers(plan: _Plan) -> dict[str, Any]:
        """What the manifest says of the covered parts (§14); nothing without any."""
        if plan.params.covers is None:
            return {}
        if not plan.params.covers["apply"]:
            return {"covers": {"applied": False}}
        if not plan.covers.regions:
            return {}  # Every covered file was deleted since the export started.
        return {
            "covers": {
                "applied": True,
                "boxes": len(plan.covers.placed),
                "files": len(plan.covers.regions),
            }
        }

    async def write_manifest(
        self, plan: _Plan, stream: ZipStream, sink: Sink, records: _Records
    ) -> None:
        params = plan.params
        head = {
            "format": native.FORMAT,
            "formatVersion": native.FORMAT_VERSION,
            "export": self.export_id,
            "created": _iso(self.created),
            "generator": self.generator(),
            "project": self.project_info(),
            **({"internal": native.INTERNAL} if params.internal else {}),
            **self.stated_covers(plan),
            "manifestVersions": sorted(plan.manifests),
            "selection": {
                "names": params.names,
                "tasks": params.tasks,
                "statuses": params.statuses,
                "counts": self.counts(plan),
            },
            **({"snapshot": params.snapshot} if params.snapshot else {}),
            "parts": len(plan.parts),
        }
        text = json.dumps(head, indent=2, ensure_ascii=False)
        entry = stream.open("manifest.json", compress=True)
        entry.write(text[:-2].encode("utf-8") + b',\n  "files": [')
        first = True
        written = 0
        for buffer in (self.part_one_records, self.rest_records):
            for line in buffer.lines():
                entry.write((b"\n    " if first else b",\n    ") + line)
                first = False
                written += 1
                if written % 10_000 == 0:
                    await sink.pump()
                    self.check()
        entry.write(b"\n  ]\n}\n" if not first else b"]\n}\n")
        entry.close()
        await sink.pump()

    part_one_records: _Records
    """The files of part 1, listed first in the manifest."""
    view: _View
    """What exporter plugins see of this export (set by :meth:`plan`)."""
    rest_records: _Records
    """The files of parts 2 to n, in the order written."""

    # --- The whole export ---------------------------------------------------------------------

    async def run(self) -> None:
        try:
            self.check_statement()
        except TrustError:
            # Signed by an admin this worker's replay does not know yet: read the log again.
            await self.worker.runner.refresh()
            self.check_statement()
        params = self.parameters()
        destination = self.lease["destination"]
        if destination not in self.worker.destinations:
            raise ExportFailure(f"this worker does not write to the {destination} destination")
        if destination == "worker" and self.worker.settings.output_dir is None:
            raise ExportFailure("this worker keeps no archives (start it with --output-dir)")
        await self.start()
        with span(_TRACER, "export plan") as planning:
            plan = await self.plan(params)
            planning.set_attribute("ygg.export.parts", len(plan.parts))
        log.info(
            "export %s planned: %d parts, %s",
            self.export_id,
            len(plan.parts),
            dict(plan.counts),
        )
        if destination == "worker":
            with contextlib.suppress(ApiError):
                await self.api.beat(self.export_id, self.lease_id, status="uploading")
        kept = {int(p["number"]): p for p in self.lease.get("parts") or []}
        if destination != "host":
            kept = {}
        order = [p.number for p in plan.parts[1:]] + [1]
        self.objects_done = 0
        self.bytes_done = 0
        done: dict[int, dict[str, Any]] = {}
        self.rest_records = _Records()
        self.part_one_records = _Records()
        if 1 in kept and all(p.number in kept for p in plan.parts):
            # Every part, part 1 last, is stored: only the completion was lost.
            done = {
                n: {"number": n, "size": kept[n]["size"], "sha256": kept[n]["sha256"]} for n in kept
            }
        else:
            for number in order:
                part = plan.parts[number - 1]
                target = self.part_one_records if number == 1 else self.rest_records
                with span(
                    _TRACER, "export part", attributes={"ygg.export.part": number}
                ) as written:
                    done[number] = await self.write_part(plan, part, target, kept.get(number))
                    written.set_attribute("ygg.export.part.bytes", int(done[number]["size"]))
                await self.report()
        listed = [done[n] for n in sorted(done)]
        location = None
        if destination == "worker":
            folder = self.worker.settings.output_dir or Path()
            location = self.worker.seal_note(
                self.export_id,
                self.statement,
                {
                    "level": "info",
                    "message": f"{socket.gethostname()}:{(folder / self.export_id).resolve()}",
                },
            )
        try:
            await self.api.complete_export(self.export_id, self.lease_id, listed, location)
        except ApiError as error:
            self.guard(error)
            raise
        log.info("export %s is ready (%d parts)", self.export_id, len(listed))

    async def fail(self, message: str) -> None:
        details = self.worker.seal_note(
            self.export_id, self.statement, {"level": "error", "message": message[:10_000]}
        )
        try:
            await self.api.fail_export(self.export_id, self.lease_id, details)
        except ApiError as error:
            if error.slug == "epoch-mismatch":
                await self.worker.runner.refresh()
                details = self.worker.seal_note(
                    self.export_id, self.statement, {"level": "error", "message": message[:10_000]}
                )
                await self.api.fail_export(self.export_id, self.lease_id, details)
                return
            raise


def _never(job: Any) -> None:
    raise RuntimeError("an export worker runs no processor jobs")


class ExportWorker:
    """Claims and packages exports for one registered export worker."""

    def __init__(
        self,
        *,
        processor_id: str,
        token: str,
        keys: ProcessorKeys,
        descriptor: bytes,
        state_path: Path,
        api: httpx2.AsyncClient,
        root: bytes | None = None,
        tofu: bool = False,
        storage: httpx2.AsyncClient | None = None,
        wait: int = 30,
        settings: WorkerSettings | None = None,
        exporters: dict[str, type[Exporter]] | None = None,
    ) -> None:
        self.runner = Runner(
            _never,
            processor_id=processor_id,
            token=token,
            keys=keys,
            descriptor=descriptor,
            state_path=state_path,
            api=api,
            root=root,
            tofu=tofu,
            storage=storage,
            wait=wait,
        )
        self.keys = keys
        self.api = ExportApi(api, processor_id, token)
        self.storage = Storage(storage or api)
        self.settings = settings or WorkerSettings()
        if self.settings.chunk_bytes < _MIN_CHUNK:
            raise ValueError("chunks are at least 5 MiB (S3's smallest multipart part)")
        if self.runner.descriptor.get("kind") != "export-worker":
            raise ValueError("the descriptor is not an export worker's")
        self.destinations = frozenset(self.runner.descriptor.get("destinations") or ())
        self.exporters: dict[str, type[Exporter]] = (
            plugins.discover() if exporters is None else dict(exporters)
        )
        """Installed exporter plugins by format (§11)."""
        self.wait = wait
        self.exports_done = 0
        self._stopping = asyncio.Event()
        self._last_purge = -math.inf
        self.current: _Export | None = None

    def stop(self) -> None:
        """Stop claiming; the current export, if any, finishes first."""
        self._stopping.set()

    def seal_note(
        self, export_id: str, statement: bytes | None, entry: dict[str, Any]
    ) -> dict[str, Any]:
        """A ``job-log`` small object bound to the project and the export, sealed to the epoch
        and signed, binding the hash of the export's verified ``statement`` (YGG1 1.3 §6.2,
        version 2; None, version 1, only for the failure of an export refused before it
        verified): failure details, or the ``worker`` destination's location."""
        context = self.runner.context
        note_id = uuid7()
        content = json.dumps(entry, separators=(",", ":")).encode()
        return {
            "id": note_id,
            "content": context.seal(
                note_id,
                content,
                BoundContext.job_log(context.project, export_id),
                statement=statement,
            ),
        }

    async def run(self, *, max_exports: int | None = None) -> None:
        """Claims and packages exports until :meth:`stop`, or ``max_exports`` were handled."""
        await self.runner.refresh()
        backoff = Backoff()
        while not self._stopping.is_set() and (
            max_exports is None or self.exports_done < max_exports
        ):
            await self.purge_due()
            try:
                lease = await self._claim()
                backoff.reset()
            except (ApiError, httpx2.TransportError) as error:
                if isinstance(error, ApiError) and error.status in (401, 403):
                    raise
                delay = backoff.next()
                log.warning("claiming failed (%s); retrying in %.0f s", error, delay)
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(self._stopping.wait(), delay)
                continue
            if lease is None:
                continue
            await self.handle(lease)
            self.exports_done += 1

    async def _claim(self) -> dict[str, Any] | None:
        claim = asyncio.ensure_future(self.api.claim_export(self.wait))
        stopping = asyncio.ensure_future(self._stopping.wait())
        done, _ = await asyncio.wait({claim, stopping}, return_when=asyncio.FIRST_COMPLETED)
        stopping.cancel()
        if claim in done:
            return claim.result()
        claim.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            return await claim
        return None

    async def handle(self, lease: dict[str, Any]) -> None:
        """Packages one claimed export to its end: ready, failed, or stopped."""
        if not _canonical_uuid(lease.get("export")):
            # It names files under --output-dir: never a path the server chose.
            log.error("a lease names an export ID that is not a UUID: %r", lease.get("export"))
            return
        if int(lease["epoch"]) != self.runner.context.epoch:
            await self.runner.refresh()
        run = _Export(self, lease)
        self.current = run
        log.info("export %s claimed", run.export_id)
        destination = str(lease.get("destination"))
        current = _TRACER.start_span(
            "export",
            kind=SpanKind.CONSUMER,
            attributes={"ygg.export.id": run.export_id, "ygg.export.destination": destination},
        )
        with trace.use_span(
            current, end_on_exit=True, record_exception=False, set_status_on_exception=False
        ):
            await self._handle(run, current, destination)

    async def _handle(self, run: _Export, current: trace.Span, destination: str) -> None:
        beats = asyncio.ensure_future(run.heartbeats())
        started = time.monotonic()
        finished = abandoned = False
        failure: BaseException | None = None
        try:
            await run.run()
            finished = True
            log.info("export %s took %.1f s", run.export_id, time.monotonic() - started)
        except StopExport:
            log.warning("export %s stopped: %s", run.export_id, run.reason)
            if run.open_sink is not None:
                await run.open_sink.abort()
        except (httpx2.TransportError, asyncio.TimeoutError) as error:
            # Storage or the API is out of reach: the lease expires and the export is requeued.
            log.error("export %s abandoned: %s", run.export_id, error)
            abandoned = True
        except Exception as error:
            failure = error
            if isinstance(error, ApiError) and error.slug == "lease-lost":
                run.stop(LEASE_LOST)
            if run.stopped.is_set():
                log.warning("export %s stopped: %s", run.export_id, run.reason)
            elif isinstance(error, ApiError) and error.retryable:
                log.error("export %s abandoned: %s", run.export_id, error)
                abandoned = True
            else:
                log.exception("export %s failed", run.export_id)
                message = (
                    str(error)
                    if isinstance(error, (ExportFailure, TrustError))
                    else f"{type(error).__name__}: {error}"
                )
                try:
                    await run.fail(message)
                except (ApiError, httpx2.TransportError) as failure:
                    log.error("export %s: could not report the failure: %s", run.export_id, failure)
        finally:
            outcome = (
                "ready"
                if finished
                else "abandoned"
                if abandoned
                else "stopped"
                if run.reason
                else "failed"
            )
            current.set_attributes(
                {
                    "ygg.export.outcome": outcome,
                    "ygg.export.objects": run.objects_done,
                    "ygg.export.input_bytes": run.bytes_done,
                }
            )
            if outcome == "failed":
                if failure is not None:
                    current.set_attribute("error.type", error_type(failure))
                current.set_status(StatusCode.ERROR)
            measured = {"ygg.export.destination": destination, "ygg.export.outcome": outcome}
            _EXPORT_DURATION.record(time.monotonic() - started, measured)
            if finished:
                _EXPORT_INPUT_BYTES.add(run.bytes_done, {"ygg.export.destination": destination})
            run.stopped.set()
            beats.cancel()
            await asyncio.gather(beats, return_exceptions=True)
            self.current = None
            # Failed or cancelled: what was written of the archive goes now (review finding
            # G2-L4). Not when abandoned (the export is retried, which starts the `worker`
            # destination over, and the completion may have reached the server) or when the
            # lease was lost (another replica sharing the output directory may hold it now):
            # the server's purges list the export if it ends unfinished.
            if not (finished or abandoned) and run.reason != LEASE_LOST:
                await self.discard(run.export_id, run.lease.get("destination"))

    # --- Purges (worker destination) ----------------------------------------------------------

    async def discard(self, export_id: str, destination: Any) -> None:
        """Deletes this worker's local copy of an export that did not become ready (plaintext:
        part files and the part being written)."""
        output = self.settings.output_dir
        if destination != "worker" or output is None:
            return
        folder = output / export_id
        if not folder.exists():
            return
        await asyncio.to_thread(shutil.rmtree, folder, True)
        log.info("export %s: local partial archive deleted", export_id)

    async def purge_due(self) -> None:
        if self.settings.output_dir is None or "worker" not in self.destinations:
            return
        if time.monotonic() - self._last_purge < self.settings.purge_seconds:
            return
        self._last_purge = time.monotonic()
        try:
            await self.purge()
        except (ApiError, httpx2.TransportError) as error:
            log.warning("purging failed: %s", error)

    async def purge(self) -> list[str]:
        """Deletes the local archives of ended exports (expired, revoked, failed, cancelled) and
        confirms each."""
        output = self.settings.output_dir
        if output is None:
            return []
        purged = []
        for item in await self.api.purges():
            export_id = str(uuid.UUID(str(item["export"])))
            folder = output / export_id
            await asyncio.to_thread(shutil.rmtree, folder, True)
            await self.api.purged(export_id)
            log.info("export %s: local archive deleted (%s)", export_id, item.get("reason"))
            purged.append(export_id)
        return purged
