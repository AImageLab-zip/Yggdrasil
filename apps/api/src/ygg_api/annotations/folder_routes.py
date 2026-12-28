"""The routes of folders of patients (`folders`, spec §6): list, create, rename, order, delete,
the names on them, and moving patients.

Admins manage them (`manifest.edit`, as task assignments); every write locks the project row and
is audited. A folder's name is `enc_meta`, sealed by the client under the project's keys. Members
read the list, with how far each folder is, counted over the patients they may see.
"""

import uuid
from collections import Counter
from typing import Annotated

from fastapi import APIRouter, Response
from pydantic import Field
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations import assignments
from ygg_api.annotations.progress import readings_of
from ygg_api.annotations.service import Scope, in_scope
from ygg_api.auth.models import User
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.auth.users import profile_of
from ygg_api.data.models import Folder, FolderReader, Patient
from ygg_api.data.rows import EncMeta
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.schema import UUID7, ApiModel

MAX_MOVED = 5000
"""Patients one call moves at most."""

Manager = Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT, lock=True)]


class FolderIn(ApiModel):
    id: UUID7
    enc_meta: EncMeta
    """The folder's name (`entity-meta-v1`, kind `folder`)."""


class FolderUpdate(ApiModel):
    enc_meta: EncMeta


class FolderReaders(ApiModel):
    user_ids: Annotated[list[uuid.UUID], Field(max_length=assignments.MAX_ASSIGNEES)]
    """The names on the folder from now on (the list replaces the previous one); none: open to
    every reader."""


class FolderOrder(ApiModel):
    folder_ids: Annotated[list[uuid.UUID], Field(max_length=10_000)]
    """Every folder of the project, in the order wanted."""


class MovePatients(ApiModel):
    patient_ids: Annotated[list[uuid.UUID], Field(min_length=1, max_length=MAX_MOVED)]
    folder_id: uuid.UUID | None
    """Where they go; null: to no folder."""


class Moved(ApiModel):
    moved: int
    """How many patients changed folder."""


class FolderReading(ApiModel):
    user_id: uuid.UUID
    done: int
    """Patients of the folder they finished: nothing in them waits for this reader any more."""
    total: int
    """Patients of the folder with something for them to read."""


class PatientsRead(ApiModel):
    """Patients the caller may see, and how far their reading is."""

    patients: int
    done: int
    """Patients whose items all have the readings they need."""
    total: int
    """Patients with something to read."""


class FolderOut(PatientsRead):
    id: uuid.UUID
    enc_meta: EncMeta
    readers: list[FolderReading]
    """The names on it; empty: open to every reader."""


class FolderPerson(ApiModel):
    user_id: uuid.UUID
    name: str | None
    """Their profile name; null for an account without one."""


class Folders(ApiModel):
    items: list[FolderOut]
    """In the project's order. A member limited to a site gets the folders that hold a patient
    of that site, that name them, or that are empty; one who may upload, every folder."""
    no_folder: PatientsRead
    """The patients in no folder, open to every reader."""
    people: list[FolderPerson]
    """The names on the folders listed, and whoever else submitted a reading of a patient the
    caller may see: `GET …/annotations/work` says by ID who has read which."""


router = APIRouter(prefix="/projects/{project_id}/folders", tags=["data"])


async def _record(
    db: AsyncSession,
    action: audit.AuditAction,
    access: ProjectAccess,
    auth: CurrentAuth,
    folder_id: uuid.UUID | None,
    note: str | None = None,
) -> None:
    await audit.append(
        db,
        action,
        actor_id=auth.user.id,
        object_id=folder_id,
        project_id=access.project.id,
        note=note,
    )


async def _folder(
    db: AsyncSession, access: ProjectAccess, folder_id: uuid.UUID, status: int = 404
) -> Folder:
    folder = await db.get(Folder, folder_id)
    if folder is None or folder.project_id != access.project.id:
        raise ProblemError(status, "unknown-folder", "The project has no such folder.")
    return folder


async def _list(db: AsyncSession, access: ProjectAccess) -> Folders:
    project, scope = access.project, Scope(access.project, access.site_scope)
    folders = list(
        await db.scalars(
            select(Folder)
            .where(Folder.project_id == project.id)
            .order_by(Folder.position, Folder.id)
        )
    )
    names: dict[uuid.UUID, list[uuid.UUID]] = {}
    for folder_id, user_id in await db.execute(
        select(FolderReader.folder_id, FolderReader.user_id)
        .join(Folder, Folder.id == FolderReader.folder_id)
        .where(Folder.project_id == project.id)
        .order_by(FolderReader.created_at, FolderReader.user_id)
    ):
        names.setdefault(folder_id, []).append(user_id)
    readings = await readings_of(db, scope)
    patients: Counter[uuid.UUID | None] = Counter()
    total: Counter[uuid.UUID | None] = Counter()
    done: Counter[uuid.UUID | None] = Counter()
    asked: Counter[tuple[uuid.UUID, uuid.UUID]] = Counter()
    read: Counter[tuple[uuid.UUID, uuid.UUID]] = Counter()
    for patient_id, held in await db.execute(
        in_scope(select(Patient.id, Patient.folder_id), Patient, scope)
    ):
        patients[held] += 1
        if (reading := readings.get(patient_id)) is None:
            continue
        total[held] += 1
        done[held] += reading.complete
        if held is not None:
            for user_id, finished in reading.readers.items():
                asked[held, user_id] += 1
                read[held, user_id] += finished

    def counts(held: uuid.UUID | None) -> dict[str, int]:
        return {"patients": patients[held], "done": done[held], "total": total[held]}

    hidden: set[uuid.UUID | None] = set()
    if access.site_scope is not None and Permission.DATA_UPLOAD not in access.permissions:
        # Folders of other sites' patients alone.
        hidden = set(
            await db.scalars(
                select(Patient.folder_id)
                .where(Patient.project_id == project.id, Patient.deleted_at.is_(None))
                .distinct()
            )
        ) - set(patients)
        me = access.membership.user_id
        hidden -= {folder_id for folder_id, users in names.items() if me in users}
    shown = [folder for folder in folders if folder.id not in hidden]
    people = {user_id for folder in shown for user_id in names.get(folder.id, [])}
    for reading in readings.values():
        people.update(reading.readers)
    accounts = await db.scalars(select(User).where(User.id.in_(people)).order_by(User.id))
    return Folders(
        items=[
            FolderOut(
                id=folder.id,
                enc_meta=EncMeta.of(folder),
                readers=[
                    FolderReading(
                        user_id=user_id,
                        done=read[folder.id, user_id],
                        total=asked[folder.id, user_id],
                    )
                    for user_id in names.get(folder.id, [])
                ],
                **counts(folder.id),
            )
            for folder in shown
        ],
        no_folder=PatientsRead(**counts(None)),
        people=[
            FolderPerson(
                user_id=user.id,
                name=f"{profile.given_name} {profile.family_name}"
                if (profile := profile_of(user))
                else None,
            )
            for user in accounts
        ],
    )


async def _one(db: AsyncSession, access: ProjectAccess, folder_id: uuid.UUID) -> FolderOut:
    return next(item for item in (await _list(db, access)).items if item.id == folder_id)


@router.get("")
async def list_folders(
    access: Annotated[ProjectAccess, allowed(Permission.DATA_READ)], db: Session
) -> Folders:
    """The project's folders in order, the names on each, and how far the reading is over the
    patients the caller may see: who has finished how many, never what they answered."""
    return await _list(db, access)


@router.post("", status_code=201, responses={200: {"description": "Already created"}})
async def create_folder(
    body: FolderIn, response: Response, access: Manager, auth: CurrentAuth, db: Session
) -> FolderOut:
    """Create an empty folder without names, last in the order; a retry with the same ID returns
    the first one (200)."""
    found = await db.get(Folder, body.id)
    if found is not None:
        if found.project_id != access.project.id:
            raise ProblemError(409, "id-taken", "Another object uses this ID.")
        response.status_code = 200
        return await _one(db, access, found.id)
    last = await db.scalar(
        select(func.max(Folder.position)).where(Folder.project_id == access.project.id)
    )
    folder = Folder(
        id=body.id, project_id=access.project.id, position=0 if last is None else last + 1
    )
    body.enc_meta.store(folder, access.project)
    db.add(folder)
    await db.flush()
    await _record(db, audit.AuditAction.FOLDER_CREATE, access, auth, folder.id)
    await db.commit()
    return await _one(db, access, folder.id)


@router.put("/order", status_code=204)
async def order_folders(
    body: FolderOrder, access: Manager, auth: CurrentAuth, db: Session
) -> Response:
    """Put the project's folders in the order given, which names each of them once (409
    `folders-changed` otherwise)."""
    folders = {
        folder.id: folder
        for folder in await db.scalars(select(Folder).where(Folder.project_id == access.project.id))
    }
    if sorted(body.folder_ids) != sorted(folders):
        raise ProblemError(
            409, "folders-changed", "Name every folder of the project once: list them again."
        )
    for position, folder_id in enumerate(body.folder_ids):
        folders[folder_id].position = position
    await _record(db, audit.AuditAction.FOLDER_UPDATE, access, auth, None, "order")
    await db.commit()
    return Response(status_code=204)


@router.post("/move")
async def move_patients(
    body: MovePatients, access: Manager, auth: CurrentAuth, db: Session
) -> Moved:
    """Move patients into a folder, or out of any. Annotations stay as they are, their authors'."""
    if body.folder_id is not None:
        await _folder(db, access, body.folder_id, status=422)
    wanted = set(body.patient_ids)
    ours = in_scope(select(Patient.id), Patient, Scope(access.project, None)).where(
        Patient.id.in_(wanted)
    )
    if missing := wanted - set(await db.scalars(ours)):
        raise ProblemError(
            422, "unknown-patient", f"Not patients of this project: {len(missing)} of the list."
        )
    moved = list(
        await db.scalars(
            update(Patient)
            .where(Patient.id.in_(wanted), Patient.folder_id.is_distinct_from(body.folder_id))
            .values(folder_id=body.folder_id)
            .returning(Patient.id)
        )
    )
    if moved:
        await _record(
            db,
            audit.AuditAction.FOLDER_MOVE,
            access,
            auth,
            body.folder_id,
            f"{len(moved)} patients",
        )
        await db.commit()
    return Moved(moved=len(moved))


@router.patch("/{folder_id}")
async def rename_folder(
    folder_id: uuid.UUID, body: FolderUpdate, access: Manager, auth: CurrentAuth, db: Session
) -> FolderOut:
    folder = await _folder(db, access, folder_id)
    body.enc_meta.store(folder, access.project)
    await _record(db, audit.AuditAction.FOLDER_UPDATE, access, auth, folder.id)
    await db.commit()
    return await _one(db, access, folder_id)


@router.delete("/{folder_id}", status_code=204)
async def delete_folder(
    folder_id: uuid.UUID, access: Manager, auth: CurrentAuth, db: Session
) -> Response:
    """Delete a folder. Its patients go to no folder; none is deleted."""
    folder = await _folder(db, access, folder_id)
    moved = await db.scalars(
        update(Patient)
        .where(Patient.project_id == access.project.id, Patient.folder_id == folder.id)
        .values(folder_id=None)
        .returning(Patient.id)
    )
    count = len(moved.all())
    await db.delete(folder)
    await _record(
        db, audit.AuditAction.FOLDER_DELETE, access, auth, folder_id, f"{count} patients in it"
    )
    await db.commit()
    return Response(status_code=204)


@router.put("/{folder_id}/readers")
async def set_folder_readers(
    folder_id: uuid.UUID, body: FolderReaders, access: Manager, auth: CurrentAuth, db: Session
) -> FolderOut:
    """Put names on a folder (the list replaces the previous one; empty opens it to every
    reader). Each must be an active or invited member who annotates."""
    folder = await _folder(db, access, folder_id)
    wanted = list(dict.fromkeys(body.user_ids))
    await assignments.check_annotators(db, access.project.id, wanted)
    current = set(
        await db.scalars(select(FolderReader.user_id).where(FolderReader.folder_id == folder.id))
    )
    if current != set(wanted):
        await db.execute(
            delete(FolderReader).where(
                FolderReader.folder_id == folder.id, FolderReader.user_id.not_in(wanted)
            )
        )
        db.add_all(
            FolderReader(folder_id=folder.id, user_id=user_id)
            for user_id in wanted
            if user_id not in current
        )
        await _record(
            db, audit.AuditAction.FOLDER_READERS, access, auth, folder.id, f"{len(wanted)} readers"
        )
        await db.commit()
    return await _one(db, access, folder_id)
