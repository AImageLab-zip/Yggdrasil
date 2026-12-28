"""The installation's processor catalog (spec §10, docs/architecture.md §12).

Superadmins keep a list of processor descriptors the installation offers to its projects, each
with an optional container image pinned by digest and a short note on who runs it and how to get
it (``/v1/admin/processor-catalog``). Project admins pick an entry in the setup wizard instead of
uploading the descriptor file (``GET /v1/processor-catalog`` lists the entries on offer).

**A catalog entry is a server-side offer, not a signed claim.** Picking one only copies its
descriptor bytes into a manifest entry, exactly as a descriptor file would; the processor joins a
project only through the usual registration, signed in an admin's browser with the keys of
whoever runs it, which commits to the SHA-256 of those bytes. A server that forges or alters an
entry therefore gets no data without an admin registering it, and members check the registered
descriptor against the signed record like any other (§4.6). Keys never appear in descriptors.

**Processors the installation runs** (owner decision of 4 November 2026). An entry may also name
the public keys of the processor this installation runs for it; an admin's browser then
registers that processor with them when it publishes a manifest that adds the entry, and the
processor collects the registration's token itself (``POST /v1/processors/claims``). The keys
are the server's word, as the descriptor is: a server that swaps them gets the inputs of jobs in
projects that register its keys afterwards. The register dialog shows their fingerprint.

**The dictation processor** (owner, 2026-12-23). A superadmin may choose one entry that transcribes
as the installation's (`instance.installation`); the list marks it, and the setup and the
Processors page of a project with free-text tasks propose it to the project's admin. The mark is
a proposal: it registers nothing.

Entries are checked like a registration's descriptor (the schema, the exact bytes parsing to
it), plaintext instance metadata (spec §4), and every change is on the instance audit chain.
Withdrawing keeps the row: projects that registered the processor keep their own copy of its
descriptor, and the entry is no longer offered. A withdrawn entry can then be deleted for good:
no row refers to a catalog entry (manifests and registrations hold their own descriptor bytes,
processors collect their tokens by key), so deleting it changes nothing a project uses.
"""

import hashlib
import json
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Query
from pydantic import Field, StringConstraints
from sqlalchemy import ColumnElement, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth.models import User
from ygg_api.auth.sessions import CurrentAuth, Superadmin
from ygg_api.db import Session
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.instance.models import DICTATION, InstanceSetting
from ygg_api.processors.models import CatalogEntry, Processor, ProcessorStatus
from ygg_api.processors.registration import (
    DescriptorBytes,
    ProcessorPublicKeys,
    descriptor_problems,
)
from ygg_api.processors.schema import utc
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.schema import ApiModel, Base64Bytes

router = APIRouter(prefix="/processor-catalog", tags=["catalog"])
admin_router = APIRouter(prefix="/admin/processor-catalog", tags=["admin"])

ADD = audit.AuditAction.PROCESSOR_CATALOG_ADD
UPDATE = audit.AuditAction.PROCESSOR_CATALOG_UPDATE
WITHDRAW = audit.AuditAction.PROCESSOR_CATALOG_WITHDRAW
DELETE = audit.AuditAction.PROCESSOR_CATALOG_DELETE

Image = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True,
        max_length=500,
        pattern=r"^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$",
    ),
]
"""A container image reference pinned by digest: `registry/name[:tag]@sha256:<64 hex>`."""
Note = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]


class CatalogEntryOut(ApiModel):
    """An entry on offer, as project admins see it."""

    id: uuid.UUID
    descriptor: dict[str, Any]
    """The descriptor (`urn:ygg:schema:processor:descriptor:1`) the bytes parse to."""
    descriptor_bytes: Base64Bytes
    """The descriptor file's exact bytes: picking the entry uses these, and a registration
    commits to their SHA-256."""
    descriptor_sha256: Base64Bytes
    image: str | None
    """The container image to run, pinned by digest, when the entry names one."""
    note: str | None
    """Who runs it and how to get it."""
    public_keys: ProcessorPublicKeys | None
    """The public keys of the processor this installation runs for the entry: projects that add
    it register that processor when they publish the manifest. Null for a descriptor others
    run."""
    project: uuid.UUID | None = None
    """Offered to this project only (a project-specific processor); null for every project."""
    created_at: datetime
    updated_at: datetime


class OfferedCatalogEntry(CatalogEntryOut):
    dictation: bool
    """The installation's dictation processor: proposed to projects with free-text tasks."""
    last_seen_at: datetime | None
    """When the entry's processor last reached the server, here or in a project that has it:
    whether anything would pick up its work. Null when it never did."""


class AdminCatalogEntry(CatalogEntryOut):
    """An entry as superadmins see it, withdrawn ones included."""

    created_by: uuid.UUID | None
    """The superadmin who added it; null once that account is deleted."""
    created_by_email: str | None
    withdrawn_at: datetime | None
    used_by: int = 0
    """Projects with an active registration of this descriptor file. An entry no project uses
    can be deleted at once, offered or not."""


class CatalogEntryIn(ApiModel):
    """A new entry: the descriptor file's exact bytes, and optionally an image and a note."""

    descriptor_bytes: DescriptorBytes
    image: Image | None = None
    note: Note | None = None
    public_keys: ProcessorPublicKeys | None = None
    project: uuid.UUID | None = None
    """Offer it to this project only (a project-specific processor)."""


class CatalogEntryChange(ApiModel):
    """Members present are changed; null clears one."""

    image: Image | None = Field(default=None)
    note: Note | None = Field(default=None)
    public_keys: ProcessorPublicKeys | None = Field(default=None)


def _keys(row: CatalogEntry) -> ProcessorPublicKeys | None:
    if row.x25519_public is None or row.ed25519_public is None:
        return None
    return ProcessorPublicKeys(x25519=row.x25519_public, ed25519=row.ed25519_public)


def _out(row: CatalogEntry) -> CatalogEntryOut:
    return CatalogEntryOut(
        id=row.id,
        descriptor=row.descriptor,
        descriptor_bytes=row.descriptor_bytes,
        descriptor_sha256=row.descriptor_sha256,
        image=row.image,
        note=row.note,
        public_keys=_keys(row),
        project=row.project_id,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def transcribes(descriptor: dict[str, Any]) -> bool:
    """Whether the processor turns a reader's dictation into text (`interaction.mode`), with
    access per job, as a project's admin can add it."""
    return (
        (descriptor.get("interaction") or {}).get("mode") == "transcribe"
        and "interactive" in descriptor.get("triggers", [])
        and descriptor.get("access") == "per-job"
    )


async def _seen_in_projects(db: AsyncSession, hashes: list[bytes]) -> dict[bytes, datetime]:
    """When a processor of each descriptor file, registered in a project, last reached the
    server."""
    rows = await db.execute(
        select(Processor.descriptor_sha256, func.max(Processor.last_seen_at))
        .where(
            Processor.descriptor_sha256.in_(hashes),
            Processor.status == ProcessorStatus.ACTIVE,
            Processor.last_seen_at.is_not(None),
        )
        .group_by(Processor.descriptor_sha256)
    )
    return {sha256: seen for sha256, seen in rows if seen is not None}


async def _dictation_entry(db: AsyncSession) -> uuid.UUID | None:
    value = await db.scalar(select(InstanceSetting.value).where(InstanceSetting.name == DICTATION))
    return uuid.UUID(value["entry"]) if value else None


async def _used_by(db: AsyncSession, sha256: bytes) -> int:
    return int(
        await db.scalar(
            select(func.count(func.distinct(Processor.project_id))).where(
                Processor.descriptor_sha256 == sha256,
                Processor.status == ProcessorStatus.ACTIVE,
            )
        )
        or 0
    )


async def _admin_out(db: AsyncSession, row: CatalogEntry) -> AdminCatalogEntry:
    email = None
    if row.created_by is not None:
        email = await db.scalar(select(User.email).where(User.id == row.created_by))
    return AdminCatalogEntry(
        **_out(row).model_dump(),
        created_by=row.created_by,
        created_by_email=email,
        withdrawn_at=row.withdrawn_at,
        used_by=await _used_by(db, row.descriptor_sha256),
    )


def parse_descriptor(data: bytes) -> dict[str, Any]:
    """The descriptor ``data`` holds, checked as a registration checks it (422 otherwise)."""
    try:
        parsed = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ProblemError(
            422,
            "descriptor-invalid",
            "The descriptor file is not JSON text.",
            errors=[InvalidParam(pointer="/body/descriptorBytes", detail=str(exc), code="json")],
        ) from exc
    if not isinstance(parsed, dict):
        raise ProblemError(
            422,
            "descriptor-invalid",
            "The descriptor file must hold a JSON object.",
            errors=[
                InvalidParam(pointer="/body/descriptorBytes", detail="Not an object.", code="type")
            ],
        )
    if problems := descriptor_problems(parsed, at="/body/descriptorBytes"):
        raise ProblemError(
            422, "descriptor-invalid", "The descriptor does not pass validation.", errors=problems
        )
    return parsed


async def _locked(db: AsyncSession, entry_id: uuid.UUID) -> CatalogEntry:
    row = await db.scalar(select(CatalogEntry).where(CatalogEntry.id == entry_id).with_for_update())
    if row is None:
        raise ProblemError(404, "not-found", "No such catalog entry.")
    return row


# --- Members ----------------------------------------------------------------------------------


@router.get("")
async def list_offered(
    auth: CurrentAuth,
    db: Session,
    project: Annotated[
        uuid.UUID | None,
        Query(description="Also the entries offered to this project only, for its members."),
    ] = None,
) -> list[OfferedCatalogEntry]:
    """The entries this installation offers to its projects, newest first, and with
    ``project`` those it offers to that project only (to its members and superadmins).
    Withdrawn entries are not listed. ``dictation`` marks the installation's dictation
    processor."""
    scope: ColumnElement[bool] = CatalogEntry.project_id.is_(None)
    if project is not None and (
        auth.user.is_superadmin
        or await db.scalar(
            select(Membership.user_id).where(
                Membership.project_id == project,
                Membership.user_id == auth.user.id,
                Membership.state == MembershipState.ACTIVE,
            )
        )
    ):
        scope = scope | (CatalogEntry.project_id == project)
    rows = await db.scalars(
        select(CatalogEntry)
        .where(CatalogEntry.withdrawn_at.is_(None), scope)
        .order_by(CatalogEntry.created_at.desc(), CatalogEntry.id.desc())
    )
    chosen = await _dictation_entry(db)
    entries = list(rows)
    seen = await _seen_in_projects(db, [row.descriptor_sha256 for row in entries])
    return [
        OfferedCatalogEntry(
            **_out(row).model_dump(),
            dictation=row.id == chosen,
            last_seen_at=max(
                (utc(at) for at in (row.last_seen_at, seen.get(row.descriptor_sha256)) if at),
                default=None,
            ),
        )
        for row in entries
    ]


# --- Superadmins ------------------------------------------------------------------------------


@admin_router.get("")
async def list_catalog(_: Superadmin, db: Session) -> list[AdminCatalogEntry]:
    """Every entry, withdrawn ones included, newest first."""
    rows = await db.scalars(
        select(CatalogEntry).order_by(CatalogEntry.created_at.desc(), CatalogEntry.id.desc())
    )
    return [await _admin_out(db, row) for row in rows]


@admin_router.post("", status_code=201)
async def add_catalog_entry(
    body: CatalogEntryIn, auth: Superadmin, db: Session
) -> AdminCatalogEntry:
    """Offer a processor to the installation's projects from its descriptor file's exact bytes.

    The descriptor must pass its schema (422 `descriptor-invalid`); one entry on offer per
    descriptor file and scope, every project or one (409 `catalog-duplicate`)."""
    descriptor = parse_descriptor(body.descriptor_bytes)
    sha256 = hashlib.sha256(body.descriptor_bytes).digest()
    taken = await db.scalar(
        select(CatalogEntry.id).where(
            CatalogEntry.descriptor_sha256 == sha256,
            CatalogEntry.withdrawn_at.is_(None),
            CatalogEntry.project_id.is_(None)
            if body.project is None
            else CatalogEntry.project_id == body.project,
        )
    )
    if taken is not None:
        raise ProblemError(
            409, "catalog-duplicate", "The catalog already offers this descriptor file."
        )
    row = CatalogEntry(
        descriptor=descriptor,
        descriptor_bytes=body.descriptor_bytes,
        descriptor_sha256=sha256,
        image=body.image,
        note=body.note,
        x25519_public=body.public_keys.x25519 if body.public_keys else None,
        ed25519_public=body.public_keys.ed25519 if body.public_keys else None,
        project_id=body.project,
        created_by=auth.user.id,
    )
    if body.project is not None and await db.get(Project, body.project) is None:
        raise ProblemError(422, "unknown-project", "No such project.")
    db.add(row)
    await db.flush()
    await audit.append(db, ADD, actor_id=auth.user.id, object_id=row.id, instance=True)
    await db.commit()
    await db.refresh(row)
    return await _admin_out(db, row)


@admin_router.patch("/{entry_id}")
async def update_catalog_entry(
    entry_id: uuid.UUID, body: CatalogEntryChange, auth: Superadmin, db: Session
) -> AdminCatalogEntry:
    """Change an entry's image, note or public keys (its descriptor stays: add a new entry for
    another file). A withdrawn entry cannot change (409 `catalog-withdrawn`). New keys apply to
    registrations made from then on; existing ones keep theirs."""
    row = await _locked(db, entry_id)
    if row.withdrawn_at is not None:
        raise ProblemError(409, "catalog-withdrawn", "The entry is withdrawn.")
    changed = False
    for name in ("image", "note"):
        if name in body.model_fields_set and getattr(row, name) != getattr(body, name):
            setattr(row, name, getattr(body, name))
            changed = True
    if "public_keys" in body.model_fields_set and _keys(row) != body.public_keys:
        row.x25519_public = body.public_keys.x25519 if body.public_keys else None
        row.ed25519_public = body.public_keys.ed25519 if body.public_keys else None
        changed = True
    if changed:
        await audit.append(db, UPDATE, actor_id=auth.user.id, object_id=row.id, instance=True)
    await db.commit()
    await db.refresh(row)
    return await _admin_out(db, row)


@admin_router.post("/{entry_id}/withdraw")
async def withdraw_catalog_entry(
    entry_id: uuid.UUID, auth: Superadmin, db: Session
) -> AdminCatalogEntry:
    """Stop offering an entry. Projects that registered its processor keep it; withdrawing an
    entry already withdrawn changes nothing."""
    row = await _locked(db, entry_id)
    if row.withdrawn_at is None:
        row.withdrawn_at = datetime.now(UTC)
        await audit.append(db, WITHDRAW, actor_id=auth.user.id, object_id=row.id, instance=True)
    await db.commit()
    await db.refresh(row)
    return await _admin_out(db, row)


@admin_router.delete("/{entry_id}", status_code=204)
async def delete_catalog_entry(entry_id: uuid.UUID, auth: Superadmin, db: Session) -> None:
    """Delete an entry for good: a withdrawn one, or one no project uses (409 `catalog-offered`
    for an entry on offer that a project registered: withdraw it first). Projects that registered
    its processor keep their own registration and copy of its descriptor; nothing else refers to
    the entry."""
    row = await _locked(db, entry_id)
    if row.withdrawn_at is None and await _used_by(db, row.descriptor_sha256):
        raise ProblemError(
            409, "catalog-offered", "A project uses the entry: withdraw it before deleting it."
        )
    await db.delete(row)
    await audit.append(db, DELETE, actor_id=auth.user.id, object_id=entry_id, instance=True)
    await db.commit()
