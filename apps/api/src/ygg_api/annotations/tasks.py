"""Tasks as the published manifests define them.

Annotations name their task as `task@version` (specs/README.md): the task as that manifest
version defines it. Published versions never change, so their parsed documents are cached.
"""

import functools
import json
import uuid
from collections import OrderedDict
from collections.abc import Mapping
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import contracts
from ygg_api.annotations.models import TargetKind
from ygg_api.projects.models import ManifestVersion

type Json = Any

LEVEL_TARGETS: Mapping[str, TargetKind] = {
    "patient": TargetKind.PATIENT,
    "study": TargetKind.STUDY,
    "series": TargetKind.SERIES,
    "asset": TargetKind.ASSET,
    "region": TargetKind.ANNOTATION,
}
"""What one annotation of a task at each level targets."""

COVERS_TASK = "ygg.covers"
"""The reserved task ID of covers (specs/annotation/covers-v1.md, `ygg_api.covers`): a
processor's box output may be bound to it, and no manifest defines a task with it."""
COVERS_REF = f"{COVERS_TASK}@1"
"""The task ref of every cover: the version is the format's, not a manifest's."""
COVERS_TYPE = "ygg.geometry.box@1"

IDENTITY = ("type", "level", "modality", "regionOf")
"""The members that make a task what its annotations are about. A version that changes one of
them for a task in use would orphan its annotations, as removing the task would."""

SEVERAL_PREFIX = "ygg.geometry."
"""Types whose annotations are one shape each (`ygg.geometry.*`): a reader may keep several live
annotations of such a task on one target. Every other type has one per task, target and reader."""


def several(type_ref: str) -> bool:
    """Whether a reader may keep several live annotations of a task of this type on one target."""
    return type_ref.startswith(SEVERAL_PREFIX)


MASK_PREFIX = "ygg.segmentation."
"""Labelmap types: masks, which on videos are one per frame (`framed`)."""

TIMED_SPACE = "media-time"
"""The selector space of modality plugins whose series are videos (`ygg.video`): their frames are
annotated one by one."""


@functools.cache
def _timed_plugins() -> frozenset[str]:
    return frozenset(
        ref
        for ref, descriptor in contracts.modality_descriptors().items()
        if TIMED_SPACE in descriptor.get("coordinateSpaces", [])
    )


def timed_entry(document: Json | None, entry_id: str | None) -> bool:
    """Whether modality entry ``entry_id`` of a manifest shows videos (its built-in plugin places
    annotations in media time)."""
    for entry in (document or {}).get("modalities", []):
        if entry.get("id") == entry_id:
            return entry.get("plugin") in _timed_plugins()
    return False


def framed(document: Json | None, task: Json) -> bool:
    """Whether the annotations of ``task`` (of manifest ``document``) are masks of single video
    frames: a labelmap task on a video entry, each annotation naming its `frame`."""
    return (
        str(task.get("type", "")).startswith(MASK_PREFIX)
        and task.get("level") == "asset"
        and timed_entry(document, task.get("modality"))
    )


def answerable_region(type_ref: str) -> bool:
    """Whether the task panel answers a region-level task of this type as a field: not a
    shape (`ygg.geometry.*`) or a labelmap drawn on a region, which it does not offer."""
    return not several(type_ref) and not type_ref.startswith("ygg.segmentation.")


_CACHE_SIZE = 64
_cache: OrderedDict[tuple[uuid.UUID, int], Json] = OrderedDict()


async def manifest(db: AsyncSession, project_id: uuid.UUID, version: int) -> Json | None:
    """The parsed manifest ``version`` of a project, or None if it was never published.

    Callers must not change the document: it is shared.
    """
    key = (project_id, version)
    if (found := _cache.get(key)) is not None:
        _cache.move_to_end(key)
        return found
    row = await db.get(ManifestVersion, (project_id, version))
    if row is None:
        return None
    document = json.loads(row.document)
    _cache[key] = document
    if len(_cache) > _CACHE_SIZE:
        _cache.popitem(last=False)
    return document


async def manifest_text(db: AsyncSession, project_id: uuid.UUID, version: int) -> str | None:
    """The exact JSON text of manifest ``version`` as published (its UTF-8 bytes are what the
    signed log's ``manifest`` record hashes), or None if it was never published."""
    row = await db.get(ManifestVersion, (project_id, version))
    return None if row is None else row.document.decode("utf-8")


def tasks_of(document: Json | None) -> dict[str, Json]:
    """The tasks of a manifest by ID, in manifest order."""
    if document is None:
        return {}
    return {task["id"]: task for task in document.get("tasks", [])}


def areas_of(document: Json | None) -> frozenset[str]:
    """The tasks of a manifest that say which part of an image another task annotates (`within`,
    since 1.77.0): their submitted shapes are the area to annotate."""
    return frozenset(task["within"] for task in tasks_of(document).values() if "within" in task)


def same_identity(task: Json, other: Json) -> bool:
    return all(task.get(key) == other.get(key) for key in IDENTITY)


def parse_ref(ref: str) -> tuple[str, int]:
    """`tumor-seg@3` → (`tumor-seg`, 3); the pattern was checked already."""
    task_id, _, version = ref.rpartition("@")
    return task_id, int(version)
