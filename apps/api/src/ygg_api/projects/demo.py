"""Demo projects (spec §9): open projects that every demo account may view without membership.

An admin of an open project makes it a demo project, and may stop it being one. A demo account
(``users.tier = demo``) then sees it among its projects as a **visitor**: the routes that let
visitors in (``allowed(..., visitors=True)``) serve it the project, its manifests, its site
names and its images, nothing of its members (not the signed log, whose invitation records name
their emails, nor annotations, members, audit, jobs or processors) and no writes. What a visitor
annotates stays in its browser's memory.

A visitor holds no wrap: ``GET …/visit`` seals the current epoch key from the project's escrow to
the account's X25519 key on each call, with the epoch public keys and the latest manifest's hash
the client checks against (the server's word, as everything in an open project is). A visitor
may ask to join; the project's admins are emailed, see the request on the members page and
invite the person as usual (which ends the request), or dismiss it.
"""

import logging
import uuid
from datetime import UTC, datetime
from typing import Annotated

import procrastinate
from fastapi import APIRouter, Response
from pydantic import Field, StringConstraints
from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs, mail
from ygg_api.auth import ratelimit
from ygg_api.auth.models import User
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.auth.users import profile_of
from ygg_api.covers.models import Cover
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.i18n import catalog, pick
from ygg_api.projects import escrow, log, policy
from ygg_api.projects.authz import Permission, ProjectAccess, Role, allowed
from ygg_api.projects.epochs import ChainEntry, EpochWrap
from ygg_api.projects.models import (
    JoinRequest,
    KeyEpoch,
    ManifestVersion,
    Membership,
    MembershipState,
    Project,
    ProjectVisit,
)
from ygg_api.projects.routes import ProjectOut
from ygg_api.projects.sharing import DataCheck, check_note, require_check
from ygg_api.schema import ApiModel, Base64Bytes
from ygg_api.settings import get_settings
from yggdrasil_processor.crypto import open_key, seal_key

logger = logging.getLogger(__name__)

JOIN_REQUEST_TASK = "projects.send_join_request_email"
JOIN_REQUESTS_PER_DAY = 10
"""Requests to join one demo account may send a UTC day, over every project."""
DAY_SECONDS = 86400

router = APIRouter(prefix="/projects/{project_id}", tags=["projects"])


# --- The flag ---------------------------------------------------------------------------------


class DemoChange(ApiModel):
    demo: bool
    data_check: DataCheck = None
    """Required to make it a demo project (422 `data-check-required`): the version of the text by
    which the admin states that what visitors will see identifies nobody (spec §7)."""


@router.put("/demo")
async def set_demo(
    body: DemoChange,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> ProjectOut:
    """Make an open project a demo project, which every demo account may view, or stop it being
    one; 409 `project-not-open` for an end-to-end encrypted project."""
    project = access.project
    if body.demo:
        policy.require_server_held(
            project, "Only an open project, with public data, can be a demo."
        )
    if project.demo != body.demo:
        if body.demo and await db.scalar(
            select(Cover.id)
            .where(Cover.project_id == project.id, Cover.deleted_at.is_(None))
            .limit(1)
        ):
            raise ProblemError(
                409,
                "covered-pictures",
                "Somebody covered parts of these pictures, or a processor suggests to. Visitors of "
                "a demo get the uploaded files, so they would see what is under the boxes. Make a "
                "release, which blacks the parts out, and start a demo from its files.",
            )
        data_check = require_check(body.data_check) if body.demo else None
        project.demo = body.demo
        if body.demo:
            # A demo's pictures are shown as they are: nothing can be covered or checked there
            # (and `projects.update` refuses to turn it on again while it is one).
            project.anonymize = project.check_first = False
        await audit.append(
            db,
            audit.AuditAction.PROJECT_DEMO,
            actor_id=auth.user.id,
            object_id=project.id,
            project_id=project.id,
            note=check_note(data_check),
        )
        await db.commit()
        await db.refresh(project)
    return ProjectOut.of(project, access.membership)


TaskId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")]


class PublicTasks(ApiModel):
    tasks: Annotated[list[TaskId], Field(max_length=500)]
    """Manifest task IDs; a task a later manifest drops simply has no annotations to show."""
    data_check: DataCheck = None
    """Required to add a task (422 `data-check-required`): the version of the text by which the
    admin states that what visitors will see identifies nobody (spec §7)."""


@router.put("/public-tasks")
async def set_public_tasks(
    body: PublicTasks,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> ProjectOut:
    """The tasks whose annotations a demo project shows its visitors (spec §9), every one of them
    but drafts and second readings; 409 `project-not-open` for an end-to-end encrypted project."""
    project = access.project
    if body.tasks:
        policy.require_server_held(project, "Only an open project, with public data, publishes.")
    tasks = sorted(set(body.tasks))
    if sorted(project.public_tasks) != tasks:
        added = set(tasks) - set(project.public_tasks)
        data_check = require_check(body.data_check) if added else None
        project.public_tasks = tasks
        await audit.append(
            db,
            audit.AuditAction.PROJECT_PUBLIC_TASKS,
            actor_id=auth.user.id,
            object_id=project.id,
            project_id=project.id,
            note=check_note(data_check),
        )
        await db.commit()
        await db.refresh(project)
    return ProjectOut.of(project, access.membership)


# --- A visitor's keys -------------------------------------------------------------------------


class VisitEpoch(ApiModel):
    epoch: int
    public_key: Base64Bytes


class VisitManifest(ApiModel):
    version: int
    sha256: Base64Bytes


class Visit(ApiModel):
    """What a visitor's client holds in place of the verified log (spec §9): the server's word,
    since the project is open."""

    root: Base64Bytes
    """Hash of the log's genesis record."""
    escrow: Base64Bytes
    """The escrow key the log's `escrow` record names."""
    epoch: int
    epochs: list[VisitEpoch]
    """Every epoch's public key, oldest first."""
    manifest: VisitManifest | None
    """The latest published manifest version and the SHA-256 of its text."""
    wrap: EpochWrap
    """The current epoch key sealed to the caller's X25519 key (purpose `epoch-key`), and the
    chain below it."""


async def _visit_wrap(
    db: AsyncSession, project: Project, key: bytes, user: User
) -> tuple[list[KeyEpoch], EpochWrap]:
    epochs = list(
        await db.scalars(
            select(KeyEpoch).where(KeyEpoch.project_id == project.id).order_by(KeyEpoch.epoch)
        )
    )
    current = next((row for row in epochs if row.epoch == project.epoch), None)
    if current is None or current.escrow is None or user.x25519_public is None:
        raise ProblemError(409, "no-wrap", "The project key cannot be shared with you yet.")
    state = await log.log_state(db, project.id)
    if state is None:
        raise ProblemError(409, "no-wrap", "The project key cannot be shared with you yet.")
    epoch_key = open_key(
        key,
        current.escrow,
        purpose="bound-epoch-key",
        subject_id=str(project.id),
        epoch=project.epoch,
        root=state.root,
    )
    sealed = seal_key(
        user.x25519_public,
        epoch_key,
        purpose="epoch-key",
        subject_id=str(project.id),
        epoch=project.epoch,
    )
    chain = [
        ChainEntry(epoch=row.epoch - 1, key=row.chain)
        for row in reversed(epochs)
        if row.chain is not None and row.epoch <= project.epoch
    ]
    return epochs, EpochWrap(epoch=project.epoch, key=sealed, chain=chain)


@router.get("/visit")
async def visit(
    access: Annotated[ProjectAccess, allowed(Permission.DATA_READ, visitors=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> Visit:
    """A visitor's key to a demo project, sealed from its escrow to the caller's X25519 key, and
    what its client checks it against. It records that the account opened the project
    (`project_visits`: first and last time). Members read the log and `GET …/wrap` instead (409
    `not-a-visitor`)."""
    if not access.visitor:
        raise ProblemError(409, "not-a-visitor", "Members read the log and their own wrap.")
    project = access.project
    key = escrow.private_key(settings)
    if key is None:
        raise ProblemError(409, "escrow-key-missing", "The server holds no escrow key.")
    epochs, wrap = await _visit_wrap(db, project, key, auth.user)
    state = await log.log_state(db, project.id)
    if state is None or state.escrow is None:
        raise ProblemError(409, "no-wrap", "The project key cannot be shared with you yet.")
    manifest = await db.scalar(
        select(ManifestVersion).where(
            ManifestVersion.project_id == project.id,
            ManifestVersion.version == project.manifest_version,
        )
    )
    # That this account opened this project, and when: totals for superadmins, nothing else (§9).
    current = datetime.now(UTC)
    await db.execute(
        insert(ProjectVisit)
        .values(project_id=project.id, user_id=auth.user.id, first_at=current, last_at=current)
        .on_conflict_do_update(
            index_elements=[ProjectVisit.project_id, ProjectVisit.user_id],
            set_={"last_at": current},
        )
    )
    answer = Visit(
        root=state.root,
        escrow=state.escrow,
        epoch=project.epoch,
        epochs=[VisitEpoch(epoch=row.epoch, public_key=row.public_key) for row in epochs],
        manifest=manifest and VisitManifest(version=manifest.version, sha256=manifest.sha256),
        wrap=wrap,
    )
    await db.commit()
    return answer


# --- Requests to join -------------------------------------------------------------------------


@router.post("/join-requests", status_code=204, response_class=Response)
async def request_to_join(
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ, visitors=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> Response:
    """Ask the admins of a demo project one visits to be invited (the project's admins are
    emailed); asking again changes nothing. Members get 409 `already-member`."""
    if not access.visitor:
        raise ProblemError(409, "already-member", "You are a member of this project.")
    added = await db.scalar(
        insert(JoinRequest)
        .values(project_id=access.project.id, user_id=auth.user.id)
        .on_conflict_do_nothing(index_elements=[JoinRequest.project_id, JoinRequest.user_id])
        .returning(JoinRequest.user_id)
    )
    if added is None:
        return Response(status_code=204)
    await ratelimit.hit(
        db,
        settings,
        "join-request",
        str(auth.user.id),
        JOIN_REQUESTS_PER_DAY,
        window_seconds=DAY_SECONDS,
    )
    await audit.append(
        db,
        audit.AuditAction.JOIN_REQUEST,
        actor_id=auth.user.id,
        object_id=auth.user.id,
        project_id=access.project.id,
    )
    await jobs.defer(
        db,
        send_join_request_email,
        project_id=str(access.project.id),
        user_id=str(auth.user.id),
    )
    await db.commit()
    return Response(status_code=204)


class JoinRequestOut(ApiModel):
    user_id: uuid.UUID
    email: str
    given_name: str | None
    family_name: str | None
    affiliation: str | None
    institution: str | None
    requested_at: datetime


@router.get("/join-requests")
async def list_join_requests(
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE)], db: Session
) -> list[JoinRequestOut]:
    """Demo accounts waiting to be invited, oldest first, with the profile they gave."""
    rows = await db.execute(
        select(JoinRequest, User)
        .join(User, User.id == JoinRequest.user_id)
        .where(JoinRequest.project_id == access.project.id)
        .order_by(JoinRequest.created_at, JoinRequest.user_id)
    )
    found: list[JoinRequestOut] = []
    for request, user in rows:
        profile = profile_of(user)
        found.append(
            JoinRequestOut(
                user_id=user.id,
                email=user.email,
                given_name=profile.given_name if profile else None,
                family_name=profile.family_name if profile else None,
                affiliation=profile.affiliation if profile else None,
                institution=profile.institution if profile else None,
                requested_at=request.created_at,
            )
        )
    return found


@router.delete("/join-requests/{user_id}", status_code=204, response_class=Response)
async def dismiss_join_request(
    user_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE)],
    auth: CurrentAuth,
    db: Session,
) -> Response:
    """Dismiss a request to join without inviting; inviting the person ends it too."""
    removed = await db.scalar(
        delete(JoinRequest)
        .where(JoinRequest.project_id == access.project.id, JoinRequest.user_id == user_id)
        .returning(JoinRequest.user_id)
    )
    if removed is None:
        raise ProblemError(404, "not-found", "No such request to join.")
    await audit.append(
        db,
        audit.AuditAction.JOIN_DISMISS,
        actor_id=auth.user.id,
        object_id=user_id,
        project_id=access.project.id,
    )
    await db.commit()
    return Response(status_code=204)


async def end_request(db: AsyncSession, project_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """The person was invited: their request to join is answered."""
    await db.execute(
        delete(JoinRequest).where(
            JoinRequest.project_id == project_id, JoinRequest.user_id == user_id
        )
    )


# --- The admins' email ------------------------------------------------------------------------

TEXTS = catalog(
    "join-request",
    {
        "en": {
            "subject": "Request to join {title}",
            "asked": "{who} asked to join the demo project “{title}”.",
            "invite": "To accept, invite {email} from the project's Members page at {url}; "
            "you can also dismiss the request there.",
            "button": "Open Yggdrasil",
        },
        "it": {
            "subject": "Richiesta di partecipazione a {title}",
            "asked": "{who} ha chiesto di partecipare al progetto dimostrativo “{title}”.",
            "invite": "Per accettare, invita {email} dalla pagina Membri del progetto su {url}; "
            "lì puoi anche ignorare la richiesta.",
            "button": "Apri Yggdrasil",
        },
    },
)


@jobs.app.task(
    name=JOIN_REQUEST_TASK,
    retry=procrastinate.RetryStrategy(max_attempts=4, wait=15),
)
async def send_join_request_email(project_id: str, user_id: str) -> None:
    """Tell the project's admins that a demo account asked to join, while the request stands."""
    async with jobs.session() as db:
        project = await db.get(Project, uuid.UUID(project_id))
        requester = await db.get(User, uuid.UUID(user_id))
        standing = await db.get(JoinRequest, (uuid.UUID(project_id), uuid.UUID(user_id)))
        if project is None or requester is None or standing is None:
            logger.info("Join request email dropped: the request no longer stands")
            return
        admins = list(
            await db.scalars(
                select(User)
                .join(Membership, Membership.user_id == User.id)
                .where(
                    Membership.project_id == project.id,
                    Membership.role == Role.ADMIN,
                    Membership.state == MembershipState.ACTIVE,
                )
            )
        )
        title = " ".join(project.title.split())
    profile = profile_of(requester)
    who = (
        f"{profile.given_name} {profile.family_name} ({profile.institution})"
        if profile
        else requester.email
    )
    who = " ".join(who.split())
    settings = get_settings()
    url = settings.web_origins[0]
    for admin in admins:
        language = pick(admin.locale, settings.default_locale)
        texts = TEXTS[language]
        asked = texts["asked"].format(who=who, title=title)
        invite = texts["invite"].format(email=requester.email, url=url)
        text = f"{asked}\n\n{invite}\n"
        before, link, after = mail.linked(texts["invite"], url)
        page = (
            mail.p(asked)
            + mail.button(url, texts["button"])
            + mail.small(before.format(email=requester.email), link, after)
        )
        subject = texts["subject"].format(title=title)
        msg = mail.message(
            settings,
            to=admin.email,
            subject=subject,
            headline=subject,
            text=text,
            html=page,
            locale=language,
        )
        await mail.send(settings, msg)
    logger.info("Join request email sent")
