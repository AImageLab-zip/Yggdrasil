"""Manifest versions: validated against `specs/manifest/v1`, published as signed log records.

A publication carries the manifest's exact JSON text and the admin's `manifest` record, whose
hash covers the text's UTF-8 bytes (specs/ygg1 §13.3). The server checks, in order:

1. the text is JSON without duplicate members or non-finite numbers;
2. the record continues the log and passes its rules (409 when the head moved);
3. the JSON Schema (errors carry the instance pointer and the failing keyword's schema path);
4. the rules beyond JSON Schema in specs/README.md: unique IDs, references, show-if scope and
   cycles, plugin IDs against the built-in descriptors (a task or form field of a withdrawn
   built-in type only when the previous version had it with that type), bounds and the
   version increment.
   Encrypted text must use an epoch the project has reached.
5. ``orphan_problems``: tasks that annotations use are neither removed nor redefined (the
   options, levels and labels inside encrypted bodies are the clients' to check);
6. the record names this version and the SHA-256 of these bytes.

Any refusal rolls back the whole transaction, the log append included.

``POST …/manifests/check`` runs the checks of 1, 3 and 4, the first version's site, and the
project's pipeline's, on a draft, writing nothing (contracts 1.72.0): what the web app cannot
check itself (duplicate members, the pipeline's steps and registrations) before an admin
publishes. Rule 6 is left to the publication, whose migration the client surveys first.
"""

import hashlib
import json
import math
import uuid
from collections.abc import Iterable, Iterator, Mapping
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, contracts
from ygg_api.annotations import migration as annotation_migration
from ygg_api.annotations import tasks
from ygg_api.annotations.migration import Migration
from ygg_api.annotations.models import Annotation
from ygg_api.annotations.tasks import COVERS_TASK, MASK_PREFIX, TIMED_SPACE
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.db import Session, locked_now
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.projects import log, notices
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.models import LogRecord, ManifestVersion, Project, Site
from ygg_api.schema import ApiModel

MAX_MANIFEST_CHARS = 1_000_000
MAX_ERRORS = 100
ROOT = "/manifest"

type Json = Any


def _pointer(path: Iterable[str | int]) -> str:
    return "".join("/" + str(part).replace("~", "~0").replace("/", "~1") for part in path)


def _problem(path: Iterable[str | int], detail: str, code: str) -> InvalidParam:
    return InvalidParam(pointer=ROOT + _pointer(path), detail=detail, code=code)


# --- Parsing ----------------------------------------------------------------------------------


def _no_duplicates(pairs: list[tuple[str, Json]]) -> dict[str, Json]:
    members: dict[str, Json] = {}
    for key, value in pairs:
        if key in members:
            raise ValueError(f"duplicate member {key!r}")
        members[key] = value
    return members


def _no_constant(name: str) -> Json:
    raise ValueError(f"{name} is not JSON")


def parse(text: str) -> tuple[bytes, Json]:
    """The UTF-8 bytes of ``text`` and the JSON value they hold, or a 422 problem."""
    try:
        data = text.encode("utf-8")
        document = json.loads(text, object_pairs_hook=_no_duplicates, parse_constant=_no_constant)
    except ValueError as error:  # Includes JSONDecodeError and UnicodeEncodeError.
        raise _invalid([_problem([], f"Not a valid JSON document: {error}", "json")]) from None
    return data, document


def _invalid(errors: list[InvalidParam]) -> ProblemError:
    return ProblemError(
        422,
        "manifest-invalid",
        "The manifest does not pass validation.",
        errors=errors[:MAX_ERRORS],
    )


# --- Schema -----------------------------------------------------------------------------------


def schema_problems(document: Json) -> list[InvalidParam]:
    found = contracts.validator(contracts.MANIFEST).iter_errors(document)
    return [
        InvalidParam(
            pointer=ROOT + _pointer(error.absolute_path),
            detail=error.message,
            code=str(error.validator),
            schema_path=_pointer(error.absolute_schema_path),
        )
        for error in sorted(found, key=lambda e: [str(p) for p in e.absolute_path])
    ]


# --- Rules beyond JSON Schema (specs/README.md) ------------------------------------------------

_OPTION_LISTS = ("options", "scale", "labels", "terms")
_REGION_TYPE_PREFIXES = ("ygg.geometry.", "ygg.segmentation.")
_BUILTIN = "ygg."  # The namespace reserved for built-in plugins.


def _unique(items: list[Json], path: list[str | int], what: str) -> Iterator[InvalidParam]:
    seen: set[str] = set()
    for index, item in enumerate(items):
        if item["id"] in seen:
            yield _problem(
                [*path, index, "id"], f"Duplicate {what} ID {item['id']!r}.", "duplicate-id"
            )
        seen.add(item["id"])


def _ids(items: list[Json]) -> set[str]:
    return {item["id"] for item in items}


def _configured(item: Json, path: list[str | int]) -> Iterator[InvalidParam]:
    """Unique option, level and label IDs, and the bounds of a task or form field's config."""
    config = item.get("config", {})
    for key in _OPTION_LISTS:
        if isinstance(config.get(key), list):
            yield from _unique(config[key], [*path, "config", key], key.rstrip("s"))
    if item["type"] == "ygg.classification.multi@1":
        count = len(config["options"])
        low, high = config.get("minSelected", 0), config.get("maxSelected", count)
        if not low <= high <= count:
            yield _problem(
                [*path, "config"],
                f"Needs minSelected ≤ maxSelected ≤ {count} options.",
                "bounds",
            )
    if item["type"] == "ygg.value.number@1" and config.get("minimum", -math.inf) > config.get(
        "maximum", math.inf
    ):
        yield _problem([*path, "config"], "Needs minimum ≤ maximum.", "bounds")


def _condition_refs(
    condition: Json, path: list[str | int]
) -> Iterator[tuple[str, list[str | int]]]:
    if condition["op"] in ("eq", "in"):
        yield condition["ref"], [*path, "ref"]
    elif condition["op"] in ("and", "or"):
        for index, argument in enumerate(condition["args"]):
            yield from _condition_refs(argument, [*path, "args", index])
    else:
        yield from _condition_refs(condition["arg"], [*path, "arg"])


def _show_if(items: list[Json], path: list[str | int], what: str) -> Iterator[InvalidParam]:
    """Show-if refs name another item of the same list, and the conditions form no cycle."""
    known = _ids(items)
    edges: dict[str, set[str]] = {}
    for index, item in enumerate(items):
        if "showIf" not in item:
            continue
        for ref, ref_path in _condition_refs(item["showIf"], [*path, index, "showIf"]):
            if ref == item["id"]:
                yield _problem(ref_path, f"A {what} cannot depend on itself.", "show-if-self")
            elif ref not in known:
                yield _problem(ref_path, f"No {what} {ref!r}.", "unknown-ref")
            else:
                edges.setdefault(item["id"], set()).add(ref)
    for index, item in enumerate(items):
        if _reaches(edges, item["id"], item["id"]):
            yield _problem(
                [*path, index, "showIf"], "Show-if conditions form a cycle.", "show-if-cycle"
            )


def _reaches(edges: Mapping[str, set[str]], start: str, target: str) -> bool:
    stack, seen = list(edges.get(start, ())), set()
    while stack:
        node = stack.pop()
        if node == target:
            return True
        if node not in seen:
            seen.add(node)
            stack.extend(edges.get(node, ()))
    return False


def withdrawn_kept(previous: Json | None) -> set[tuple[str, str, str]]:
    """The (list, ID, type) of every task and clinical form field of the ``previous`` published
    version. A built-in type withdrawn since stays valid for exactly these (rule 3): a new version
    may keep such a task or field with its type, never add one."""
    if not previous:
        return set()
    form = previous.get("structure", {}).get("clinicalForm", [])
    return {
        (where, item["id"], item["type"])
        for where, items in (("tasks", previous.get("tasks", [])), ("form", form))
        for item in items
    }


_TARGET_LEVELS = frozenset({"series", "asset"})
_ALL_LEVELS = frozenset({"patient", "study", "series", "asset", "region"})
_LEVELS: tuple[tuple[str, frozenset[str]], ...] = (
    ("ygg.geometry.", _TARGET_LEVELS),
    (MASK_PREFIX, _TARGET_LEVELS),
    ("ygg.temporal.", _TARGET_LEVELS),
    ("ygg.signal.", frozenset({"series"})),
    ("ygg.attachment.", _ALL_LEVELS - {"region"}),
)
"""The levels of the built-in types that do not take every one (the plugins' ``levels``)."""


def annotatable_levels(type_ref: str, descriptor: Json | None) -> frozenset[str]:
    """The levels a task of a built-in type can be annotated at on series of a modality
    ``descriptor``: a mask of a whole series needs a volume's voxels; on 2D images, ultrasound
    and videos masks lie on one image or frame. The clients' copy is ``annotatableLevels``
    (``packages/plugin-api/src/task-levels.ts``)."""
    levels = next((taken for prefix, taken in _LEVELS if type_ref.startswith(prefix)), _ALL_LEVELS)
    if (
        descriptor is not None
        and type_ref.startswith(MASK_PREFIX)
        and "voxel" not in descriptor.get("coordinateSpaces", [])
    ):
        return levels - {"series"}
    return levels


def area_levels(descriptor: Json | None) -> frozenset[str]:
    """The levels at which a drawing task on series of a modality ``descriptor`` may be limited to
    an area drawn on the image (`within`, since 1.77.0): a 2D image, one at a time, or a slide;
    none on volumes, videos, ultrasound and meshes. The clients' copy is ``areaLevels``
    (``packages/plugin-api/src/task-levels.ts``)."""
    spaces = (descriptor or {}).get("coordinateSpaces", [])
    if TIMED_SPACE in spaces:
        return frozenset()
    if "slide" in spaces:
        return frozenset({"series", "asset"})
    return frozenset({"asset"}) if "pixel" in spaces else frozenset()


def _plugin_ids(
    modalities: list[Json], tasks: list[Json], form: list[Json], previous: Json | None = None
) -> Iterator[InvalidParam]:
    """Rule 3: IDs a modality entry picks come from its descriptor, and the types of series-,
    asset- and region-level tasks are among the descriptor's `annotationTypes`. Refs in the
    reserved `ygg` namespace must name built-in plugins; other plugins are left to their authors.
    A task or form field the ``previous`` version already had with the same type keeps a type
    withdrawn since (grandfathered); a new one is refused.
    """
    descriptors = contracts.modality_descriptors()
    by_entry: dict[str, Json] = {}
    for index, entry in enumerate(modalities):
        path: list[str | int] = ["modalities", index]
        plugin = entry["plugin"]
        if not plugin.startswith(_BUILTIN):
            continue
        descriptor = descriptors.get(plugin)
        if descriptor is None:
            yield _problem([*path, "plugin"], f"No built-in plugin {plugin}.", "unknown-plugin")
            continue
        by_entry.setdefault(entry["id"], descriptor)
        deid = descriptor.get("deid", {})
        picks: list[tuple[list[str | int], str, list[str], str]] = [
            ([*path, "formats", i], value, [f["id"] for f in descriptor["formats"]], "format")
            for i, value in enumerate(entry.get("formats", []))
        ]
        if "deid" in entry:
            profile = entry["deid"]["profile"]
            picks.append(([*path, "deid", "profile"], profile, deid.get("profiles", []), "profile"))
            picks += [
                ([*path, "deid", "options", i], value, deid.get("options", []), "option")
                for i, value in enumerate(entry["deid"].get("options", []))
            ]
        for key, what in (("layout", "layout"), ("hangingProtocol", "hanging protocol")):
            if key in entry:
                choices = descriptor.get(key + "s", [])
                picks.append(([*path, key], entry[key], choices, what))
        for pick_path, value, choices, what in picks:
            if value not in choices:
                yield _problem(pick_path, f"{plugin} has no {what} {value!r}.", "plugin-id")

    by_id = {task["id"]: task for task in tasks}
    kept = withdrawn_kept(previous)
    lists = (("tasks", ["tasks"], tasks), ("form", ["structure", "clinicalForm"], form))
    for where, list_path, items in lists:
        for index, item in enumerate(items):
            path = [*list_path, index, "type"]
            ref = item["type"]
            if not ref.startswith(_BUILTIN):
                continue
            if not contracts.builtin_annotation_type(ref):
                if (where, item["id"], ref) not in kept:
                    yield _problem(path, f"No built-in annotation type {ref}.", "unknown-plugin")
                continue
            level = item.get("level")
            if level is None:  # Form fields fit every modality.
                continue
            # Patient and study levels fit every modality.
            entry_id: str = ""
            if level in ("series", "asset"):
                entry_id = item["modality"]
            elif level == "region":
                entry_id = by_id.get(item["regionOf"], {}).get("modality", "")
            descriptor = by_entry.get(entry_id)
            if descriptor is not None and ref not in descriptor["annotationTypes"]:
                yield _problem(path, f"{descriptor['id']} viewers cannot use {ref}.", "plugin-id")
                continue
            if "within" in item and level not in area_levels(descriptor):
                yield _problem(
                    [*list_path, index, "within"],
                    "Only tasks on 2D images (at the asset level) and slides can be limited to an "
                    "area.",
                    "area-unsupported",
                )
            levels = annotatable_levels(ref, descriptor)
            if level in levels:
                continue
            level_path: list[str | int] = [*list_path, index, "level"]
            if level in annotatable_levels(ref, None) and TIMED_SPACE in (descriptor or {}).get(
                "coordinateSpaces", []
            ):
                # Masks of videos lie on one frame of the video asset.
                yield _problem(
                    level_path,
                    "Masks of videos are painted on their frames: use the asset level.",
                    "video-mask-level",
                )
            else:
                taken = " or ".join(sorted(levels))
                yield _problem(
                    level_path,
                    f"{ref} cannot be annotated at the {level} level here: use {taken}.",
                    "task-level",
                )


def _encrypted_epochs(value: Json, path: list[str | int]) -> Iterator[tuple[int, list[str | int]]]:
    if isinstance(value, dict):
        if set(value) == {"enc", "id", "epoch"}:
            yield value["epoch"], path
            return
        for key, item in value.items():
            yield from _encrypted_epochs(item, [*path, key])
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from _encrypted_epochs(item, [*path, index])


def _confidence_problems(
    task: Json, index: int, by_id: dict[str, Json], tasks: list[Json]
) -> list[InvalidParam]:
    """A confidence task (`confidenceOf`, since 1.38.0) names another task that asks for no
    confidence itself, and is the only one to name it; it has that task's level, modality entry
    and `regionOf`, or, for a geometry task, is the region-level task of its shapes."""
    path: list[str | int] = ["tasks", index, "confidenceOf"]
    of = task["confidenceOf"]
    named = by_id.get(of)
    if named is None or named is task or "confidenceOf" in named:
        detail = "confidenceOf must name another task, not a confidence task."
        return [_problem(path, detail, "unknown-ref")]
    first = next(i for i, other in enumerate(tasks) if other.get("confidenceOf") == of)
    if first != index:
        detail = "Another task already asks the confidence in this task."
        return [_problem(path, detail, "unknown-ref")]
    if named["type"].startswith("ygg.geometry."):
        fits = task["level"] == "region" and task.get("regionOf") == of
    else:
        fits = all(task.get(key) == named.get(key) for key in ("level", "modality", "regionOf"))
    if fits:
        return []
    return [_problem(path, "A confidence task is bound like the task it rates.", "unknown-ref")]


_AREA_TYPES = ("ygg.geometry.box@1", "ygg.geometry.polygon@1")


def _area_problems(task: Json, index: int, by_id: dict[str, Json]) -> list[InvalidParam]:
    """The area to annotate (`within`, since 1.77.0) is drawn in another box or polygon task on
    the same images (the same level and modality entry), which has no area itself and whose
    shapes the annotators see (no `knownAnswers`, which hides an admin's)."""
    area = by_id.get(task["within"])
    if (
        area is not None
        and area is not task
        and area["type"] in _AREA_TYPES
        and "within" not in area
        and area.get("knownAnswers") is not True
        and all(area.get(key) == task.get(key) for key in ("level", "modality"))
    ):
        return []
    detail = (
        "within must name a box or polygon task of the same level and modality entry, without an "
        "area or known answers of its own."
    )
    return [_problem(["tasks", index, "within"], detail, "unknown-ref")]


def rule_problems(
    document: Json, *, latest_version: int, epoch: int, previous: Json | None = None
) -> list[InvalidParam]:
    """The manifest rules of specs/README.md for a schema-valid ``document``; ``previous`` is
    the latest published version, if any (rule 3 keeps its tasks of withdrawn types)."""
    problems: list[InvalidParam] = []
    add = problems.extend
    modalities: list[Json] = document["modalities"]
    tasks: list[Json] = document["tasks"]
    structure: Json = document.get("structure", {})
    timepoints: list[Json] = structure.get("timepoints", [])
    form: list[Json] = structure.get("clinicalForm", [])
    processors: list[Json] = document.get("processors", [])

    # 5. Versions.
    if document["manifestVersion"] != latest_version + 1:
        add([_problem(["manifestVersion"], f"Expected version {latest_version + 1}.", "version")])

    # 1. Unique IDs.
    add(_unique(modalities, ["modalities"], "modality entry"))
    for index, modality in enumerate(modalities):
        add(_unique(modality.get("sequences", []), ["modalities", index, "sequences"], "sequence"))
    add(_unique(timepoints, ["structure", "timepoints"], "timepoint"))
    add(_unique(tasks, ["tasks"], "task"))
    add(
        _problem(["tasks", index, "id"], f"{COVERS_TASK} is not a task's ID.", "reserved-id")
        for index, task in enumerate(tasks)
        if task["id"] == COVERS_TASK
    )
    add(_unique(form, ["structure", "clinicalForm"], "form field"))
    add(_unique(processors, ["processors"], "processor entry"))
    for index, task in enumerate(tasks):
        add(_configured(task, ["tasks", index]))
    for index, field in enumerate(form):
        add(_configured(field, ["structure", "clinicalForm", index]))

    # 2. References.
    sequences = {m["id"]: _ids(m.get("sequences", [])) for m in modalities}
    by_id = {task["id"]: task for task in tasks}
    for index, task in enumerate(tasks):
        if "modality" in task and task["modality"] not in sequences:
            add([_problem(["tasks", index, "modality"], "No such modality entry.", "unknown-ref")])
        if "regionOf" in task:
            target = by_id.get(task["regionOf"])
            if (
                target is None
                or target["level"] not in ("series", "asset")
                or (
                    target["type"].startswith("ygg.")
                    and not target["type"].startswith(_REGION_TYPE_PREFIXES)
                )
            ):
                add(
                    [
                        _problem(
                            ["tasks", index, "regionOf"],
                            "regionOf must name a series- or asset-level geometry or "
                            "segmentation task.",
                            "unknown-ref",
                        )
                    ]
                )
        if "confidenceOf" in task:
            add(_confidence_problems(task, index, by_id, tasks))
        if "within" in task:
            add(_area_problems(task, index, by_id))
        # Required labels are labels of the task: a labelmap's (1.51.0), a geometry type's (1.67.0).
        config = task.get("config", {})
        required_type = task["type"] == "ygg.segmentation.labelmap@1" or task["type"].startswith(
            "ygg.geometry."
        )
        if required_type and "requiredLabels" in config:
            labels = _ids(config.get("labels", []))
            for r_index, label in enumerate(config["requiredLabels"]):
                if label not in labels:
                    pointer: list[str | int] = ["tasks", index, "config", "requiredLabels", r_index]
                    add([_problem(pointer, f"No label {label!r} in this task.", "unknown-ref")])
    timepoint_ids = _ids(timepoints)
    for index, required in enumerate(structure.get("requiredSeries", [])):
        path: list[str | int] = ["structure", "requiredSeries", index]
        entry = sequences.get(required["modality"])
        if entry is None:
            add([_problem([*path, "modality"], "No such modality entry.", "unknown-ref")])
        elif "sequence" in required and required["sequence"] not in entry:
            add([_problem([*path, "sequence"], "No such sequence in that entry.", "unknown-ref")])
        for t_index, timepoint in enumerate(required.get("timepoints", [])):
            if timepoint not in timepoint_ids:
                add([_problem([*path, "timepoints", t_index], "No such timepoint.", "unknown-ref")])
    for index, processor in enumerate(processors):
        for o_index, output in enumerate(processor.get("outputs", [])):
            if "task" in output and output["task"] not in {*by_id, COVERS_TASK}:
                path = ["processors", index, "outputs", o_index, "task"]
                add([_problem(path, "No such task.", "unknown-ref")])
            # A series output names the modality entry of its derived series (1.28.0).
            if "modality" in output and output["modality"] not in sequences:
                path = ["processors", index, "outputs", o_index, "modality"]
                add([_problem(path, "No such modality entry.", "unknown-ref")])
        # An input binding names the task whose annotations the input reads (1.34.0).
        for i_index, binding in enumerate(processor.get("inputs", [])):
            if binding["task"] not in by_id:
                path = ["processors", index, "inputs", i_index, "task"]
                add([_problem(path, "No such task.", "unknown-ref")])
    for task_id in document.get("guides", {}).get("tasks", {}):
        if task_id not in by_id:
            add([_problem(["guides", "tasks", task_id], "No such task.", "unknown-ref")])
    add(_show_if(tasks, ["tasks"], "task"))
    add(_show_if(form, ["structure", "clinicalForm"], "form field"))

    # 3. Plugin IDs.
    add(_plugin_ids(modalities, tasks, form, previous))

    # Encrypted text needs a key the project has.
    for used, path in _encrypted_epochs(document, []):
        if used > epoch:
            add(
                [_problem([*path, "epoch"], f"The project is at epoch {epoch}.", "encrypted-epoch")]
            )
    return problems


async def _pipeline_problems(
    db: AsyncSession, project: Project, document: Json
) -> list[InvalidParam]:
    """What the project's pipeline needs of a schema-valid ``document`` (contracts 1.63.0)."""
    # Imported here: the pipeline module reads manifests through ``tasks``.
    from ygg_api.processors import pipeline

    steps = await pipeline.steps(db, project)
    bound = pipeline.manifest_problems(project, steps, document)
    # What the steps name first; then what the processors write under their own label IDs.
    return bound or await pipeline.manifest_registration_problems(db, project, steps, document)


async def _previous(db: AsyncSession, project: Project) -> Json | None:
    """The latest published version's document, if any."""
    if not project.manifest_version:
        return None
    stored = await db.get_one(ManifestVersion, (project.id, project.manifest_version))
    return json.loads(stored.document)


async def _has_site(db: AsyncSession, project: Project) -> bool:
    count = await db.scalar(
        select(func.count()).select_from(Site).where(Site.project_id == project.id)
    )
    return bool(count)


async def orphan_problems(
    db: AsyncSession, project: Project, previous: Json | None, document: Json
) -> list[InvalidParam]:
    """Rule 6 as far as the server can see: a task that live annotations use may not be removed,
    nor change its type, level, modality entry or `regionOf`, between ``previous`` and
    ``document``.

    Options, levels and labels are used inside annotation bodies, which are encrypted: clients
    check those before publishing.
    """
    if previous is None:
        return []
    before = tasks.tasks_of(previous)
    after = {task["id"]: (index, task) for index, task in enumerate(document["tasks"])}
    changed = [
        task_id
        for task_id, task in before.items()
        if task_id not in after or not tasks.same_identity(task, after[task_id][1])
    ]
    if not changed:
        return []
    used: dict[str, int] = {
        task_id: count
        for task_id, count in await db.execute(
            select(Annotation.task_id, func.count())
            .where(
                Annotation.project_id == project.id,
                Annotation.task_id.in_(changed),
                Annotation.deleted_at.is_(None),
            )
            .group_by(Annotation.task_id)
        )
    }
    problems: list[InvalidParam] = []
    for task_id in changed:
        if not (count := used.get(task_id)):
            continue
        uses = f"{count} annotation{'s' if count > 1 else ''} use task {task_id!r}"
        if task_id not in after:
            problems.append(_problem(["tasks"], f"{uses}; it cannot be removed.", "orphan"))
            continue
        index, task = after[task_id]
        for key in tasks.IDENTITY:
            if task.get(key) != before[task_id].get(key):
                path: list[str | int] = ["tasks", index, key] if key in task else ["tasks", index]
                problems.append(_problem(path, f"{uses}; its {key} cannot change.", "orphan"))
    return problems


# --- Routes -----------------------------------------------------------------------------------


class PublishManifest(ApiModel):
    manifest: Annotated[str, Field(min_length=2, max_length=MAX_MANIFEST_CHARS)]
    """The manifest as exact JSON text. The server stores and serves its UTF-8 bytes, which
    `record` hashes."""
    record: log.SignedRecord
    """The admin's `manifest` record for this version."""
    migration: Migration | None = None
    """Annotations and patients' answers this version archives or migrates, applied in
    the same transaction: what it removes or redefines may then be in use before."""
    note: Annotated[str | None, Field(max_length=notices.MAX_NOTE)] = None
    """For version 2 or later: the admin's note to the members, quoted in the email that
    tells them of the new version (plaintext, in the email job only; not kept with the manifest)."""


class CheckManifest(ApiModel):
    manifest: Annotated[str, Field(min_length=2, max_length=MAX_MANIFEST_CHARS)]
    """The draft as the exact JSON text the client would publish."""


class ManifestCheck(ApiModel):
    problems: list[InvalidParam]
    """What publishing this text now would refuse, pointers rooted at `/manifest`; empty when
    nothing (but a race, or annotations a migration must first archive) stands in the way."""


class ManifestInfo(ApiModel):
    version: int
    sha256: str
    """Lowercase hex SHA-256 of the manifest's UTF-8 bytes."""
    log_seq: int
    """The `manifest` record publishing it."""
    signer: uuid.UUID
    created_at: datetime


class Manifest(ManifestInfo):
    manifest: str
    """The exact JSON text."""


def _info(row: ManifestVersion, signer: uuid.UUID) -> ManifestInfo:
    return ManifestInfo(
        version=row.version,
        sha256=row.sha256.hex(),
        log_seq=row.log_seq,
        signer=signer,
        created_at=row.created_at,
    )


def _versions(project_id: uuid.UUID) -> Any:
    return (
        select(ManifestVersion, LogRecord.signer_id)
        .join(
            LogRecord,
            (LogRecord.project_id == ManifestVersion.project_id)
            & (LogRecord.seq == ManifestVersion.log_seq),
        )
        .where(ManifestVersion.project_id == project_id)
    )


def voice_tasks(document: Json | None) -> set[str]:
    """The tasks that keep readers' voices: free-text tasks whose dictations keep their audio
    (`voice` `transcript-and-audio`). Voices are personal data, so a change is audited."""
    if not document:
        return set()
    return {
        str(task.get("id"))
        for task in document.get("tasks", [])
        if isinstance(task, dict)
        and str(task.get("type", "")).startswith("ygg.value.text@")
        and isinstance(task.get("config"), dict)
        and task["config"].get("voice") == "transcript-and-audio"
    }


router = APIRouter(prefix="/projects/{project_id}/manifests", tags=["projects"])


@router.get("")
async def list_manifests(
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ, visitors=True)],
    db: Session,
) -> list[ManifestInfo]:
    """Published manifest versions, oldest first."""
    rows = await db.execute(_versions(access.project.id).order_by(ManifestVersion.version))
    return [_info(row, signer) for row, signer in rows]


@router.get("/{version}")
async def get_manifest(
    version: int,
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ, visitors=True)],
    db: Session,
) -> Manifest:
    """One manifest version with its exact text."""
    found = (
        await db.execute(_versions(access.project.id).where(ManifestVersion.version == version))
    ).one_or_none()
    if found is None:
        raise ProblemError(404, "not-found", "No such manifest version.")
    row, signer = found
    return Manifest(**_info(row, signer).model_dump(), manifest=row.document.decode("utf-8"))


SITE_REQUIRED = "Add at least one site before publishing the first manifest."


@router.post("/check")
async def check_manifest(
    body: CheckManifest,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT)],
    db: Session,
) -> ManifestCheck:
    """The publication's checks on a draft, writing nothing: the JSON text (duplicate members
    included), the schema, the rules beyond it against the latest version, the first version's
    site, and what the project's pipeline needs. Not checked: the signed record and the log's
    head (a race), and annotations that use what the draft removes (rule 6), which the client
    surveys and migrates when it publishes."""
    project = access.project
    try:
        _, document = parse(body.manifest)
    except ProblemError as refused:
        return ManifestCheck(problems=refused.errors or [])
    if problems := schema_problems(document):
        return ManifestCheck(problems=problems[:MAX_ERRORS])
    problems = []
    if not project.manifest_version and not await _has_site(db, project):
        problems.append(InvalidParam(pointer=ROOT, detail=SITE_REQUIRED, code="site-required"))
    previous = await _previous(db, project)
    problems += rule_problems(
        document,
        latest_version=project.manifest_version or 0,
        epoch=project.epoch,
        previous=previous,
    )
    problems += await _pipeline_problems(db, project, document)
    return ManifestCheck(problems=problems[:MAX_ERRORS])


@router.post("", status_code=201)
async def publish_manifest(
    body: PublishManifest,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> ManifestInfo:
    """Publish the next manifest version with its signed `manifest` record."""
    project = access.project
    data, document = parse(body.manifest)
    record = log.decode(body.record, project, auth.user)
    if record.type != "manifest":
        raise ProblemError(422, "record-rejected", "Expected a manifest record.")
    # The head first: a stale client learns to re-read before anything else. Every refusal
    # below rolls the append back with the transaction.
    await log.append(db, project, body.record, record)

    if problems := schema_problems(document):
        raise _invalid(problems)
    latest = project.manifest_version or 0
    if not latest and not await _has_site(db, project):
        # Every upload names a site (spec §11): a project without one could never take data.
        raise ProblemError(409, "site-required", SITE_REQUIRED)
    previous = await _previous(db, project)
    problems = rule_problems(
        document, latest_version=latest, epoch=project.epoch, previous=previous
    )
    migration = body.migration or Migration()
    if migration.surveyed is not None:
        # Before anything is archived or migrated: the survey must still hold.
        await annotation_migration.check_survey(db, project, migration.surveyed)
    if migration.archive or migration.revisions or migration.patients:
        if not latest:
            raise ProblemError(
                422, "migration-unexpected", "Only a later manifest version migrates annotations."
            )
        if problems:
            raise _invalid(problems)
        await annotation_migration.archive(
            db,
            project,
            migration,
            version=document["manifestVersion"],
            at=await locked_now(db),
            actor=auth.user.id,
        )
    problems += await orphan_problems(db, project, previous, document)
    problems += await _pipeline_problems(db, project, document)
    if problems:
        raise _invalid(problems)
    digest = hashlib.sha256(data).digest()
    if record.int_field("version") != document["manifestVersion"]:
        raise ProblemError(422, "record-rejected", "The record names another manifest version.")
    if record.bytes_field("sha256") != digest:
        raise ProblemError(422, "record-rejected", "The record hashes other manifest bytes.")

    row = ManifestVersion(
        project_id=project.id,
        version=document["manifestVersion"],
        document=data,
        sha256=digest,
        log_seq=record.seq,
    )
    db.add(row)
    project.manifest_version = row.version
    if migration.revisions or migration.patients:
        await db.flush()
        await annotation_migration.migrate(
            db, project, migration, version=row.version, document=document, actor=auth.user.id
        )
    await audit.append(
        db,
        audit.AuditAction.MANIFEST_PUBLISH,
        actor_id=auth.user.id,
        object_id=project.id,
        project_id=project.id,
    )
    if latest:
        # A later version changes what members work with: they are told, with the admin's note.
        note = (body.note or "").strip() or None
        await notices.notify_members(
            db, project, version=row.version, note=note, except_id=auth.user.id
        )
    if voice_tasks(document) != voice_tasks(previous):
        await audit.append(
            db,
            audit.AuditAction.MANIFEST_VOICE_AUDIO,
            actor_id=auth.user.id,
            object_id=project.id,
            project_id=project.id,
        )
    await db.commit()
    await db.refresh(row)
    return _info(row, auth.user.id)
