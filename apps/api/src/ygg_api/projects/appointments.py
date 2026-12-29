"""An admin a superadmin appointed (``instance.actions.appoint_admin``), told at once to who can
judge it, with a way to take it back.

Appointing somebody takes a superadmin's session and no further code (owner decision of 29 December
2026), and an admin of a server-encrypted project opens its data. So every superadmin, the one who
did it included, and every admin of the project get an email when it happens. Its button opens a
page that takes the appointment back, signed in or not: the link carries the server's MAC of that
person, that project and the role they had, for ``VALID``, and is good for nothing else. The token
is in the link's fragment, and only a press of the page's button sends it, since mail scanners open
links.
"""

import hashlib
import hmac
import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated

import procrastinate
from fastapi import APIRouter, Request, Response
from pydantic import StringConstraints
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs, mail
from ygg_api.auth import ratelimit
from ygg_api.auth.models import User, UserStatus
from ygg_api.auth.sessions import AppSettings, client_network
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.i18n import catalog, format_datetime, pick
from ygg_api.projects import log, notices, server
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings, get_settings

VALID = timedelta(days=7)
TASK = "projects.send_appointment_email"

router = APIRouter(prefix="/appointments", tags=["projects"])
logger = logging.getLogger(__name__)


# --- The link -------------------------------------------------------------------------------------


def _mac(settings: Settings, body: str) -> str:
    key = hmac.digest(
        settings.auth_pepper.get_secret_value().encode(), b"appointment", hashlib.sha256
    )
    return hmac.digest(key, body.encode(), hashlib.sha256).hex()


def undo_token(
    settings: Settings, project_id: uuid.UUID, user_id: uuid.UUID, was: str | None, at: datetime
) -> str:
    """What the email's link carries: whom to take back where, what they were before, until when."""
    body = f"{project_id}.{user_id}.{was or ''}.{int((at + VALID).timestamp())}"
    return f"{body}.{_mac(settings, body)}"


def _named(settings: Settings, token: str) -> tuple[uuid.UUID, uuid.UUID, str | None]:
    body, _, mac = token.rpartition(".")
    if not hmac.compare_digest(_mac(settings, body), mac):
        raise ProblemError(404, "not-found", "This link is not valid.")
    project_id, user_id, was, until = body.split(".")
    if int(until) < datetime.now(UTC).timestamp():
        raise ProblemError(410, "link-expired", "This link was good for a week.")
    return uuid.UUID(project_id), uuid.UUID(user_id), was or None


class Undo(ApiModel):
    token: Annotated[str, StringConstraints(max_length=300)]
    """What the link of the "has a new admin" email carries."""


@router.post("/undo", status_code=204, response_class=Response)
async def undo_appointment(
    body: Undo, request: Request, db: Session, settings: AppSettings
) -> Response:
    """Take back an admin a superadmin appointed: they get the role they had, or leave the project.
    The link of the email about it is the credential (404 when it is not the server's, 410
    `link-expired` after a week). Again, or once they are no admin any more, it changes nothing."""
    await ratelimit.hit(
        db, settings, "appointment-undo-ip", client_network(request), settings.auth_requests_per_ip
    )
    try:
        project_id, user_id, was = _named(settings, body.token)
    except ProblemError:
        await db.commit()
        raise
    project = await db.scalar(select(Project).where(Project.id == project_id).with_for_update())
    user = await db.get(User, user_id)
    if project is not None and user is not None:
        state = await log.log_state(db, project.id)
        if state is not None and await server.take_back(db, settings, project, state, user, was):
            await audit.append(
                db,
                audit.AuditAction.MEMBER_APPOINT_UNDO,
                actor_id=None,
                object_id=user.id,
                project_id=project.id,
                instance=True,
            )
    await db.commit()
    return Response(status_code=204)


# --- The email ------------------------------------------------------------------------------------

TEXTS = catalog(
    "appointments",
    {
        "en": {
            "subject": "{title} has a new admin",
            "body": "An operator made {person} ({email}) an admin of the Yggdrasil project "
            "“{title}”, {when}. They can now open its data and manage it.",
            "right": "If that is right, nothing else is needed.",
            "wrong": "If not, take it back here, within a week, and tell the operator of this "
            "installation: someone else may be using their account.",
            "button": "Remove this admin",
        },
        "it": {
            "subject": "{title} ha un nuovo amministratore",
            "body": "Un gestore ha reso {person} ({email}) amministratore del progetto Yggdrasil "
            "“{title}” il {when}. Ora può aprirne i dati e gestirlo.",
            "right": "Se è corretto, non serve altro.",
            "wrong": "Altrimenti annullalo da qui, entro una settimana, e avvisa il gestore di "
            "questa installazione: qualcun altro potrebbe usare il suo account.",
            "button": "Rimuovi questo amministratore",
        },
    },
)


async def announce(db: AsyncSession, project: Project, person: User, *, was: str | None) -> None:
    """Queue the email to every superadmin and every admin of the project but the new one, in the
    caller's transaction."""
    admins = select(Membership.user_id).where(
        Membership.project_id == project.id,
        Membership.role == Role.ADMIN,
        Membership.state == MembershipState.ACTIVE,
    )
    told = await db.scalars(
        select(User.id)
        .where(
            User.status == UserStatus.ACTIVE,
            User.id != person.id,
            or_(User.is_superadmin.is_(True), User.id.in_(admins)),
        )
        .order_by(User.id)
    )
    for user_id in told:
        await jobs.defer(
            db,
            send_appointment_email,
            user_id=str(user_id),
            project_id=str(project.id),
            person_id=str(person.id),
            was=was,
            at=datetime.now(UTC).isoformat(),
        )


@jobs.app.task(name=TASK, retry=procrastinate.RetryStrategy(max_attempts=4, wait=15))
async def send_appointment_email(
    user_id: str, project_id: str, person_id: str, was: str | None, at: str
) -> None:
    """Tell one person of an admin a superadmin appointed, with the way to take it back."""
    async with jobs.session() as db:
        project = await db.get(Project, uuid.UUID(project_id))
        person = await db.get(User, uuid.UUID(person_id))
        to = await db.get(User, uuid.UUID(user_id))
    if project is None or person is None or to is None:
        logger.info("Appointment email dropped: the project or an account is gone")
        return
    settings = get_settings()
    locale = pick(to.locale, settings.default_locale)
    texts, moment = TEXTS[locale], datetime.fromisoformat(at)
    title = " ".join(project.title.split())  # No line breaks in headers.
    body = texts["body"].format(
        person=notices.person_name(person),
        email=person.email,
        title=title,
        when=format_datetime(moment, locale),
    )
    # In the fragment, so the token reaches no server log on the way.
    token = undo_token(settings, project.id, person.id, was, moment)
    url = f"{settings.web_origins[0]}/remove-admin#{token}"
    text = f"{body}\n\n{texts['right']}\n\n{texts['wrong']}\n{url}\n"
    page = (
        mail.p(body)
        + mail.p(texts["right"])
        + mail.p(texts["wrong"])
        + mail.button(url, texts["button"])
    )
    subject = texts["subject"].format(title=title)
    msg = mail.message(
        settings,
        to=to.email,
        subject=subject,
        headline=subject,
        text=text,
        html=page,
        locale=locale,
    )
    await mail.send(settings, msg)
    logger.info("Appointment email sent")
