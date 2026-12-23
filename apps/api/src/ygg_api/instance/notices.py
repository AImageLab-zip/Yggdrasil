"""Superadmins' notices of new project requests (spec §13).

A verified request (``POST /v1/project-requests``) queues one job, ``instance.notify_request``,
whatever the number of superadmins, so the public route does the same work every time. The job
queues one email per active superadmin who has not opted out (``users.request_notices``), and
each email job checks again, when it sends, that the request still exists and that its
recipient is still an active superadmin who wants notices.

The console's unread count is per superadmin: the requests still `pending` that arrived after
they last opened the inbox (``users.requests_seen_at``, set by ``POST …/seen``).

Notices carry the request's plaintext metadata (spec §4: title, requester, institution), never
patient data, and link to the request in the console.
"""

import html
import logging
import uuid
from email.message import EmailMessage

import procrastinate
from fastapi import APIRouter, Response
from sqlalchemy import ColumnElement, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import jobs, mail
from ygg_api.auth.models import User, UserStatus
from ygg_api.auth.sessions import AppSettings, Superadmin
from ygg_api.db import Session
from ygg_api.i18n import Locale, catalog, pick
from ygg_api.instance.models import ProjectRequest, RequestStatus
from ygg_api.projects import escrow
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings, get_settings

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin", tags=["admin"])

NOTIFY_TASK = "instance.notify_request"
SEND_TASK = "instance.send_request_notice"

TEXTS = catalog(
    "request-notices",
    {
        "en": {
            "subject": "New project request: {title}",
            "arrived": "A new project request arrived: “{title}”, from {who}.",
            "open": "Open it in the console:",
            "button": "Open the request",
            "why": "You get these emails as a superadmin of this instance. Turn them off on the "
            "console's Requests page.",
            "digest.subject": "Project requests: {count}",
            "digest.count.one": "{count} new project request",
            "digest.count.other": "{count} new project requests",
            "digest.arrived": "{count} arrived since your last digest and are still pending:",
            "digest.line": "“{title}”, from {who}",
            "digest.more": "…and {more} more.",
            "digest.open": "Open the inbox in the console:",
            "digest.button": "Open the inbox",
            "digest.why": "You get this digest once a day as a superadmin of this instance. "
            "Change it on the console's Requests page.",
        },
        "it": {
            "subject": "Nuova richiesta di progetto: {title}",
            "arrived": "È arrivata una nuova richiesta di progetto: “{title}”, da {who}.",
            "open": "Aprila nella console:",
            "button": "Apri la richiesta",
            "why": "Ricevi queste email come superamministratore di questa istanza. Disattivale "
            "nella pagina Richieste della console.",
            "digest.subject": "Richieste di progetto: {count}",
            "digest.count.one": "{count} nuova richiesta di progetto",
            "digest.count.other": "{count} nuove richieste di progetto",
            "digest.arrived": "{count} dal tuo ultimo riepilogo, ancora in attesa:",
            "digest.line": "“{title}”, da {who}",
            "digest.more": "…e altre {more}.",
            "digest.open": "Apri la casella delle richieste nella console:",
            "digest.button": "Apri la casella delle richieste",
            "digest.why": "Ricevi questo riepilogo una volta al giorno come superamministratore "
            "di questa istanza. Modificalo nella pagina Richieste della console.",
        },
    },
)


# --- Jobs -------------------------------------------------------------------------------------


def _recipients(*, digest: bool = False) -> list[ColumnElement[bool]]:
    """Active superadmins who want notices: one email per request, or (``digest``) a daily
    digest."""
    return [
        User.is_superadmin.is_(True),
        User.status == UserStatus.ACTIVE,
        User.request_notices.is_(True),
        User.request_digest.is_(digest),
    ]


@jobs.app.task(name=NOTIFY_TASK, retry=procrastinate.RetryStrategy(max_attempts=4, wait=15))
async def notify_request(request_id: str) -> None:
    """Queue one notice per superadmin who wants them, for the request ``request_id``."""
    async with jobs.session() as db:
        if await db.get(ProjectRequest, uuid.UUID(request_id)) is None:
            logger.info("Request notices dropped: the request no longer exists")
            return
        recipients = list(await db.scalars(select(User.id).where(*_recipients())))
        for user_id in recipients:
            await jobs.defer(db, send_request_notice, user_id=str(user_id), request_id=request_id)
        await db.commit()
    logger.info("Request notices queued", extra={"recipients": len(recipients)})


@jobs.app.task(name=SEND_TASK, retry=procrastinate.RetryStrategy(max_attempts=4, wait=15))
async def send_request_notice(user_id: str, request_id: str) -> None:
    """Email one superadmin about a new request, unless the request is gone or they no longer
    want notices (opted out, suspended or no longer a superadmin)."""
    async with jobs.session() as db:
        row = await db.get(ProjectRequest, uuid.UUID(request_id))
        found = (
            await db.execute(
                select(User.email, User.locale).where(User.id == uuid.UUID(user_id), *_recipients())
            )
        ).one_or_none()
    if row is None or found is None:
        logger.info("Request notice dropped: the request or the recipient's opt-in is gone")
        return
    to, chosen = found
    settings = get_settings()
    locale = pick(chosen, settings.default_locale)
    texts = TEXTS[locale]
    url = f"{settings.web_origins[0]}/admin/requests/{row.id}"
    title = " ".join(row.project_title.split())  # No line breaks in headers.
    who = f"{row.requester_name} ({row.institution}, {row.email})"
    arrived = texts["arrived"].format(title=title, who=who)
    text = f"{arrived}\n\n{texts['open']} {url}\n\n{texts['why']}\n"
    page = (
        f"<p>{html.escape(arrived)}</p>{mail.button(url, texts['button'])}"
        f'<p>{html.escape(texts["open"])} <a href="{html.escape(url)}">{html.escape(url)}</a></p>'
        f"<p>{html.escape(texts['why'])}</p>"
    )
    subject = texts["subject"].format(title=title)
    msg = mail.message(settings, to=to, subject=subject, text=text, html=page, locale=locale)
    await mail.send(settings, msg)
    logger.info("Request notice sent")


DIGEST_TASK = "instance.send_request_digests"
DIGEST_LIMIT = 50
"""Requests a digest lists by title; it counts the rest."""


@jobs.app.periodic(cron="7 7 * * *")
@jobs.app.task(name=DIGEST_TASK, **jobs.alone(DIGEST_TASK))
async def send_request_digests(timestamp: int) -> int:
    """Once a day: each superadmin who chose the digest gets it (`send_digests`)."""
    del timestamp
    async with jobs.session() as db:
        return await send_digests(db, get_settings())


async def send_digests(db: AsyncSession, settings: Settings) -> int:
    """Each superadmin who chose the digest gets one email listing the requests still
    pending that arrived since their last digest (or since they chose it), if any. Commits per
    recipient; returns how many digests were sent."""
    sent = 0
    recipients = list(
        (
            await db.execute(
                select(User.id, User.email, User.locale, User.request_digest_at).where(
                    *_recipients(digest=True)
                )
            )
        ).all()
    )
    for user_id, to, chosen, since in recipients:
        query = select(ProjectRequest).where(ProjectRequest.status == RequestStatus.PENDING)
        if since is not None:
            query = query.where(ProjectRequest.created_at > since)
        rows = list(await db.scalars(query.order_by(ProjectRequest.created_at)))
        await db.execute(
            update(User).where(User.id == user_id).values(request_digest_at=func.now())
        )
        await db.commit()
        if not rows:
            continue
        await mail.send(
            settings, _digest(settings, to, pick(chosen, settings.default_locale), rows)
        )
        sent += 1
    logger.info("Request digests sent", extra={"digests": sent})
    return sent


def _digest(
    settings: Settings, to: str, locale: Locale, rows: list[ProjectRequest]
) -> EmailMessage:
    texts = TEXTS[locale]
    inbox = f"{settings.web_origins[0]}/admin/requests"
    shown = rows[:DIGEST_LIMIT]
    lines = [
        texts["digest.line"].format(
            title=" ".join(row.project_title.split()),
            who=f"{row.requester_name} ({row.institution}, {row.email})",
        )
        for row in shown
    ]
    more = len(rows) - len(shown)
    count = texts["digest.count.one" if len(rows) == 1 else "digest.count.other"].format(
        count=len(rows)
    )
    arrived = texts["digest.arrived"].format(count=count)
    tail = texts["digest.more"].format(more=more) if more else ""
    text = (
        f"{arrived}\n\n"
        + "\n".join(f"- {line}" for line in lines)
        + (f"\n{tail}" if tail else "")
        + f"\n\n{texts['digest.open']} {inbox}\n\n{texts['digest.why']}\n"
    )
    page = (
        f"<p>{html.escape(arrived)}</p><ul>"
        + "".join(f"<li>{html.escape(line)}</li>" for line in lines)
        + "</ul>"
        + (f"<p>{html.escape(tail)}</p>" if tail else "")
        + mail.button(inbox, texts["digest.button"])
        + f'<p>{html.escape(texts["digest.open"])} <a href="{html.escape(inbox)}">'
        f"{html.escape(inbox)}</a></p>"
        f"<p>{html.escape(texts['digest.why'])}</p>"
    )
    subject = texts["digest.subject"].format(count=count)
    return mail.message(settings, to=to, subject=subject, text=text, html=page, locale=locale)


# --- Routes -----------------------------------------------------------------------------------


class ConsoleSettings(ApiModel):
    """The signed-in superadmin's own console settings and counts."""

    request_notices: bool
    """Emailed when a verified project request arrives."""
    request_digest: bool
    """Those emails come as one daily digest instead of one per request."""
    feedback_notices: bool
    """Emailed when someone sends feedback."""
    unread_requests: int
    """Pending requests that arrived after this superadmin last opened the inbox."""
    open_requests: int
    """Requests waiting for a decision (pending or details requested): the rail's count."""
    server_encryption: bool
    """Whether this server holds a key for server-encrypted projects (YGG_OPEN_PROJECTS_KEY):
    without one, only end-to-end encrypted projects can be created."""
    request_reply_to: str | None
    """Where requesters' answers go (`YGG_PROJECT_REQUESTS_REPLY_TO`); asking for details is
    refused while it is unset."""


class ConsoleSettingsChange(ApiModel):
    request_notices: bool | None = None
    """Turn the emails about new project requests on or off for this account."""
    request_digest: bool | None = None
    """One daily digest instead of one email per request."""
    feedback_notices: bool | None = None
    """Turn the emails about new feedback on or off for this account."""


async def _settings(db: AsyncSession, user_id: uuid.UUID, settings: Settings) -> ConsoleSettings:
    notices, digest, feedback, seen = (
        await db.execute(
            select(
                User.request_notices,
                User.request_digest,
                User.feedback_notices,
                User.requests_seen_at,
            ).where(User.id == user_id)
        )
    ).one()
    unread = select(func.count()).where(ProjectRequest.status == RequestStatus.PENDING)
    if seen is not None:
        unread = unread.where(ProjectRequest.created_at > seen)
    waiting = select(func.count()).where(
        ProjectRequest.status.in_((RequestStatus.PENDING, RequestStatus.DETAILS_REQUESTED))
    )
    return ConsoleSettings(
        request_notices=notices,
        request_digest=digest,
        feedback_notices=feedback,
        unread_requests=await db.scalar(unread) or 0,
        open_requests=await db.scalar(waiting) or 0,
        server_encryption=escrow.public_key(settings) is not None,
        request_reply_to=settings.project_requests_reply_to,
    )


@router.get("/me")
async def get_console_settings(
    auth: Superadmin, db: Session, settings: AppSettings
) -> ConsoleSettings:
    """Whether the caller gets request notices, how many requests they have not seen and how
    many wait, and where requesters' answers go."""
    return await _settings(db, auth.user.id, settings)


@router.patch("/me")
async def change_console_settings(
    body: ConsoleSettingsChange, auth: Superadmin, db: Session, settings: AppSettings
) -> ConsoleSettings:
    """Change the caller's own console settings (an account setting: not audited)."""
    if body.request_notices is not None:
        await db.execute(
            update(User).where(User.id == auth.user.id).values(request_notices=body.request_notices)
        )
    if body.feedback_notices is not None:
        await db.execute(
            update(User)
            .where(User.id == auth.user.id)
            .values(feedback_notices=body.feedback_notices)
        )
    if body.request_digest is not None:
        # The first digest lists what arrives from now on.
        await db.execute(
            update(User)
            .where(User.id == auth.user.id, User.request_digest.is_not(body.request_digest))
            .values(request_digest=body.request_digest, request_digest_at=func.now())
        )
    await db.commit()
    return await _settings(db, auth.user.id, settings)


@router.post("/project-requests/seen", status_code=204, response_class=Response)
async def mark_requests_seen(auth: Superadmin, db: Session) -> Response:
    """The caller opened the inbox: requests received until now are no longer unread for them."""
    await db.execute(
        update(User).where(User.id == auth.user.id).values(requests_seen_at=func.now())
    )
    await db.commit()
    return Response(status_code=204)
