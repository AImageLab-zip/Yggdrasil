"""The routes that make a project server-encrypted and the server an admin of its log (spec §8,
specs/ygg1 1.10, 1.11 and 1.16): each appends records an admin's app signed on the history it
verified. Nothing here can touch a keyed end-to-end encrypted project: replay refuses each of these
records in its log.
"""

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Response
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects import epochs, escrow, log, policy, server
from ygg_api.projects.authz import Permission, ProjectAccess, Role, allowed
from ygg_api.projects.models import Project
from ygg_api.schema import ApiModel, Base64Bytes
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import LogState, Record

router = APIRouter(prefix="/projects/{project_id}", tags=["keys"])


class EscrowKey(ApiModel):
    public_key: Base64Bytes
    """The server's X25519 escrow key, which an `escrow` record names."""
    signer: Base64Bytes
    """The server's Ed25519 key, which an `escrow-signer` record names (specs/ygg1 1.11)."""


@router.get("/escrow-key")
async def get_escrow_key(
    access: Annotated[ProjectAccess, allowed(Permission.USAGE_READ)], settings: AppSettings
) -> EscrowKey:
    """The keys an admin names in the `escrow` and `escrow-signer` records of an open project; 404
    `open-projects-off` when this server takes no open projects."""
    key, signer = escrow.public_key(settings), escrow.signer_public_key(settings)
    if key is None or signer is None:
        raise ProblemError(404, "open-projects-off", "This server takes no open projects.")
    return EscrowKey(public_key=key, signer=signer)


@router.post("/escrow", status_code=204, response_class=Response)
async def make_open(
    body: log.SignedRecord,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> Response:
    """Make the project open, not end-to-end encrypted, with a signed `escrow` record naming the
    server's escrow key: only before the project is keyed (409 `project-keyed`), and for good."""
    project = access.project
    record = log.decode(body, project, auth.user)
    if record.type != "escrow":
        raise ProblemError(422, "record-rejected", "Expected an escrow record.")
    key = escrow.public_key(settings)
    if key is None:
        raise ProblemError(404, "open-projects-off", "This server takes no open projects.")
    if project.epoch != 0:
        raise ProblemError(409, "project-keyed", "A keyed project stays end-to-end encrypted.")
    if record.bytes_field("x25519") != key:
        raise ProblemError(422, "escrow-rejected", "Name this server's escrow key.")
    policy.check_choice(project, await log.append(db, project, body, record))
    project.open = True
    await audit.append(
        db,
        audit.AuditAction.PROJECT_OPEN,
        actor_id=auth.user.id,
        object_id=project.id,
        project_id=project.id,
    )
    await db.commit()
    return Response(status_code=204)


async def _name_signer(
    db: AsyncSession,
    settings: Settings,
    project: Project,
    signed: log.SignedRecord,
    record: Record,
    actor_id: uuid.UUID,
) -> LogState:
    """Append an admin's `escrow-signer` record, which must name this server's Ed25519 key."""
    signer = escrow.signer_public_key(settings)
    if signer is None:
        raise ProblemError(404, "open-projects-off", "This server takes no open projects.")
    if record.bytes_field("ed25519") != signer:
        raise ProblemError(422, "escrow-rejected", "Name this server's signing key.")
    state = await log.append(db, project, signed, record)
    await audit.append(
        db,
        audit.AuditAction.PROJECT_ESCROW_SIGNER,
        actor_id=actor_id,
        object_id=project.id,
        project_id=project.id,
    )
    return state


@router.post("/escrow-signer", status_code=204, response_class=Response)
async def name_escrow_signer(
    body: log.SignedRecord,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> Response:
    """Let the server admit the open project's invitees (specs/ygg1 1.11) with a signed
    `escrow-signer` record naming its Ed25519 key, once. Invitees who already wait with keys are
    admitted at once."""
    project = access.project
    record = log.decode(body, project, auth.user)
    if record.type != "escrow-signer":
        raise ProblemError(422, "record-rejected", "Expected an escrow-signer record.")
    policy.require_server_held(project, "Only an open project names an escrow signer.")
    state = await _name_signer(db, settings, project, body, record, auth.user.id)
    await server.admit_waiting(db, settings, project, state)
    await db.commit()
    return Response(status_code=204)


class ServerAdmin(ApiModel):
    """The records that make the server an admin of an open project's log, in log order."""

    records: Annotated[list[log.SignedRecord], Field(min_length=2, max_length=3)]
    """An `escrow-signer` record if the log has none, an `invitation` as admin whose email is
    `server`, and the `member-key` record that binds the server's keys, under the project's own
    ID, to that invitation (specs/ygg1 1.16)."""


def _is_expected(project: Project, records: list[Record], state: LogState) -> bool:
    """Whether ``records`` make the server an admin and do nothing else."""
    types = [record.type for record in records]
    if state.escrow_signer is None and types[0] == "escrow-signer":
        types, records = types[1:], records[1:]
    if types != ["invitation", "member-key"]:
        return False
    invitation, binding = records
    return (
        invitation.fields["email"] == server.LABEL
        and invitation.fields["role"] == Role.ADMIN
        and binding.fields["userId"] == str(project.id)
        and binding.fields["invitationId"] == invitation.fields["invitationId"]
    )


@router.post("/server-admin", status_code=204, response_class=Response)
async def make_server_admin(
    body: ServerAdmin,
    access: Annotated[ProjectAccess, allowed(Permission.USAGE_READ, lock=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> Response:
    """Make the server an admin of an open project's log (specs/ygg1 1.16) with records an admin's
    app signs, once: everyone who waits gets in at once, and nobody waits for an admin again. In
    an archived project too, whose members may still lose their keys. 409 `project-not-open` for
    an end-to-end encrypted project, whose log would refuse the records anyway."""
    project = access.project
    state = await log.log_state(db, project.id)
    if state is None or state.escrow is None:
        raise ProblemError(
            409, "project-not-open", "The server is no admin of an end-to-end encrypted project."
        )
    if server.is_admin(settings, state):
        return Response(status_code=204)  # Another admin's app was first.
    records = [log.decode(signed, project, auth.user) for signed in body.records]
    if not _is_expected(project, records, state):
        raise ProblemError(
            422, "record-rejected", "Send the records that make the server an admin, and no other."
        )
    for signed, record in zip(body.records, records, strict=True):
        if record.type == "escrow-signer":
            state = await _name_signer(db, settings, project, signed, record, auth.user.id)
        else:
            state = await log.append(db, project, signed, record)
    if not server.is_admin(settings, state):
        raise ProblemError(422, "escrow-rejected", "The log names another server's keys.")
    project.server_admin_at = datetime.now(UTC)
    await audit.append(
        db,
        audit.AuditAction.PROJECT_SERVER_ADMIN,
        actor_id=auth.user.id,
        object_id=project.id,
        project_id=project.id,
    )
    await server.admit_waiting(db, settings, project, state)
    await server.share_with_processors(db, settings, project, state)
    await epochs.activate_if_ready(db, project, state, auth.user.id)
    await db.commit()
    return Response(status_code=204)
