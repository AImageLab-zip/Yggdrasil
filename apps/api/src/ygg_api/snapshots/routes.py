"""Dataset snapshots as project admins make, list, compare and delete them (spec §14,
architecture §33).

A snapshot freezes a dataset release: the exact objects of the project and the revision of each
annotation it holds, chosen by the admin's client (from its verified index and opened payloads,
with consensus applied when the admin asks), so that an export of it can be made again, the
same, however the annotations change. Making one is staged, like an export, since a large project
holds millions of objects:

1. ``POST …/snapshots`` makes a draft: the ID the client chose, the manifest version it was made
   under (the current one), whether consensus was applied, and its name and notes sealed as a
   `project-text` small object whose ID is the snapshot's.
2. ``POST …/snapshots/{id}/entries`` adds up to 10,000 objects per request: each a live object of
   the project of the stated kind (annotations: kept ones, at their current revision), with the
   annotation's status recorded as it is now.
3. ``POST …/snapshots/{id}:seal`` takes the statement the admin signed (YGG1 1.6 §6.4) over the
   entries the server holds; the server checks it against the signed log (an admin's, the
   caller's, naming exactly these entries), that every derived asset an annotation revision
   references is an entry, and that the manifest has not changed since the draft. From then on
   the snapshot is fixed. A draft not sealed within a day is deleted (`exports.expiry`).

Every route needs `data.export` (admins only): a snapshot is what an export packages. The server
never decrypts; the admin's client verifies the statement again before it shows, compares or
exports a snapshot.
"""

import uuid
from collections import Counter, defaultdict
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Query, Response
from pydantic import Field
from sqlalchemy import delete, insert, select, text, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations.models import (
    Annotation,
    AnnotationRevision,
    RevisionStatus,
    current_status,
)
from ygg_api.annotations.routes import AnnotationOut, annotation_out
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.exports.models import ExportInputKind
from ygg_api.exports.routes import locate
from ygg_api.projects import epochs, log
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.schema import UUID7, ApiModel, EncryptedText, SignedStatement
from ygg_api.snapshots.models import Snapshot, SnapshotEntry, SnapshotEntryKind
from yggdrasil_processor import crypto

MAX_ENTRIES_PER_REQUEST = 10_000
MAX_ERRORS = 100


class SnapshotCreateRequest(ApiModel):
    id: UUID7
    """The snapshot's ID, chosen by the admin's client: its statement and notes are bound to it."""
    manifest_version: Annotated[int, Field(ge=1)]
    """The manifest version the snapshot is made under: the project's current one."""
    consensus: bool
    """Whether a recorded consensus replaced, on its task and target, the readers' annotations it
    combines (and, since corrections, a correction those it corrects)."""
    notes: EncryptedText
    """The name and notes (JSON `{"name", "notes"}`) as a `project-text` small object whose `id` is
    the snapshot's, at the current epoch."""


class SnapshotEntryIn(ApiModel):
    kind: SnapshotEntryKind
    id: uuid.UUID
    revision: Annotated[int, Field(ge=1)] | None = None
    """For annotations (required): the current revision."""


class SnapshotEntriesRequest(ApiModel):
    entries: Annotated[
        list[SnapshotEntryIn], Field(min_length=1, max_length=MAX_ENTRIES_PER_REQUEST)
    ]


class SnapshotEntriesResponse(ApiModel):
    added: int
    """Objects this request added (those already held are not counted again)."""
    total: int
    """Objects in the snapshot now."""


class SnapshotSealRequest(ApiModel):
    statement: SignedStatement
    """The snapshot statement the caller signed (YGG1 1.6 §6.4) over the entries the draft holds,
    its manifest version, consensus flag and notes."""


class SnapshotCounts(ApiModel):
    patient: int = 0
    study: int = 0
    series: int = 0
    asset: int = 0
    annotation: int = 0


class SnapshotOut(ApiModel):
    id: uuid.UUID
    created_by: uuid.UUID
    created: datetime
    sealed: datetime | None
    """When it was sealed; null for a draft."""
    manifest_version: int
    consensus: bool
    notes: EncryptedText
    entries: int
    counts: SnapshotCounts
    """Entries per kind (fixed once sealed)."""
    statement: SignedStatement | None
    """The statement its admin signed; null for a draft."""

    @classmethod
    def of(cls, row: Snapshot) -> SnapshotOut:
        return cls(
            id=row.id,
            created_by=row.created_by,
            created=row.created_at.astimezone(UTC),
            sealed=row.sealed_at.astimezone(UTC) if row.sealed_at else None,
            manifest_version=row.manifest_version,
            consensus=row.consensus,
            notes=EncryptedText.model_validate(row.notes),
            entries=row.entries,
            counts=SnapshotCounts.model_validate(row.counts or {}),
            statement=None
            if row.statement is None or row.statement_signature is None
            else SignedStatement(statement=row.statement, signature=row.statement_signature),
        )


class SnapshotPage(ApiModel):
    items: list[SnapshotOut]
    next: str | None
    """Pass as `after` for the next page (older snapshots); null on the last."""


class SnapshotEntryOut(ApiModel):
    kind: SnapshotEntryKind
    id: uuid.UUID
    revision: int | None
    """The annotation's revision (annotations only)."""
    status: RevisionStatus | None
    """The annotation's status when the snapshot was made (annotations only); `accepted` and
    `rejected` only in snapshots made while annotations were reviewed."""
    task: str | None
    """The annotation's task ID, while the annotation is not purged (annotations only)."""


class SnapshotEntryPage(ApiModel):
    items: list[SnapshotEntryOut]
    next: str | None
    """Pass as `after` for the next page; null on the last."""


class SnapshotAnnotationPage(ApiModel):
    items: list[AnnotationOut]
    """The snapshot's annotations at its revisions, with the status each had then (`accepted` and
    `rejected`, of snapshots made while annotations were reviewed, read as `submitted`). Tombstones
    (deleted since) are included while they are kept; purged ones are left out."""
    next: str | None


def _problem(
    status: int, slug: str, detail: str, pointers: list[str] | None = None
) -> ProblemError:
    errors = [
        InvalidParam(pointer=pointer, detail=detail, code=slug)
        for pointer in (pointers or [])[:MAX_ERRORS]
    ]
    return ProblemError(status, slug, detail, errors=errors or None)


async def snapshot_of(
    db: AsyncSession, project_id: uuid.UUID, snapshot_id: uuid.UUID, *, lock: bool = False
) -> Snapshot:
    query = select(Snapshot).where(Snapshot.id == snapshot_id, Snapshot.project_id == project_id)
    row = await db.scalar(query.with_for_update() if lock else query)
    if row is None:
        raise ProblemError(404, "not-found", "No such snapshot.")
    return row


def _current_manifest(access: ProjectAccess, version: int) -> None:
    if access.project.manifest_version != version:
        raise _problem(
            409,
            "manifest-changed",
            f"Make the snapshot under the current manifest version, "
            f"{access.project.manifest_version}.",
            ["/body/manifestVersion"],
        )


router = APIRouter(prefix="/projects/{project_id}/snapshots", tags=["snapshots"])


@router.post("", status_code=201)
async def create_snapshot(
    body: SnapshotCreateRequest,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> SnapshotOut:
    """Make a draft snapshot, to be filled with entries and sealed."""
    _current_manifest(access, body.manifest_version)
    if body.notes.id != body.id:
        raise _problem(
            422,
            "invalid-notes",
            "The notes are a small object whose ID is the snapshot's.",
            ["/body/notes/id"],
        )
    epochs.check_current(access.project, body.notes.epoch)
    if await db.get(Snapshot, body.id) is not None:
        raise ProblemError(409, "id-taken", "Another snapshot uses this ID.")
    row = Snapshot(
        id=body.id,
        project_id=access.project.id,
        created_by=auth.user.id,
        manifest_version=body.manifest_version,
        consensus=body.consensus,
        notes=body.notes.model_dump(mode="json"),
        entries=0,
        counts={},
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return SnapshotOut.of(row)


@router.post("/{snapshot_id}/entries")
async def add_entries(
    snapshot_id: uuid.UUID,
    body: SnapshotEntriesRequest,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    db: Session,
) -> SnapshotEntriesResponse:
    """Add objects to a draft snapshot (at most 10,000 per request)."""
    snapshot = await snapshot_of(db, access.project.id, snapshot_id, lock=True)
    if snapshot.sealed_at is not None:
        raise ProblemError(409, "snapshot-sealed", "A sealed snapshot is fixed.")
    entries = body.entries
    seen: dict[uuid.UUID, int] = {}
    duplicates = []
    for index, item in enumerate(entries):
        if item.id in seen:
            duplicates.append(f"/body/entries/{index}/id")
        seen[item.id] = index
    if duplicates:
        raise _problem(422, "duplicate-entry", "List each object once.", duplicates)
    if revisions := [
        f"/body/entries/{index}/revision"
        for index, item in enumerate(entries)
        if (item.kind is SnapshotEntryKind.ANNOTATION) != (item.revision is not None)
    ]:
        raise _problem(
            422,
            "invalid-revision",
            "Annotations name their current revision; other objects name none.",
            revisions,
        )
    by_kind: dict[SnapshotEntryKind, list[uuid.UUID]] = defaultdict(list)
    for item in entries:
        by_kind[item.kind].append(item.id)
    current: dict[uuid.UUID, int | None] = {}
    for kind, ids in by_kind.items():
        found = await locate(db, access.project.id, ExportInputKind(kind), ids)
        current.update({object_id: found[object_id][2] for object_id in ids if object_id in found})
    if unknown := [
        f"/body/entries/{index}/id" for index, item in enumerate(entries) if item.id not in current
    ]:
        raise _problem(
            422,
            "unknown-object",
            "Each entry must be a live object of the project of the stated kind (assets: "
            "complete ones).",
            unknown,
        )
    if stale := [
        f"/body/entries/{index}/revision"
        for index, item in enumerate(entries)
        if item.revision is not None and item.revision != current[item.id]
    ]:
        raise _problem(
            409,
            "stale-revision",
            "Name an annotation's current revision; it was revised since you read it.",
            stale,
        )
    statuses: dict[uuid.UUID, RevisionStatus] = {}
    if annotations := by_kind.get(SnapshotEntryKind.ANNOTATION):
        statuses = {
            annotation_id: RevisionStatus(status)
            for annotation_id, status in await db.execute(
                select(Annotation.id, Annotation.status).where(Annotation.id.in_(annotations))
            )
        }
    stored = {
        row.object_id: row
        for row in await db.scalars(
            select(SnapshotEntry).where(
                SnapshotEntry.snapshot_id == snapshot.id,
                SnapshotEntry.object_id.in_(list(seen)),
            )
        )
    }
    if conflicts := [
        f"/body/entries/{index}/id"
        for index, item in enumerate(entries)
        if item.id in stored
        and (stored[item.id].kind, stored[item.id].revision) != (item.kind, item.revision)
    ]:
        raise _problem(
            409,
            "duplicate-entry",
            "The snapshot already holds these objects at another revision.",
            conflicts,
        )
    new = [item for item in entries if item.id not in stored]
    if new:
        await db.execute(
            insert(SnapshotEntry),
            [
                {
                    "snapshot_id": snapshot.id,
                    "object_id": item.id,
                    "kind": item.kind,
                    "revision": item.revision,
                    "status": statuses.get(item.id) if item.revision is not None else None,
                }
                for item in new
            ],
        )
        snapshot.entries += len(new)
    total = snapshot.entries
    await db.commit()
    return SnapshotEntriesResponse(added=len(new), total=total)


async def _missing_derived_assets(db: AsyncSession, snapshot_id: uuid.UUID) -> list[uuid.UUID]:
    """Derived assets the snapshot's annotation revisions reference but its entries lack."""
    rows = await db.scalars(
        text(
            """
            SELECT DISTINCT referenced.asset
            FROM snapshot_entries AS entry
            JOIN annotation_revisions AS revision
              ON revision.annotation_id = entry.object_id AND revision.revision = entry.revision
            CROSS JOIN LATERAL unnest(revision.assets) AS referenced(asset)
            WHERE entry.snapshot_id = :snapshot_id
              AND entry.kind = 'annotation'
              AND NOT EXISTS (
                SELECT 1 FROM snapshot_entries AS listed
                WHERE listed.snapshot_id = :snapshot_id
                  AND listed.kind = 'asset'
                  AND listed.object_id = referenced.asset
              )
            LIMIT :limit
            """
        ),
        {"snapshot_id": snapshot_id, "limit": MAX_ERRORS},
    )
    return list(rows)


@router.post("/{snapshot_id}:seal")
async def seal_snapshot(
    snapshot_id: uuid.UUID,
    body: SnapshotSealRequest,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> SnapshotOut:
    """Seal a draft with the statement its admin signed; it is fixed from then on."""
    snapshot = await snapshot_of(db, access.project.id, snapshot_id, lock=True)
    if snapshot.sealed_at is not None:
        if (snapshot.statement, snapshot.statement_signature) == (
            body.statement.statement,
            body.statement.signature,
        ):
            return SnapshotOut.of(snapshot)  # A retry.
        raise ProblemError(409, "snapshot-sealed", "The snapshot is already sealed.")
    _current_manifest(access, snapshot.manifest_version)
    if snapshot.entries == 0:
        raise ProblemError(422, "no-entries", "Add the snapshot's objects first.")
    if missing := await _missing_derived_assets(db, snapshot.id):
        raise ProblemError(
            422,
            "missing-derived-asset",
            "Include every derived asset the snapshot's annotations reference; missing: "
            + ", ".join(str(asset_id) for asset_id in missing[:5])
            + ("…" if len(missing) > 5 else "."),
        )
    rows = (
        await db.execute(
            select(SnapshotEntry.kind, SnapshotEntry.object_id, SnapshotEntry.revision).where(
                SnapshotEntry.snapshot_id == snapshot.id
            )
        )
    ).all()
    digest = crypto.entries_digest(
        crypto.SnapshotEntry(kind.value, str(object_id), revision or 0)
        for kind, object_id, revision in rows
    )
    state = await log.log_state(db, access.project.id)
    if state is None:
        raise ProblemError(409, "log-missing", "The project has no signed log.")
    notes = EncryptedText.model_validate(snapshot.notes)
    try:
        statement = crypto.verify_snapshot_statement(
            state,
            body.statement.statement,
            body.statement.signature,
            snapshot_id=str(snapshot.id),
            manifest_version=snapshot.manifest_version,
            consensus=snapshot.consensus,
            entries=digest,
            notes=crypto.statement_hash(notes.enc),
            current=True,
        )
    except crypto.Ygg1Error as error:
        raise _problem(
            422,
            "invalid-statement",
            f"The snapshot statement does not verify: {error}",
            ["/body/statement"],
        ) from None
    if statement.signer != str(auth.user.id):
        raise _problem(
            422,
            "invalid-statement",
            "The snapshot statement is not the caller's.",
            ["/body/statement"],
        )
    snapshot.statement = body.statement.statement
    snapshot.statement_signature = body.statement.signature
    snapshot.sealed_at = datetime.now(UTC)
    snapshot.counts = dict(Counter(kind.value for kind, _, _ in rows))
    await audit.append(
        db,
        audit.AuditAction.SNAPSHOT_CREATE,
        actor_id=auth.user.id,
        object_id=snapshot.id,
        project_id=access.project.id,
    )
    await db.commit()
    await db.refresh(snapshot)
    return SnapshotOut.of(snapshot)


@router.get("")
async def list_snapshots(
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    db: Session,
    after: Annotated[uuid.UUID | None, Query(description="`next` of the previous page.")] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> SnapshotPage:
    """The project's snapshots, drafts included, newest first."""
    query = select(Snapshot).where(Snapshot.project_id == access.project.id)
    if after is not None:
        query = query.where(Snapshot.id < after)
    rows = list(await db.scalars(query.order_by(Snapshot.id.desc()).limit(limit + 1)))
    more = len(rows) > limit
    rows = rows[:limit]
    return SnapshotPage(
        items=[SnapshotOut.of(row) for row in rows], next=str(rows[-1].id) if more else None
    )


@router.get("/{snapshot_id}")
async def get_snapshot(
    snapshot_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    db: Session,
) -> SnapshotOut:
    return SnapshotOut.of(await snapshot_of(db, access.project.id, snapshot_id))


@router.get("/{snapshot_id}/entries")
async def list_entries(
    snapshot_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    db: Session,
    after: Annotated[UUID7 | None, Query(description="`next` of the previous page.")] = None,
    kind: Annotated[
        SnapshotEntryKind | None, Query(description="Only entries of this kind.")
    ] = None,
    limit: Annotated[int, Query(ge=1, le=10_000)] = 1000,
) -> SnapshotEntryPage:
    """A page of the snapshot's entries in object ID order: what its statement signs."""
    snapshot = await snapshot_of(db, access.project.id, snapshot_id)
    query = (
        select(SnapshotEntry, Annotation.task_id)
        .outerjoin(Annotation, Annotation.id == SnapshotEntry.object_id)
        .where(SnapshotEntry.snapshot_id == snapshot.id)
    )
    if kind is not None:
        query = query.where(SnapshotEntry.kind == kind)
    if after is not None:
        query = query.where(SnapshotEntry.object_id > after)
    rows = (await db.execute(query.order_by(SnapshotEntry.object_id).limit(limit + 1))).all()
    more = len(rows) > limit
    rows = rows[:limit]
    return SnapshotEntryPage(
        items=[
            SnapshotEntryOut(
                kind=entry.kind,
                id=entry.object_id,
                revision=entry.revision,
                status=entry.status,
                task=task if entry.kind is SnapshotEntryKind.ANNOTATION else None,
            )
            for entry, task in rows
        ],
        next=str(rows[-1][0].object_id) if more else None,
    )


@router.get("/{snapshot_id}/annotations")
async def list_snapshot_annotations(
    snapshot_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    db: Session,
    after: Annotated[UUID7 | None, Query(description="`next` of the previous page.")] = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 500,
) -> SnapshotAnnotationPage:
    """A page of the snapshot's annotations at the revisions it names, in ID order, each with the
    status it had when the snapshot was made: what an export of the snapshot reads."""
    snapshot = await snapshot_of(db, access.project.id, snapshot_id)
    query = select(SnapshotEntry).where(
        SnapshotEntry.snapshot_id == snapshot.id,
        SnapshotEntry.kind == SnapshotEntryKind.ANNOTATION,
    )
    if after is not None:
        query = query.where(SnapshotEntry.object_id > after)
    entries = list(await db.scalars(query.order_by(SnapshotEntry.object_id).limit(limit + 1)))
    more = len(entries) > limit
    entries = entries[:limit]
    keys = [(entry.object_id, entry.revision or 0) for entry in entries]
    annotations = {
        row.id: row
        for row in await db.scalars(
            select(Annotation).where(
                Annotation.project_id == access.project.id,
                Annotation.id.in_([entry.object_id for entry in entries]),
            )
        )
    }
    revisions = {
        (revision.annotation_id, revision.revision): revision
        for revision in (
            await db.scalars(
                select(AnnotationRevision).where(
                    tuple_(AnnotationRevision.annotation_id, AnnotationRevision.revision).in_(keys)
                )
            )
            if keys
            else []
        )
    }
    items = []
    for entry in entries:
        row = annotations.get(entry.object_id)
        revision = revisions.get((entry.object_id, entry.revision or 0))
        if row is None or revision is None or entry.status is None:
            continue  # Purged since.
        out = annotation_out(row, revision)
        items.append(out.model_copy(update={"status": current_status(entry.status)}))
    return SnapshotAnnotationPage(items=items, next=str(entries[-1].object_id) if more else None)


@router.delete("/{snapshot_id}", status_code=204)
async def delete_snapshot(
    snapshot_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    auth: CurrentAuth,
    db: Session,
) -> Response:
    """Delete a snapshot (or a draft). Exports made of it keep their archives and inputs."""
    snapshot = await snapshot_of(db, access.project.id, snapshot_id, lock=True)
    await db.execute(delete(Snapshot).where(Snapshot.id == snapshot.id))
    await audit.append(
        db,
        audit.AuditAction.SNAPSHOT_DELETE,
        actor_id=auth.user.id,
        object_id=snapshot.id,
        project_id=access.project.id,
    )
    await db.commit()
    return Response(status_code=204)
