"""What a processor function sees: one claimed job, its decrypted inputs, and the outputs it adds.

The runner decrypts everything the lease lists before calling the function: entity metadata
(``entity-meta-v1``), annotation payloads, the job parameters, and each asset into a file under
the job's working directory, which is deleted when the job ends. The function records outputs with
:meth:`Job.add_asset`, :meth:`Job.add_annotation` or :meth:`Job.add_labelmap`; the runner seals,
uploads and posts them once the function returns.
"""

from __future__ import annotations

import sys
import threading
from array import array
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, TypeVar

from .crypto import uuid7
from .labelmap import Geometry, Labelmap, read_labelmap, write_labelmap
from .payloads import validate_payload

F = TypeVar("F", bound=Callable[..., Any])

__all__ = [
    "Annotation",
    "Asset",
    "Entity",
    "InputLabelmap",
    "Job",
    "JobCancelled",
    "OutputAnnotation",
    "OutputAsset",
    "missing_labels",
]

EntityKind = Literal["patient", "study", "series"]
LogLevel = Literal["debug", "info", "warning", "error"]
_MAX_MESSAGE = 10_000

# File name suffixes of decrypted inputs, so that readers that go by the name (nibabel) work.
_SUFFIXES = {
    ("nifti", "application/gzip"): ".nii.gz",
    ("nifti", "application/x-gzip"): ".nii.gz",
    ("nrrd", "application/gzip"): ".nrrd",
}
_FORMAT_SUFFIXES = {
    "nifti": ".nii",
    "nrrd": ".nrrd",
    "dicom": ".dcm",
    "png": ".png",
    "jpeg": ".jpg",
    "heic": ".heic",
    "mp4": ".mp4",
    "webm": ".webm",
    "tiff": ".tif",
    "stl": ".stl",
    "ply": ".ply",
    "obj": ".obj",
}


def input_suffix(meta: Mapping[str, Any] | None) -> str:
    """The file name suffix of an input asset with this metadata."""
    if not meta:
        return ".bin"
    fmt, media = str(meta.get("format", "")), str(meta.get("mediaType", ""))
    signal = meta.get("signal")
    if isinstance(signal, Mapping):
        # Recordings: BDF keeps its own suffix; a WFDB record's header and signal files.
        if fmt == "edf":
            return ".bdf" if signal.get("container") == "bdf" else ".edf"
        if fmt == "wfdb":
            return ".dat" if signal.get("role") == "data" else ".hea"
    return _SUFFIXES.get((fmt, media), _FORMAT_SUFFIXES.get(fmt, ".bin"))


def pixel_grid(meta: Mapping[str, Any] | None) -> Geometry | None:
    """The pixel grid an asset-level mask lies on (volume-v1 §6): a video's frame size, or a
    picture's stored size, from the asset's metadata; None for anything else."""
    for key in ("video", "image"):
        size = meta.get(key) if meta else None
        if isinstance(size, Mapping):
            width, height = size.get("width"), size.get("height")
            if isinstance(width, int) and isinstance(height, int) and width > 0 and height > 0:
                return Geometry.pixel(width, height)
    return None


METADATA_ONLY = "__ygg_metadata_only__"


def metadata_only(function: F) -> F:
    """Marks a processor function that reads its inputs' metadata only (geometry, pixel size,
    pseudonyms), never their files: the runner then downloads and decrypts no asset, and an
    asset's :meth:`Asset.read_bytes` raises. An importer of existing annotations, which needs
    the series' geometry but not its voxels, is one."""
    setattr(function, METADATA_ONLY, True)
    return function


class JobCancelled(Exception):
    """The job was cancelled, or its lease lost, while the function ran."""


@dataclass
class Entity:
    """A patient, study or series the job reads, with its decrypted metadata."""

    kind: EntityKind
    id: str
    parent: str | None
    """The patient of a study, the study of a series."""
    meta: dict[str, Any]
    modality: str | None = None
    """The modality plugin of a series, for example ``ygg.volume@1``."""
    children: list[Entity] = field(default_factory=list)
    """Studies of a patient, series of a study."""
    assets: list[Asset] = field(default_factory=list)
    """Assets of a series."""

    @property
    def target(self) -> dict[str, str]:
        return {"kind": self.kind, "id": self.id}

    @property
    def geometry(self) -> Geometry | None:
        """The canonical volume geometry of a series, when it is a volume."""
        value = self.meta.get("geometry")
        return Geometry.from_json(value) if isinstance(value, Mapping) else None


@dataclass
class Asset:
    """An input asset, decrypted into ``path`` (or, for the export worker, held in ``data``)."""

    id: str
    series: str
    path: Path
    """The decrypted file; only its name counts when ``data`` holds the plaintext."""
    meta: dict[str, Any] | None
    """``AssetMeta`` (format, media type, DICOM placement); None for a processor's output."""
    data: bytes | None = field(default=None, repr=False)
    """The plaintext in memory: the export worker writes no plaintext to disk."""
    downloaded: bool = True
    """False for a :func:`metadata_only` function's job: its metadata only, never its bytes."""

    @property
    def format(self) -> str | None:
        return None if self.meta is None else str(self.meta.get("format"))

    @property
    def target(self) -> dict[str, str]:
        return {"kind": "asset", "id": self.id}

    def read_bytes(self) -> bytes:
        if self.data is None and not self.downloaded:
            raise ValueError(f"asset {self.id} was not downloaded: the function is metadata_only")
        return self.data if self.data is not None else self.path.read_bytes()


@dataclass
class Annotation:
    """An input annotation (one the descriptor's ``inputs.annotations`` asks for)."""

    envelope: dict[str, Any]
    payload: dict[str, Any]
    """The decrypted payload: ``body`` and optional ``selector``."""

    @property
    def id(self) -> str:
        return str(self.envelope["id"])

    @property
    def type(self) -> str:
        return str(self.envelope["type"])

    @property
    def target(self) -> dict[str, str]:
        return dict(self.envelope["target"])

    @property
    def body(self) -> dict[str, Any]:
        return dict(self.payload["body"])

    @property
    def task_id(self) -> str:
        """The ID of the task it answers (its envelope's task ref without the version)."""
        return str(self.envelope["task"]).rsplit("@", 1)[0]

    @property
    def status(self) -> str:
        return str(self.envelope["status"])

    @property
    def frame(self) -> int | None:
        """The video frame of a mask of one (its envelope's ``frame``); None otherwise."""
        frame = self.envelope.get("frame")
        return frame if isinstance(frame, int) else None


@dataclass(frozen=True)
class InputLabelmap:
    """An input labelmap (``ygg.segmentation.labelmap@1``) opened on its series' geometry."""

    labelmap: Labelmap
    labels: dict[int, str]
    """Voxel values → the label IDs of the task the annotation answers."""

    def counts(self) -> dict[str, int]:
        """Voxels per label ID (labels without a voxel are left out)."""
        counts: dict[str, int] = {}
        for value, count in self.labelmap.counts().items():
            if value in self.labels:
                label = self.labels[value]
                counts[label] = counts.get(label, 0) + count
        return counts

    def volumes_ml(self) -> dict[str, float]:
        """Volume per label ID in millilitres, from the geometry's spacing (millimetres)."""
        sx, sy, sz = self.labelmap.geometry.spacing
        return {label: n * sx * sy * sz / 1000 for label, n in self.counts().items()}


@dataclass
class OutputAsset:
    id: str
    target: dict[str, str]
    source: Path | bytes
    meta: dict[str, Any] | None = None
    """For an asset of a derived series: its ``AssetMeta`` (`data/entity-meta-v1`), which the
    runner seals under the asset's key, bound to the series, and signs (YGG1 1.8)."""


@dataclass
class DerivedSeries:
    """A new series this job writes next to ``source`` (architecture §39), in the modality
    entry the manifest binds ``output`` to. Add its files with :meth:`add_asset`; after the
    function returns, the runner creates it, uploads them and completes the job, and members
    see it once the job succeeded."""

    id: str
    output: str
    source: Entity
    meta: dict[str, Any]
    """Its ``SeriesMeta`` but ``kind`` and ``derivedFrom``, which the runner adds."""
    modality: str
    """The modality plugin it is a series of (``ygg.image2d@1``)."""
    formats: frozenset[str] | None
    """The format IDs the descriptor's output declares, if any."""
    assets: list[OutputAsset] = field(default_factory=list)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False, compare=False)

    @property
    def target(self) -> dict[str, str]:
        return {"kind": "series", "id": self.id}

    def add_asset(self, source: Path | bytes | bytearray, meta: Mapping[str, Any]) -> str:
        """A file of the series: ``source`` with its ``AssetMeta`` (``format``, ``mediaType``,
        and the structure the format needs, such as ``image`` for a PNG). Returns its ID.
        Raises ``ValueError`` for metadata that names no format or another than declared."""
        document = {key: value for key, value in dict(meta).items() if key != "kind"}
        fmt, media = document.get("format"), document.get("mediaType")
        if not isinstance(fmt, str) or not isinstance(media, str):
            raise ValueError("an asset of a derived series needs `format` and `mediaType`")
        if self.formats is not None and fmt not in self.formats:
            raise ValueError(f"output {self.output!r} writes {sorted(self.formats)}, not {fmt!r}")
        data: Path | bytes = Path(source) if isinstance(source, Path) else bytes(source)
        asset = OutputAsset(uuid7(), self.target, data, {"kind": "asset", **document})
        with self._lock:
            self.assets.append(asset)
        return asset.id


@dataclass
class OutputAnnotation:
    id: str
    output: str
    target: dict[str, str]
    payload: dict[str, Any]
    assets: list[str]
    derived_from: list[str]
    method: Literal["automatic", "semi-automatic"]
    frame: int | None = None
    """The video frame of a mask of one (posted as the result's ``frame``)."""


Targetable = Entity | Asset | Annotation | Mapping[str, str]


COVERS_REF = "ygg.covers@1"
"""The task ref of covers, boxes that suggest what an export should black out: no manifest
defines the task (specs/annotation/covers-v1.md)."""


def missing_labels(
    descriptor: Mapping[str, Any],
    manifest: Mapping[str, Any],
    bound: Mapping[str, str],
    mappings: Mapping[str, Mapping[str, str | None]] | None = None,
) -> dict[str, tuple[str, list[str]]]:
    """For each output whose descriptor entry declares ``labels``, bound (``bound``: output ID
    → task ref ``id@version``) to a task that lacks some of them once the pipeline's label
    mapping of the output (``mappings``, contracts 1.63.0) is applied: that task's ID and the
    label IDs it lacks. The web app and the server check the same before registering a
    processor; a manifest published since can still drop labels."""
    tasks = {str(t.get("id")): t for t in manifest.get("tasks", [])}
    missing: dict[str, tuple[str, list[str]]] = {}
    for output in descriptor.get("outputs", []):
        declared = output.get("labels")
        ref = bound.get(str(output.get("id")))
        if not declared or ref is None:
            continue
        if ref == COVERS_REF:
            continue  # A cover's label has no meaning (specs/annotation/covers-v1.md §2).
        task_id = ref.rsplit("@", 1)[0]
        config = tasks.get(task_id, {}).get("config", {})
        have = {label.get("id") for label in config.get("labels", [])}
        mapping = (mappings or {}).get(str(output.get("id")), {})
        lacking = sorted(
            {
                target
                for label in declared
                if (target := mapping.get(label, label)) is not None and target not in have
            }
        )
        if lacking:
            missing[str(output["id"])] = (task_id, lacking)
    return missing


def _target(value: Targetable) -> dict[str, str]:
    if isinstance(value, (Entity, Asset, Annotation)):
        return value.target
    if set(value) != {"kind", "id"}:
        raise ValueError("a target is {kind, id}")
    return {"kind": str(value["kind"]), "id": str(value["id"])}


class Job:
    """One claimed job. Thread-safe where a function running in a worker thread needs it."""

    def __init__(
        self,
        *,
        id: str,
        project: str,
        targets: list[dict[str, str]],
        parameters: dict[str, Any],
        parameters_hash: str,
        outputs: Mapping[str, str],
        descriptor: Mapping[str, Any],
        series_outputs: Mapping[str, tuple[str, str]] | None = None,
        manifest: Mapping[str, Any],
        entities: Mapping[str, Entity],
        assets: Mapping[str, Asset],
        annotations: Sequence[Annotation],
        work_dir: Path,
        cancelled: threading.Event,
        logger: Any,
        input_tasks: Mapping[str, str] | None = None,
        output_labels: Mapping[str, Mapping[str, str | None]] | None = None,
        input_labels: Mapping[str, Mapping[str, str]] | None = None,
    ) -> None:
        self.id = id
        self.project = project
        self.targets = targets
        """What the job runs on: ``{kind, id}`` at the descriptor's input level."""
        self.parameters = parameters
        """The job parameters, validated against the descriptor, with top-level defaults."""
        self.parameters_hash = parameters_hash
        self.output_tasks = dict(outputs)
        """Output ID → the task ref it is bound to (``mask@3``)."""
        self.input_tasks = dict(input_tasks or {})
        """Input ID → the task the manifest binds it to (contracts 1.34.0); an input that is
        absent reads every task of its type."""
        self.output_labels = {k: dict(v) for k, v in (output_labels or {}).items()}
        """Output ID → the pipeline's label mapping (contracts 1.63.0): the label IDs the
        processor writes → the bound task's, or None to leave one out. ``add_labelmap`` and
        ``add_frame_mask`` apply it, so a processor keeps writing its own label IDs."""
        self.input_labels = {k: dict(v) for k, v in (input_labels or {}).items()}
        """Task ID → the pipeline's label mapping of the input bound to it: the task's label
        IDs → the processor's. ``read_labelmap`` applies it; the task's other labels are left
        out of what it returns."""
        self.series_outputs = dict(series_outputs or {})
        """Series output ID → the modality entry and plugin it is bound to (contracts 1.28.0)."""
        self.descriptor = descriptor
        self.manifest = manifest
        self.entities = dict(entities)
        self.assets = dict(assets)
        self.annotations = list(annotations)
        self.work_dir = work_dir
        """A scratch directory for the function; deleted with the job."""
        self._cancelled = cancelled
        self._logger = logger
        self._lock = threading.Lock()
        self.output_assets: list[OutputAsset] = []
        self.output_annotations: list[OutputAnnotation] = []
        self.output_series: list[DerivedSeries] = []

    # --- Inputs ---------------------------------------------------------------------------

    def _of(self, kind: EntityKind) -> list[Entity]:
        return [e for e in self.entities.values() if e.kind == kind]

    @property
    def patients(self) -> list[Entity]:
        return self._of("patient")

    @property
    def studies(self) -> list[Entity]:
        return self._of("study")

    @property
    def series(self) -> list[Entity]:
        return self._of("series")

    def targets_as(self, kind: EntityKind) -> list[Entity]:
        """The job's targets as entities (all of one kind, the descriptor's level)."""
        return [self.entities[t["id"]] for t in self.targets if t["kind"] == kind]

    def inputs(self, input: str, target: Targetable | None = None) -> list[Annotation]:
        """The annotations of input ``input`` (an ``id`` of the descriptor's
        ``inputs.annotations``): of its type and statuses, of the task the manifest binds it to
        (every task of its type when unbound), on ``target`` when given. Empty when an
        ``optional`` input (contracts 1.81.0) has none there. This is how a stacked
        processor reads, say, the submitted segmentation of another processor's task."""
        required = self.descriptor.get("inputs", {}).get("annotations", [])
        requirement = next((r for r in required if r.get("id") == input), None)
        if requirement is None:
            raise KeyError(f"input {input!r} is not in the descriptor")
        # `accepted` (the default) counts submitted annotations since they are corrected rather
        # than reviewed, as the server reads it.
        statuses = {
            "submitted" if status == "accepted" else status
            for status in requirement.get("status", ["accepted"])
        }
        task = self.input_tasks.get(input)
        on = None if target is None else _target(target)
        return [
            a
            for a in self.annotations
            if a.type == requirement["type"]
            and a.status in statuses
            and (task is None or a.task_id == task)
            and (on is None or a.target == on)
        ]

    def read_labelmap(self, annotation: Annotation) -> InputLabelmap:
        """An input ``ygg.segmentation.labelmap@1`` annotation's mask, read from its asset (one
        of the job's inputs) on the geometry of the series it targets, or on the pixel grid of
        the image or video asset it targets (a mask of one video frame, ``annotation.frame``),
        with its segments."""
        if annotation.type != "ygg.segmentation.labelmap@1":
            raise ValueError(f"annotation {annotation.id} is not a labelmap")
        body = annotation.body
        asset = self.assets.get(str(body["mask"]["asset"]))
        if asset is None:
            raise ValueError(f"the mask of annotation {annotation.id} is not among the inputs")
        target = annotation.target
        if target.get("kind") == "asset":
            image = self.assets.get(target["id"])
            geometry = pixel_grid(image.meta) if image is not None else None
            if geometry is None:
                raise ValueError(f"annotation {annotation.id} targets an asset of unknown size")
        else:
            series = self.entities.get(target["id"])
            geometry = series.geometry if series is not None else None
            if geometry is None:
                raise ValueError(f"annotation {annotation.id} does not target a volume series")
        labels = {int(s["value"]): str(s["label"]) for s in body.get("segments", [])}
        mapping = self.input_labels.get(annotation.task_id)
        if mapping is not None:
            # The pipeline's mapping onto the labels this processor reads (contracts 1.63.0).
            labels = {value: mapping[label] for value, label in labels.items() if label in mapping}
        return InputLabelmap(read_labelmap(asset.read_bytes(), geometry), labels)

    def task(self, output: str) -> dict[str, Any]:
        """The manifest task an output is bound to. For one that suggests what to cover, a
        stand-in without labels: no manifest defines the reserved task."""
        ref = self.output_tasks.get(output)
        if ref is None:
            raise KeyError(f"output {output!r} is not bound to a task in this project")
        task_id = ref.rsplit("@", 1)[0]
        if ref == COVERS_REF:
            return {"id": task_id, "type": self.output_type(output), "config": {}}
        for task in self.manifest.get("tasks", []):
            if task.get("id") == task_id:
                return dict(task)
        raise KeyError(f"task {task_id!r} is not in the manifest")

    def output_type(self, output: str) -> str:
        for entry in self.descriptor.get("outputs", []):
            if entry.get("id") == output and "type" in entry:
                return str(entry["type"])
        raise KeyError(f"output {output!r} is not in the descriptor")

    def check_outputs(self) -> None:
        """Validates every output annotation's payload against its type's schemas (also after
        the function changed one it added): raises
        :class:`~yggdrasil_processor.payloads.PayloadError` on the first that does not hold."""
        for annotation in self.output_annotations:
            validate_payload(
                self.output_type(annotation.output),
                annotation.payload,
                f"annotation {annotation.id} of output {annotation.output!r}",
            )

    # --- Progress and cancellation ----------------------------------------------------------

    @property
    def cancelled(self) -> bool:
        """Whether the job was cancelled or its lease lost; outputs will be discarded."""
        return self._cancelled.is_set()

    def check(self) -> None:
        """Raises :class:`JobCancelled` if the job was cancelled; call it between steps."""
        if self.cancelled:
            raise JobCancelled("the job was cancelled")

    def log(self, message: str, level: LogLevel = "info", progress: float | None = None) -> None:
        """An encrypted log line for the project's members (``job-log-entry``)."""
        entry: dict[str, Any] = {"level": level, "message": str(message)[:_MAX_MESSAGE]}
        if progress is not None:
            entry["progress"] = min(1.0, max(0.0, float(progress)))
        self._logger(entry)

    def progress(self, fraction: float, message: str = "") -> None:
        self.log(message or f"{round(fraction * 100)}%", "info", fraction)

    # --- Outputs ----------------------------------------------------------------------------

    def add_asset(self, target: Targetable, source: Path | bytes | bytearray) -> str:
        """An output asset for ``target`` (the series it is filed under, or an object in it);
        returns its ID, for the body of an annotation that references it."""
        data: Path | bytes = Path(source) if isinstance(source, Path) else bytes(source)
        asset = OutputAsset(uuid7(), _target(target), data)
        with self._lock:
            self.output_assets.append(asset)
        return asset.id

    def add_series(
        self, source: Entity, output: str, meta: Mapping[str, Any] | None = None
    ) -> DerivedSeries:
        """A new series of ``output`` (a ``series`` output of the descriptor) next to the
        series ``source``, in its study (architecture §39); ``meta`` is its ``SeriesMeta``
        (``description``, ``header``, …) without ``kind`` and ``derivedFrom``, which name the
        source, this processor and this job. Add its files to the returned series."""
        if source.kind != "series" or source.parent is None:
            raise ValueError("a derived series derives from a series")
        declared = next(
            (
                o
                for o in self.descriptor.get("outputs", [])
                if o.get("id") == output and o.get("kind") == "series"
            ),
            None,
        )
        if declared is None:
            raise KeyError(f"output {output!r} is not a series output of the descriptor")
        if output not in self.series_outputs:
            raise KeyError(f"output {output!r} is not bound to a modality entry in this project")
        document = {
            key: value
            for key, value in dict(meta or {}).items()
            if key not in ("kind", "derivedFrom")
        }
        formats = declared.get("formats")
        series = DerivedSeries(
            uuid7(),
            output,
            source,
            document,
            str(declared["modality"]),
            frozenset(formats) if formats else None,
        )
        with self._lock:
            self.output_series.append(series)
        return series

    def add_annotation(
        self,
        output: str,
        target: Targetable,
        body: Mapping[str, Any],
        *,
        selector: Mapping[str, Any] | None = None,
        assets: Iterable[str] = (),
        derived_from: Iterable[str] = (),
        method: Literal["automatic", "semi-automatic"] = "automatic",
        frame: int | None = None,
    ) -> str | None:
        """A result of ``output`` on ``target``; ``assets`` are output assets its body references;
        ``frame`` is the video frame of a mask of one (the selector's ``frame`` too).
        Returns the annotation's ID. Raises
        :class:`~yggdrasil_processor.payloads.PayloadError` when the body (or the selector) is
        not valid for the output's type; the runner checks every payload again before posting.

        The label IDs of a shape's, temporal or signal body (a shape's ``label``; the ``label``
        of each of its ``intervals``, ``events``, ``tags`` or ``markers``) are the processor's:
        the pipeline's mapping of ``output`` turns them into the bound task's (contracts 1.63.0),
        which must define them. A shape whose label the mapping leaves out, or a body whose every
        item it leaves out, is not written: returns None. Masks go through :meth:`add_labelmap`
        or :meth:`add_frame_mask`, which map their segments."""
        relabelled = self._relabelled(output, body)
        if relabelled is None:
            return None
        return self._annotate(
            output,
            target,
            relabelled,
            selector=selector,
            assets=assets,
            derived_from=derived_from,
            method=method,
            frame=frame,
        )

    def _annotate(
        self,
        output: str,
        target: Targetable,
        body: Mapping[str, Any],
        *,
        selector: Mapping[str, Any] | None = None,
        assets: Iterable[str] = (),
        derived_from: Iterable[str] = (),
        method: Literal["automatic", "semi-automatic"] = "automatic",
        frame: int | None = None,
    ) -> str:
        """:meth:`add_annotation` of a body already in the task's label IDs."""
        self.task(output)
        payload: dict[str, Any] = {"body": dict(body)}
        if selector is not None:
            payload["selector"] = dict(selector)
        validate_payload(self.output_type(output), payload, f"output {output!r}")
        if frame is not None:
            named = payload.get("selector", {})
            if frame < 0 or named.get("space") != "pixel" or named.get("frame", 0) != frame:
                raise ValueError("a mask of a video frame names its frame in a pixel selector")
        annotation = OutputAnnotation(
            uuid7(),
            output,
            _target(target),
            payload,
            list(assets),
            list(derived_from),
            method,
            frame,
        )
        with self._lock:
            known = {a.id for a in self.output_assets}
            if not set(annotation.assets) <= known:
                raise ValueError("an annotation references an asset that is not an output")
            self.output_annotations.append(annotation)
        return annotation.id

    def add_labelmap(
        self,
        output: str,
        series: Entity | Asset,
        labelmap: Path | bytes,
        segments: Mapping[int, str] | Iterable[tuple[int, str]],
    ) -> str:
        """A ``ygg.segmentation.labelmap@1`` result on ``series``: ``labelmap`` is the gzipped
        NIfTI on the series' geometry (:func:`~yggdrasil_processor.labelmap.write_labelmap`) and
        ``segments`` maps its voxel values to label IDs of the bound task. Each segment carries
        how many voxels of ``labelmap`` hold its value (contracts 1.44.0 ``voxels``), so
        statistics read its volume without reading the mask. ``series`` may instead be a
        picture asset (an asset-level task), the mask then lying on its pixel grid
        (:func:`pixel_grid`, volume-v1 §6 2D targets)."""
        if isinstance(series, Asset):
            if pixel_grid(series.meta) is None or (series.meta or {}).get("video"):
                raise ValueError(
                    "an asset-level labelmap targets a picture (videos: add_frame_mask)"
                )
        elif series.kind != "series":
            raise ValueError("a labelmap targets a series or a picture")
        labelmap, pairs = self._mapped(output, labelmap, segments)
        task = self.task(output)
        labels = {label.get("id") for label in task.get("config", {}).get("labels", [])}
        unknown = sorted({label for _, label in pairs} - labels)
        if unknown:
            raise ValueError(f"task {task['id']!r} has no labels {unknown}")
        if self.output_type(output) != "ygg.segmentation.labelmap@1":
            raise ValueError(f"output {output!r} is not a labelmap")
        counts = _voxel_counts(labelmap)
        asset = self.add_asset(series, labelmap if isinstance(labelmap, Path) else bytes(labelmap))
        body = _mask_body(asset, counts, pairs)
        selector: dict[str, Any] = (
            {"space": "pixel"}
            if isinstance(series, Asset)
            else {"space": "voxel", "frameOfReference": "series"}
        )
        return self._annotate(output, series, body, selector=selector, assets=[asset])

    def add_frame_mask(
        self,
        output: str,
        video: Asset | Mapping[str, str],
        frame: int,
        labelmap: Path | bytes,
        segments: Mapping[int, str] | Iterable[tuple[int, str]],
        *,
        derived_from: Iterable[str] = (),
    ) -> str:
        """A ``ygg.segmentation.labelmap@1`` result on frame ``frame`` (from 0, in presentation
        order) of a video asset: ``labelmap`` is the gzipped NIfTI on the video's pixel grid
        (:meth:`~yggdrasil_processor.labelmap.Geometry.pixel` of its width and height, then
        :func:`~yggdrasil_processor.labelmap.write_labelmap`) and ``segments`` maps its values to
        label IDs of the bound task, an asset-level task on videos. A propagation writes one per
        frame; ``derived_from`` names the masks it started from. Each segment carries how many
        pixels of ``labelmap`` hold its value, as :meth:`add_labelmap`'s do."""
        target = _target(video)
        if target["kind"] != "asset":
            raise ValueError("a mask of a video frame targets the video asset")
        labelmap, pairs = self._mapped(output, labelmap, segments)
        task = self.task(output)
        labels = {label.get("id") for label in task.get("config", {}).get("labels", [])}
        unknown = sorted({label for _, label in pairs} - labels)
        if unknown:
            raise ValueError(f"task {task['id']!r} has no labels {unknown}")
        if self.output_type(output) != "ygg.segmentation.labelmap@1":
            raise ValueError(f"output {output!r} is not a labelmap")
        counts = _voxel_counts(labelmap)
        asset = self.add_asset(target, labelmap if isinstance(labelmap, Path) else bytes(labelmap))
        body = _mask_body(asset, counts, pairs)
        return self._annotate(
            output,
            target,
            body,
            selector={"space": "pixel", "frame": frame},
            assets=[asset],
            derived_from=derived_from,
            frame=frame,
        )

    def _relabelled(self, output: str, body: Mapping[str, Any]) -> dict[str, Any] | None:
        """``body`` in the bound task's label IDs under the pipeline's mapping of ``output``, or
        None when the mapping leaves out all it says (see :meth:`add_annotation`)."""
        kind = self.output_type(output)
        mapping = self.output_labels.get(output, {})
        if kind == "ygg.segmentation.labelmap@1":
            segments = body.get("segments")
            named = (
                {s.get("label") for s in segments if isinstance(s, Mapping)}
                if isinstance(segments, list)
                else set()
            )
            if any(label in mapping and mapping[label] != label for label in named):
                raise ValueError(
                    f"output {output!r} has a label mapping: write its masks with add_labelmap "
                    "or add_frame_mask, which map them"
                )
            return dict(body)
        if not kind.startswith(_LABELLED_TYPES) or self.output_tasks.get(output) == COVERS_REF:
            return dict(body)  # A cover's label has no meaning, and no task defines it.

        def to(label: Any) -> Any:
            return mapping.get(label, label) if isinstance(label, str) else label

        relabelled = dict(body)
        found: set[str] = set()
        if "label" in relabelled:
            label = to(relabelled["label"])
            if label is None:
                return None
            relabelled["label"] = label
            found.add(label)
        for key in _LABELLED_ITEMS:
            items = relabelled.get(key)
            if not isinstance(items, list):
                continue
            kept: list[Any] = []
            for item in items:
                if isinstance(item, Mapping) and "label" in item:
                    label = to(item["label"])
                    if label is None:
                        continue
                    item = {**item, "label": label}
                    found.add(label)
                kept.append(item)
            if items and not kept:
                return None
            relabelled[key] = kept
        task = self.task(output)
        labels = {label.get("id") for label in task.get("config", {}).get("labels", [])}
        if unknown := sorted(found - labels):
            raise ValueError(f"task {task['id']!r} has no labels {unknown}")
        return relabelled

    def _mapped(
        self,
        output: str,
        labelmap: Path | bytes,
        segments: Mapping[int, str] | Iterable[tuple[int, str]],
    ) -> tuple[Path | bytes, list[tuple[int, str]]]:
        """The mask and its segments under the pipeline's label mapping of ``output``: renamed
        labels; a label mapped to None is erased; labels mapped to one task label share one
        value (a mask's values and labels are unique), the lowest of theirs."""
        pairs = sorted(dict(segments).items())
        mapping = self.output_labels.get(output)
        if not mapping:
            return labelmap, pairs
        renamed = [(value, mapping.get(label, label)) for value, label in pairs]
        kept: dict[str, int] = {}
        remap: dict[int, int] = {}
        for value, label in renamed:
            if label is None:
                remap[value] = 0
            elif label in kept:
                remap[value] = kept[label]
            else:
                kept[label] = value
        mapped = sorted((value, label) for label, value in kept.items())
        if not remap:
            return labelmap, mapped
        source = labelmap.read_bytes() if isinstance(labelmap, Path) else bytes(labelmap)
        return _remap_voxels(source, remap), mapped


_LABELLED_TYPES = ("ygg.geometry.", "ygg.temporal.", "ygg.signal.")
"""Types whose bodies name labels of their task (``config.labels``) outside masks."""
_LABELLED_ITEMS = ("intervals", "events", "tags", "markers")
"""The lists of a temporal or signal body whose items each name a label."""


def _remap_voxels(labelmap: bytes, remap: Mapping[int, int]) -> bytes:
    """``labelmap`` (a ``nifti+gzip`` mask) with each value in ``remap`` replaced."""
    mask = read_labelmap(labelmap)
    if mask.datatype == "uint8":
        table = bytes(remap.get(value, value) for value in range(256))
        voxels = mask.voxels.translate(table)
    else:
        values = array("H")
        values.frombytes(mask.voxels)
        if sys.byteorder != "little":
            values.byteswap()
        for index, value in enumerate(values):
            if value in remap:
                values[index] = remap[value]
        if sys.byteorder != "little":
            values.byteswap()
        voxels = values.tobytes()
    return write_labelmap(mask.geometry, voxels, mask.datatype)


def _voxel_counts(labelmap: Path | bytes) -> dict[int, int]:
    """Voxels per non-zero value of the mask a processor writes."""
    return read_labelmap(labelmap.read_bytes() if isinstance(labelmap, Path) else labelmap).counts()


def _mask_body(
    asset: str, counts: Mapping[int, int], pairs: Sequence[tuple[int, str]]
) -> dict[str, Any]:
    """A labelmap body whose segments carry their voxel counts (contracts 1.44.0)."""
    return {
        "mask": {"asset": asset, "encoding": "nifti+gzip"},
        "segments": [
            {"value": value, "label": label, "voxels": counts.get(value, 0)}
            for value, label in pairs
        ],
    }
