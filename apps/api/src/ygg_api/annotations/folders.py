"""Folders of patients: who reads what (spec §6).

A folder holds patients; the names on it (`FolderReader`) are the people who read it, each of
them all of it. Patients in a folder without names, and in no folder, are open to every reader,
as in a project without folders.

The rule holds for the tasks any annotator may take (`assignment: "open"`); a task with assigned
members keeps them, whatever the folder. On a **named** patient (one in a folder with names) an
open task's readers are the names: "Next item" offers its items to them alone, nobody else starts
a reading there (403 `not-a-reader`), and an item's readings are complete once every name
submitted one; the task's `readers` is ignored. A name limited to a site reads the folder's
patients of that site only.

It decides who *starts* a reading. Moving a patient or changing the names deletes and hides
nothing: whoever wrote an annotation keeps it, and goes on revising it and answering the
region-level tasks on their own shapes.

Folders are no part of the manifest: they change every week, and it knows no patient.
"""

import uuid
from typing import Any

from sqlalchemy import ColumnElement, and_, delete, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from ygg_api import audit
from ygg_api.annotations import assignments, tasks
from ygg_api.data.models import Folder, FolderReader, Patient
from ygg_api.projects.authz import Permission, Role, member_permissions
from ygg_api.projects.models import Membership, MembershipState


def applies(task: tasks.Json) -> bool:
    """Whether folders say who reads ``task``: any annotator may take it."""
    return not assignments.assigned_task(task)


def _name_on(patient_id: Any) -> tuple[Any, Any, ColumnElement[bool]]:
    """The names on the folder of ``patient_id`` (a value or a column): the aliased patient and
    name, and the condition that joins them."""
    patient, name = aliased(Patient), aliased(FolderReader)
    return patient, name, and_(patient.id == patient_id, name.folder_id == patient.folder_id)


def named(patient_id: Any) -> ColumnElement[bool]:
    """Whether the patient is in a folder with names, as SQL."""
    _, _, on_folder = _name_on(patient_id)
    return exists().where(on_folder)


def reads(patient_id: Any, user_id: uuid.UUID) -> ColumnElement[bool]:
    """Whether ``user_id``, who may see the patient, is a name on its folder, as SQL."""
    _, name, on_folder = _name_on(patient_id)
    return exists().where(on_folder, name.user_id == user_id)


def _sees(member: Any, patient: Any) -> ColumnElement[bool]:
    return or_(
        member.role == Role.ADMIN, member.site_id.is_(None), member.site_id == patient.site_id
    )


def every_name(patient_id: Any, done_by: Any) -> ColumnElement[bool]:
    """Whether every name of the patient who may see it (at least one) satisfies ``done_by``, a
    condition made from the column of their user ID; as SQL."""

    def names() -> tuple[Any, ColumnElement[bool]]:
        patient, name, on_folder = _name_on(patient_id)
        member = aliased(Membership)
        return name, and_(
            on_folder,
            member.project_id == patient.project_id,
            member.user_id == name.user_id,
            _sees(member, patient),
        )

    _, some = names()
    name, each = names()
    return and_(exists().where(some), ~exists().where(each, ~done_by(name.user_id)))


async def names_by_patient(
    db: AsyncSession, project_id: uuid.UUID
) -> dict[uuid.UUID, frozenset[uuid.UUID]]:
    """The names of every named patient of the project who may see it. A patient that is not a
    key is open to every reader."""
    rows = await db.execute(
        select(
            Patient.id,
            func.array_agg(FolderReader.user_id).filter(
                Membership.user_id.is_not(None), _sees(Membership, Patient)
            ),
        )
        .join(FolderReader, FolderReader.folder_id == Patient.folder_id)
        .outerjoin(
            Membership,
            and_(
                Membership.project_id == Patient.project_id,
                Membership.user_id == FolderReader.user_id,
            ),
        )
        .where(Patient.project_id == project_id, Patient.deleted_at.is_(None))
        .group_by(Patient.id)
    )
    return {patient: frozenset(users or ()) for patient, users in rows}


async def take_off(db: AsyncSession, membership: Membership, *, actor_id: uuid.UUID | None) -> None:
    """Takes a member who left the project, or no longer annotates, off its folders' names; each
    folder's audit says so. In the caller's transaction."""
    if membership.state is not MembershipState.REMOVED and (
        Permission.ANNOTATIONS_WRITE in member_permissions(membership)
    ):
        return
    ours = select(Folder.id).where(Folder.project_id == membership.project_id)
    left = await db.scalars(
        delete(FolderReader)
        .where(FolderReader.user_id == membership.user_id, FolderReader.folder_id.in_(ours))
        .returning(FolderReader.folder_id)
    )
    for folder_id in sorted(left):
        await audit.append(
            db,
            audit.AuditAction.FOLDER_READERS,
            actor_id=actor_id,
            object_id=folder_id,
            project_id=membership.project_id,
            note="a reader left the project or no longer annotates",
        )
