"""The Yggdrasil Native Export (``specs/export/native-v1.md``): export parameters, archive paths,
W3C Web Annotation-shaped annotation documents, and the dataset card.

Everything here is a pure function of decrypted inputs, so a worker that writes a part again
under a new lease writes the same bytes.
"""

from __future__ import annotations

import json
import re
import uuid
from collections import Counter
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from ..job import input_suffix

__all__ = [
    "ATTRIBUTION",
    "FORMAT",
    "FORMAT_VERSION",
    "SUPPORTED_FORMATS",
    "Names",
    "ParameterError",
    "Parameters",
    "annotation_document",
    "asset_references",
    "card_markdown",
    "citation",
    "dumps",
    "uuid7_time",
]

FORMAT = "yggdrasil-native-export"
FORMAT_VERSION = 1
INTERNAL = "Internal, not checked: may contain personal data"
"""What the manifest of an internal release says (contracts 1.82.0)."""
ATTRIBUTION = "Yggdrasil by AImageLab"
NATIVE = "ygg-native"
LABELMAPS = "nifti-labelmaps"
SUPPORTED_FORMATS = frozenset({NATIVE, "tables-csv", "tables-jsonl", "tables-parquet", LABELMAPS})
"""The formats this worker writes (native-v1 §1): the native layout, always, and optionally
tables (§7) and NIfTI labelmaps restricted to the selected labels (§8)."""
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")

STATUSES = ("draft", "submitted", "accepted", "rejected", "proposal")
_STATUSES = STATUSES
_LOCAL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z")
_UNSAFE = re.compile(r"[^A-Za-z0-9._ -]+")
_MAX_SEGMENT = 64
_ENCODING_SUFFIXES = {"nifti+gzip": ".nii.gz", "nifti": ".nii", "nifti+zstd": ".nii.zst"}
_MOTIVATIONS = {
    "ygg.classification": "classifying",
    "ygg.value": "describing",
    "ygg.geometry": "tagging",
    "ygg.segmentation": "tagging",
    "ygg.ontology": "classifying",
}


class ParameterError(ValueError):
    """The export's parameters do not follow ``specs/export/parameters-v1``."""


def dumps(document: Any) -> bytes:
    """JSON as the archive stores it: UTF-8, two-space indents, keys in the order given."""
    return (json.dumps(document, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def uuid7_time(value: str) -> datetime:
    """The creation time a UUIDv7 carries (its first 48 bits, Unix milliseconds)."""
    milliseconds = uuid.UUID(value).int >> 80
    return datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=milliseconds)


def _text(value: Any, name: str, limit: int) -> str:
    if not isinstance(value, str) or not value or len(value) > limit:
        raise ParameterError(f"{name} is a string of 1 to {limit} characters")
    return value


def _local_ids(value: Any, name: str) -> list[str]:
    if not isinstance(value, list) or not all(
        isinstance(item, str) and _LOCAL_ID.match(item) for item in value
    ):
        raise ParameterError(f"{name} is a list of local IDs")
    if len(set(value)) != len(value):
        raise ParameterError(f"{name} lists an ID twice")
    return list(value)


@dataclass(frozen=True)
class Parameters:
    """The admin's choices, sealed as the export's ``export-parameters`` object."""

    formats: list[str]
    names: str = "ids"
    """``ids`` or ``pseudonyms``: how patient, study and series folders are named."""
    tasks: list[dict[str, Any]] = field(default_factory=list)
    """The tasks (and labels) the admin selected, for the manifest and the card."""
    statuses: list[str] = field(default_factory=list)
    licence: dict[str, str] | None = None
    card: dict[str, str] = field(default_factory=dict)
    texts: dict[str, str] = field(default_factory=dict)
    """Encrypted manifest texts the admin's client opened, by ``EncryptedText`` ID."""
    snapshot: dict[str, Any] | None = None
    """The dataset snapshot the export packages, as the admin's client verified it."""
    track_frames: bool = False
    """``trackFrames`` (since 1.47.0): shape tables also list tracked shapes on the frames
    between and after their keyframes (§7)."""
    internal: bool = False
    """``internal`` (since 1.82.0): for the project's own work; the manifest says that nobody
    checked its data for what identifies a person."""

    covers: dict[str, Any] | None = None
    """``covers`` (since 1.85.0): whether the pictures' covered parts are blacked out, and the
    count and digest of the covers the admin's client granted (§14)."""

    def labels_of(self, task: str) -> set[str] | None:
        """The labels selected for ``task``; None when every label is."""
        for item in self.tasks:
            if item["task"] == task:
                return set(item["labels"]) if "labels" in item else None
        return None

    def text(self, value: Any) -> str | None:
        """A manifest ``Name`` or ``Text``: plaintext as it is, an ``EncryptedText`` from
        ``texts`` (None when the client did not open it)."""
        if isinstance(value, str):
            return value
        if isinstance(value, dict) and isinstance(value.get("id"), str):
            return self.texts.get(value["id"])
        return None

    @classmethod
    def parse(cls, raw: Any) -> Parameters:
        if not isinstance(raw, dict):
            raise ParameterError("the parameters are a JSON object")
        known = {
            "formats",
            "names",
            "tasks",
            "statuses",
            "licence",
            "card",
            "texts",
            "snapshot",
            "trackFrames",
            "internal",
            "covers",
        }
        if unknown := sorted(set(raw) - known):
            raise ParameterError(f"unknown parameters: {', '.join(unknown)}")
        formats = _local_ids(raw.get("formats"), "formats")
        if not formats:
            raise ParameterError("formats lists at least one format")
        names = raw.get("names", "ids")
        if names not in ("ids", "pseudonyms"):
            raise ParameterError("names is ids or pseudonyms")
        tasks: list[dict[str, Any]] = []
        raw_tasks = raw.get("tasks", [])
        if not isinstance(raw_tasks, list):
            raise ParameterError("tasks is a list")
        for item in raw_tasks:
            if not isinstance(item, dict) or set(item) - {"task", "labels"}:
                raise ParameterError("each task is {task, labels}")
            task: dict[str, Any] = {"task": _local_ids([item.get("task")], "task")[0]}
            if "labels" in item:
                task["labels"] = _local_ids(item["labels"], "labels")
            tasks.append(task)
        statuses = raw.get("statuses", [])
        if not isinstance(statuses, list) or any(s not in _STATUSES for s in statuses):
            raise ParameterError(f"statuses lists some of {', '.join(_STATUSES)}")
        licence = raw.get("licence")
        if licence is not None:
            if not isinstance(licence, dict) or set(licence) - {"name", "spdx", "url"}:
                raise ParameterError("licence is {name, spdx, url}")
            licence = {
                key: _text(licence.get(key), f"licence.{key}", 2000)
                for key in ("name", "spdx", "url")
                if key in licence or key == "name"
            }
        card = raw.get("card", {})
        limits = {"title": 200, "summary": 10_000, "protocol": 200_000, "notes": 200_000}
        if not isinstance(card, dict) or set(card) - set(limits):
            raise ParameterError(f"card holds {', '.join(limits)}")
        card = {key: _text(value, f"card.{key}", limits[key]) for key, value in card.items()}
        texts = raw.get("texts", {})
        if not isinstance(texts, dict) or len(texts) > 20_000:
            raise ParameterError("texts is an object of at most 20,000 texts")
        for key, value in texts.items():
            if not isinstance(key, str) or not _UUID.match(key):
                raise ParameterError("texts are keyed by EncryptedText IDs")
            _text(value, "a text", 20_000)
        snapshot = _snapshot(raw.get("snapshot"))
        track_frames = raw.get("trackFrames", False)
        if not isinstance(track_frames, bool):
            raise ParameterError("trackFrames is a boolean")
        if "internal" in raw and raw["internal"] is not True:
            raise ParameterError("internal is true or absent")
        return cls(
            formats,
            names,
            tasks,
            list(statuses),
            licence,
            card,
            dict(texts),
            snapshot,
            track_frames,
            "internal" in raw,
            _covers(raw.get("covers"), "internal" in raw),
        )


_SNAPSHOT_KEYS = (
    "id",
    "name",
    "created",
    "signer",
    "manifestVersion",
    "consensus",
    "statementSha256",
)
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")


def _snapshot(raw: Any) -> dict[str, Any] | None:
    """The parameters' ``snapshot`` (``ExportSnapshot``), in the schema's key order."""
    if raw is None:
        return None
    if not isinstance(raw, dict) or set(raw) != set(_SNAPSHOT_KEYS):
        raise ParameterError(f"snapshot holds {', '.join(_SNAPSHOT_KEYS)}")
    for key in ("id", "signer"):
        if not isinstance(raw[key], str) or not _UUID.match(raw[key]):
            raise ParameterError(f"snapshot.{key} is a UUID")
    _text(raw["name"], "snapshot.name", 200)
    _text(raw["created"], "snapshot.created", 64)
    version = raw["manifestVersion"]
    if not isinstance(version, int) or isinstance(version, bool) or version < 1:
        raise ParameterError("snapshot.manifestVersion is a positive integer")
    if not isinstance(raw["consensus"], bool):
        raise ParameterError("snapshot.consensus is a boolean")
    if not isinstance(raw["statementSha256"], str) or not _SHA256.match(raw["statementSha256"]):
        raise ParameterError("snapshot.statementSha256 is 64 lowercase hexadecimal digits")
    return {key: raw[key] for key in _SNAPSHOT_KEYS}


def _covers(raw: Any, internal: bool) -> dict[str, Any] | None:
    """The parameters' ``covers`` (``ExportCovers``)."""
    if raw is None:
        return None
    if raw == {"apply": False} and raw["apply"] is False:
        if not internal:
            raise ParameterError("only an internal export leaves covered parts visible")
        return {"apply": False}
    if not isinstance(raw, dict) or set(raw) != {"apply", "count", "sha256"}:
        raise ParameterError("covers is {apply, count, sha256}, or {apply: false}")
    count = raw["count"]
    if raw["apply"] is not True or not isinstance(count, int) or isinstance(count, bool):
        raise ParameterError("covers.apply is true and covers.count an integer")
    if count < 1 or not isinstance(raw["sha256"], str) or not _SHA256.match(raw["sha256"]):
        raise ParameterError("covers states how many there are and their SHA-256")
    return dict(raw)


def safe_segment(text: Any) -> str | None:
    """A path segment made from metadata text, or None when nothing usable is left."""
    if not isinstance(text, str):
        return None
    cleaned = _UNSAFE.sub("_", text).strip(" .")[:_MAX_SEGMENT].strip(" .")
    if not cleaned:
        return None
    if cleaned.lower().endswith(".json"):
        cleaned += "_"
    return cleaned


def _study_name(meta: Mapping[str, Any]) -> str | None:
    for key in ("label", "timepoint", "date"):
        if (name := safe_segment(meta.get(key))) is not None:
            return name
    return None


def _series_name(meta: Mapping[str, Any]) -> str | None:
    for key in ("sequence", "description"):
        if (name := safe_segment(meta.get(key))) is not None:
            return name
    return None


@dataclass
class _Node:
    id: str
    parent: str | None
    wanted: str | None
    name: str = ""


class Names:
    """Folder names of patients, studies and series under ``data/``.

    With ``ids`` every folder is the entity's ID. With ``pseudonyms`` a patient's folder is its
    pseudonym, a study's its label, timepoint or date, a series' its sequence or description,
    each the ID when the metadata has none. Siblings that would share a name get ``_<id>``
    appended, all of them, so the result does not depend on the order entities arrive in."""

    def __init__(self, scheme: str) -> None:
        self.scheme = scheme
        self._nodes: dict[str, _Node] = {}
        self._kinds: dict[str, str] = {}

    def add(self, kind: str, entity_id: str, parent: str | None, meta: Mapping[str, Any]) -> None:
        wanted = None
        if self.scheme == "pseudonyms":
            if kind == "patient":
                wanted = safe_segment(meta.get("pseudonym"))
            elif kind == "study":
                wanted = _study_name(meta)
            else:
                wanted = _series_name(meta)
        self._nodes[entity_id] = _Node(entity_id, parent, wanted)
        self._kinds[entity_id] = kind

    def finish(self) -> None:
        groups: dict[tuple[str, str | None], list[_Node]] = {}
        for node in self._nodes.values():
            groups.setdefault((self._kinds[node.id], node.parent), []).append(node)
        for siblings in groups.values():
            taken = Counter(node.wanted or node.id for node in siblings)
            for node in siblings:
                base = node.wanted or node.id
                node.name = base if taken[base] == 1 or base == node.id else f"{base}_{node.id}"

    def kind(self, entity_id: str) -> str | None:
        return self._kinds.get(entity_id)

    def parent(self, entity_id: str) -> str | None:
        """The parent ID an exported entity names (its parent need not be exported)."""
        node = self._nodes.get(entity_id)
        return node.parent if node is not None else None

    def folder(self, entity_id: str) -> str:
        """``data/<patient>[/<study>[/<series>]]``. An entity whose parent is not exported sits
        under ``data/_unlisted/<the parent's ID>``, as does an unknown entity under its own."""
        node = self._nodes.get(entity_id)
        if node is None:
            return f"data/_unlisted/{entity_id}"
        parts = [node.name]
        while node.parent is not None:
            parent = self._nodes.get(node.parent)
            if parent is None:
                parts += [node.parent, "_unlisted"]
                break
            parts.append(parent.name)
            node = parent
        return "data/" + "/".join(reversed(parts))

    def series_folder(self, series_id: str) -> str:
        return self.folder(series_id)


_ATTACHMENT_SUFFIXES = {
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "application/gzip": ".gz",
    "application/vnd.yggdrasil.agent-replay+gzip": ".json.gz",  # specs/replay/agent-v1.md
    "application/x-tar": ".tar",
    "application/json": ".json",
    "application/xml": ".xml",
    "application/dicom": ".dcm",
    "text/plain": ".txt",
    "text/csv": ".csv",
    "text/markdown": ".md",
    "text/html": ".html",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/tiff": ".tif",
    "image/svg+xml": ".svg",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "video/mp4": ".mp4",
}
"""An attachment's suffix by its media type: a fixed table, so the same inputs give the
same archive whatever the worker's platform knows of media types."""


def asset_suffix(meta: Mapping[str, Any] | None, encoding: str | None = None) -> str:
    """An asset's file suffix: from its metadata, or from the encoding the annotation body that
    references it names (a processor's labelmap has no metadata of its own). An attachment's
    (format ``attachment``) follows its media type."""
    if meta and meta.get("format") == "attachment":
        return _ATTACHMENT_SUFFIXES.get(str(meta.get("mediaType")), ".bin")
    if meta:
        return input_suffix(meta)
    if encoding is not None:
        return _ENCODING_SUFFIXES.get(encoding, ".bin")
    return ".bin"


_WFDB_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")


def wfdb_name(meta: Mapping[str, Any] | None) -> str | None:
    """A WFDB record's file name as its de-identified header names it (``record.hea``,
    ``record.dat``), or ``None`` for any other asset."""
    if not meta or meta.get("format") != "wfdb":
        return None
    signal = meta.get("signal")
    name = signal.get("file") if isinstance(signal, Mapping) else None
    return name if isinstance(name, str) and _WFDB_NAME.fullmatch(name) else None


def asset_references(body: Any) -> dict[str, str | None]:
    """Asset IDs an annotation body references (an ``asset`` member of any object), each with
    the ``encoding`` beside it, if any."""
    found: dict[str, str | None] = {}

    def walk(value: Any) -> None:
        if isinstance(value, dict):
            asset = value.get("asset")
            if isinstance(asset, str):
                encoding = value.get("encoding")
                found[asset] = encoding if isinstance(encoding, str) else None
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    walk(body)
    return found


def _creator(actor: Mapping[str, Any]) -> dict[str, Any]:
    if actor.get("kind") == "processor":
        return {
            "id": f"urn:ygg:processor:{actor.get('id')}",
            "type": "Software",
            "name": actor.get("id"),
            "softwareVersion": actor.get("version"),
        }
    return {"id": f"urn:uuid:{actor.get('id')}", "type": "Person"}


def annotation_document(
    envelope: Mapping[str, Any],
    payload: Mapping[str, Any],
    *,
    target_path: str | None,
    assets: Mapping[str, str],
    signed_by: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """One annotation revision as W3C Web Annotation-shaped JSON (native-v1 §4); ``signed_by``
    is a member's verified annotation signature (YGG1 1.7 §6.5)."""
    annotation_type = str(envelope["type"])
    family = ".".join(annotation_type.split("@")[0].split(".")[:2])
    target = envelope["target"]
    target_out: dict[str, Any] = {
        "id": f"urn:uuid:{target['id']}",
        "kind": target["kind"],
    }
    if target_path is not None:
        target_out["source"] = target_path
    if "selector" in payload:
        target_out["selector"] = payload["selector"]
    document: dict[str, Any] = {
        "@context": "http://www.w3.org/ns/anno.jsonld",
        "id": f"urn:uuid:{envelope['id']}",
        "type": "Annotation",
        "motivation": _MOTIVATIONS.get(family, "describing"),
        "created": envelope["created"],
    }
    if "modified" in envelope:
        document["modified"] = envelope["modified"]
    document.update(
        {
            "creator": _creator(envelope["provenance"]["actor"]),
            "body": {
                "type": "Dataset",
                "format": "application/json",
                "conformsTo": annotation_type,
                "value": payload["body"],
            },
            "target": target_out,
            "task": envelope["task"],
            "status": envelope["status"],
            "revision": envelope["revision"],
            "provenance": envelope["provenance"],
        }
    )
    if consensus := envelope.get("consensus"):
        document["consensus"] = consensus
    if dataset := envelope.get("dataset"):
        # An imported annotation (`ygg annotate`): the dataset's own, brought in by the member
        # the provenance names.
        document["dataset"] = dataset
        if origin := payload.get("origin"):
            # Who made it, when and where: the importer's signed statement (contracts 1.79.0).
            document["origin"] = origin
    if superseded := envelope.get("superseded"):
        # A processor's answer a dataset's import replaced (`ygg annotate --supersede`).
        document["superseded"] = superseded
    if (frame := envelope.get("frame")) is not None:
        document["frame"] = frame
    if envelope.get("reading") == 2:
        document["reading"] = 2
    if archived := envelope.get("archived"):
        document["archived"] = archived
    if assets:
        document["assets"] = [{"id": key, "path": assets[key]} for key in sorted(assets)]
    if signed_by is not None:
        document["signedBy"] = {
            "id": f"urn:uuid:{signed_by['user']}",
            "signature": signed_by["signature"],
        }
    return document


_FORMAT_NAMES = {
    NATIVE: "Yggdrasil Native Export (originals, metadata, annotations, project manifests)",
    "tables-csv": "Tables as CSV (`tables/`)",
    "tables-jsonl": "Tables as JSON Lines (`tables/`)",
    "tables-parquet": "Tables as Parquet (`tables/`)",
    LABELMAPS: "NIfTI labelmaps restricted to the selected labels (`labelmaps/`)",
}


def _term(term: Mapping[str, Any]) -> str:
    line = f"{term['name']} (`{term['id']}`)"
    if code := term.get("code"):
        line += f", {code.get('system')} `{code.get('code')}`"
    if guideline := term.get("guideline"):
        line += f": {guideline}"
    return line


def card_markdown(card: Mapping[str, Any]) -> bytes:
    """``dataset-card.md`` from the card's JSON document: the same facts, for people."""
    counts = card["counts"]
    lines = [f"# {card['title']}", ""]
    if summary := card.get("summary"):
        lines += [summary, ""]
    lines += [
        f"Yggdrasil Native Export `{card['export']}` of project `{card['project']['slug']}` "
        f"({card['project']['title']}), created {card['created']}.",
        "",
        "## Contents",
        "",
        "| Item | Count |",
        "| --- | --- |",
    ]
    for key, label in (
        ("patients", "Patients"),
        ("studies", "Studies"),
        ("series", "Series"),
        ("assets", "Image files"),
        ("annotations", "Annotations"),
        ("derivedAssets", "Annotation files (masks)"),
    ):
        lines.append(f"| {label} | {counts[key]} |")
    lines += ["", "Formats:", ""]
    lines += [f"- `{f}`: {_FORMAT_NAMES.get(f, f)}" for f in card["formats"]]
    names = "pseudonym codes and labels" if card["names"] == "pseudonyms" else "IDs"
    lines += ["", f"Folders under `data/` are named by {names}."]
    if snapshot := card.get("snapshot"):
        applied = (
            "consensus applied: a recorded consensus replaces the readers' annotations it combines"
            if snapshot["consensus"]
            else "every reader's annotation kept"
        )
        lines += [
            "",
            "## Snapshot",
            "",
            f"Dataset snapshot **{snapshot['name']}** (`{snapshot['id']}`), sealed "
            f"{snapshot['created']} by `{snapshot['signer']}` under manifest version "
            f"{snapshot['manifestVersion']}, {applied}. Its annotations are at the revisions the "
            f"snapshot names. Signed statement SHA-256: `{snapshot['statementSha256']}`.",
        ]
    lines += ["", "## Sites", ""]
    lines += [f"- {site['name']}: {site['patients']} patients" for site in card["sites"]] or [
        "- None"
    ]
    lines += ["", "## Modalities", ""]
    lines += [f"- `{m['plugin']}`: {m['series']} series" for m in card["modalities"]] or ["- None"]
    lines += ["", "## De-identification", ""]
    if card["deidentification"]:
        for profile in card["deidentification"]:
            options = ", ".join(profile["options"]) or "no options"
            tool = profile["tool"]
            line = (
                f"- Profile `{profile['profile']['id']}` version {profile['profile']['version']} "
                f"({options}), {tool['name']} {tool['version']}: {profile['series']} series"
            )
            if standard := profile.get("standard"):
                line += f"; {standard['name']} {standard['edition']}"
            lines.append(line)
        flags = card.get("riskFlags") or {}
        if flags:
            lines += ["", "Risk flags the de-identification could not remove:", ""]
            lines += [f"- `{flag}`: {count} series" for flag, count in flags.items()]
        if check := card.get("pixelCheck"):
            lines += [
                "",
                f"Pixels checked by a person before upload: {check['checked']} of "
                f"{check['flagged']} series with risk flags.",
            ]
    else:
        lines.append("- No de-identification receipts among the exported series.")
    protocol = card["annotationProtocol"]
    lines += ["", "## Annotation protocol", ""]
    if protocol["tasks"]:
        for task in protocol["tasks"]:
            line = f"### {task['name']} (`{task['task']}`)"
            lines += [line, ""]
            facts = [f"Type `{task['type']}`"]
            if level := task.get("level"):
                facts.append(f"level {level}")
            if readers := task.get("readers"):
                facts.append(f"{readers} reader{'s' if readers != 1 else ''} per item")
            if task.get("correction"):
                facts.append("a correction stage")
            if unit := task.get("unit"):
                facts.append(f"unit `{unit}`")
            versions = ", ".join(str(v) for v in task["manifestVersions"])
            facts.append(f"manifest versions {versions}")
            lines += ["; ".join(facts) + f". {task['annotations']} annotations.", ""]
            if task.get("options"):
                lines += ["Options:", ""] + [f"- {_term(o)}" for o in task["options"]] + [""]
            if task["labels"]:
                lines += ["Labels:", ""] + [f"- {_term(label)}" for label in task["labels"]]
                lines.append("")
    else:
        lines += ["- No annotations exported.", ""]
    if protocol["statuses"]:
        lines += ["Statuses: " + ", ".join(f"`{s}`" for s in protocol["statuses"]) + ".", ""]
    if text := protocol.get("text"):
        lines += ["### Protocol", "", text, ""]
    excluded = card["excluded"]
    lines += ["## Left out", ""]
    left = []
    if excluded["tasks"]:
        left.append("Tasks not exported: " + ", ".join(f"`{t}`" for t in excluded["tasks"]))
    for item in excluded["labels"]:
        labels = ", ".join(f"`{label}`" for label in item["labels"])
        left.append(f"Labels of `{item['task']}` not selected: {labels}")
    if excluded["statuses"]:
        left.append("Annotations with status " + ", ".join(f"`{s}`" for s in excluded["statuses"]))
    lines += [f"- {item}" for item in left] or ["- Nothing beyond the selection of data."]
    lines += ["", "## Licence", ""]
    licence = card.get("licence")
    if licence:
        line = licence["name"]
        if spdx := licence.get("spdx"):
            line += f" (`{spdx}`)"
        if url := licence.get("url"):
            line += f": <{url}>"
        lines.append(line)
    else:
        lines.append("Not stated.")
    if notes := card.get("notes"):
        lines += ["", "## Notes", "", notes]
    lines += ["", "## How to cite", "", card["citation"]]
    lines += ["", "---", "", card["attribution"], ""]
    return "\n".join(lines).encode("utf-8")


def citation(card: Mapping[str, Any]) -> str:
    """The card's "how to cite" text, ending with the attribution (spec §17)."""
    project = card["project"]
    text = (
        f"{card['title']}. Dataset exported on {str(card['created'])[:10]} from the project "
        f'"{project["title"]}" ({project["slug"]}), export {card["export"]}.'
    )
    licence = card.get("licence")
    if licence:
        text += f" Licence: {licence.get('spdx') or licence['name']}."
    return f"{text} Made with {ATTRIBUTION}."


def modalities(counts: Mapping[str, int]) -> list[dict[str, Any]]:
    return [{"plugin": plugin, "series": counts[plugin]} for plugin in sorted(counts)]


def deid_profiles(receipts: Iterable[tuple[str, int]]) -> list[dict[str, Any]]:
    """The distinct receipts (as canonical JSON, without risk flags) with their series counts."""
    out = []
    for text, count in sorted(receipts):
        receipt = json.loads(text)
        receipt["series"] = count
        out.append(receipt)
    return out
