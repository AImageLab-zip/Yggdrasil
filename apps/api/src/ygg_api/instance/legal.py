"""The notices the terms of use promise, sent by the platform (terms §"Projects end",
§"Changes"): a project's admins are told before the project ends, so that they can export what
they need, and every project's admins are told of a change to the terms at least 30 days before
it applies (sooner only when the law requires it).

A superadmin sends them from the console. Each queues one email job per recipient (the
recipient, the project and the date as arguments: plaintext metadata, spec §4), audited in the
instance chain (and the project's, for an end notice). The email names the project by its
plaintext title and links the terms of use; it carries no patient data.
"""

import logging
import uuid
from datetime import UTC, date, datetime, timedelta
from typing import Annotated

import procrastinate
from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import Select, select

from ygg_api import audit, jobs, mail
from ygg_api.auth.models import User, UserStatus
from ygg_api.auth.sessions import Superadmin
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.i18n import catalog, format_date, pick
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings, get_settings

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin", tags=["admin"])

SEND_TASK = "instance.send_legal_notice"

TEXTS = catalog(
    "legal-notices",
    {
        "en": {
            "end.subject": "Your project ends on {when}: {name}",
            "end.headline": "Your project {name} ends on {when}",
            "end.data": "Its data is then deleted for good.",
            "end.export": "Export what you need before then (the project's Export page).",
            "terms.subject": "The terms of use change on {when}",
            "terms.what": "What changes: {summary}",
            "terms.link": "The terms of use: {url}",
            "why": "You get this email as an admin of a project on this service.",
        },
        "it": {
            "end.subject": "Il tuo progetto termina il {when}: {name}",
            "end.headline": "Il tuo progetto {name} termina il {when}",
            "end.data": "I suoi dati vengono poi eliminati definitivamente.",
            "end.export": "Esporta ciò che ti serve prima di allora (pagina Esportazione del "
            "progetto).",
            "terms.subject": "Le condizioni d'uso cambiano il {when}",
            "terms.what": "Che cosa cambia: {summary}",
            "terms.link": "Le condizioni d'uso: {url}",
            "why": "Ricevi questa email come amministratore di un progetto su questo servizio.",
        },
    },
)
TERMS_NOTICE_DAYS = 30
"""How long before a terms change applies its notice must go out (terms of use, "Changes")."""
MAX_AHEAD = timedelta(days=2 * 366)


class EndNotice(ApiModel):
    ends_on: date
    """The day the project ends (its data is then deleted): today or later, within two years."""


class TermsNotice(ApiModel):
    effective_on: date
    """The day the new terms apply: at least 30 days ahead, unless `requiredByLaw`."""
    required_by_law: bool = False
    """The law requires the change sooner than 30 days (the terms allow it)."""
    summary: Annotated[str, Field(min_length=1, max_length=2000)]
    """What changes, in a few lines: the email quotes it (instance metadata, no patient data)."""


class NoticeSent(ApiModel):
    recipients: int
    """How many people the notice is emailed to."""


def _admins() -> Select[uuid.UUID]:
    """Projects' active admins whose accounts are active."""
    return (
        select(Membership.user_id)
        .join(User, User.id == Membership.user_id)
        .where(
            Membership.role == "admin",
            Membership.state == MembershipState.ACTIVE,
            User.status == UserStatus.ACTIVE,
        )
    )


def _check_date(day: date, *, earliest: date, what: str) -> None:
    today = datetime.now(UTC).date()
    if day < earliest or day > today + MAX_AHEAD:
        raise ProblemError(
            422,
            "invalid-date",
            f"{what} must be between {earliest.isoformat()} and two years from today.",
        )


@router.post("/projects/{project_id}/end-notice")
async def send_end_notice(
    project_id: uuid.UUID, body: EndNotice, auth: Superadmin, db: Session
) -> NoticeSent:
    """Email the project's active admins that it ends on `endsOn`, so that they can export what
    they need first (the terms' promise). Audited `project.end-notice` in the project's chain
    and the instance's."""
    project = await db.get(Project, project_id)
    if project is None:
        raise ProblemError(404, "not-found", "No such project.")
    _check_date(body.ends_on, earliest=datetime.now(UTC).date(), what="The end date")
    recipients = sorted(set(await db.scalars(_admins().where(Membership.project_id == project.id))))
    for user_id in recipients:
        await jobs.defer(
            db,
            send_legal_notice,
            user_id=str(user_id),
            kind="end",
            day=body.ends_on.isoformat(),
            project_id=str(project.id),
        )
    await audit.append(
        db,
        audit.AuditAction.PROJECT_END_NOTICE,
        actor_id=auth.user.id,
        object_id=project.id,
        project_id=project.id,
        instance=True,
    )
    await db.commit()
    return NoticeSent(recipients=len(recipients))


@router.post("/terms-notice")
async def send_terms_notice(body: TermsNotice, auth: Superadmin, db: Session) -> NoticeSent:
    """Email the admins of every project that the terms of use change on
    `effectiveOn`, with `summary` (the terms' promise). Audited `instance.terms-notice`."""
    today = datetime.now(UTC).date()
    earliest = today if body.required_by_law else today + timedelta(days=TERMS_NOTICE_DAYS)
    _check_date(body.effective_on, earliest=earliest, what="The date the new terms apply")
    recipients = sorted(set(await db.scalars(_admins())))
    for user_id in recipients:
        await jobs.defer(
            db,
            send_legal_notice,
            user_id=str(user_id),
            kind="terms",
            day=body.effective_on.isoformat(),
            summary=body.summary,
        )
    await audit.append(
        db,
        audit.AuditAction.INSTANCE_TERMS_NOTICE,
        actor_id=auth.user.id,
        object_id=None,
        instance=True,
    )
    await db.commit()
    return NoticeSent(recipients=len(recipients))


def terms_url(settings: Settings) -> str | None:
    """Where the terms of use are, as the web app links them."""
    if settings.terms_url:
        return settings.terms_url
    return f"{settings.site_url.rstrip('/')}/terms/" if settings.site_url else None


@jobs.app.task(name=SEND_TASK, retry=procrastinate.RetryStrategy(max_attempts=4, wait=15))
async def send_legal_notice(
    user_id: str,
    kind: str,
    day: str,
    project_id: str | None = None,
    summary: str | None = None,
) -> None:
    """One notice to one person, unless their account is no longer active (or, for an end
    notice, the project is gone or they are no longer its admin)."""
    async with jobs.session() as db:
        recipient = (
            await db.execute(
                select(User.email, User.locale).where(
                    User.id == uuid.UUID(user_id), User.status == UserStatus.ACTIVE
                )
            )
        ).one_or_none()
        to, chosen = recipient if recipient else (None, None)
        title = None
        if kind == "end" and project_id is not None:
            found = (
                await db.execute(
                    select(Project.title)
                    .join(Membership, Membership.project_id == Project.id)
                    .where(
                        Project.id == uuid.UUID(project_id),
                        Membership.user_id == uuid.UUID(user_id),
                        Membership.role == "admin",
                        Membership.state == MembershipState.ACTIVE,
                    )
                )
            ).one_or_none()
            title = found[0] if found else None
    if to is None or (kind == "end" and title is None):
        logger.info("Legal notice dropped: the recipient or the project is gone")
        return
    settings = get_settings()
    locale = pick(chosen, settings.default_locale)
    texts = TEXTS[locale]
    when = format_date(date.fromisoformat(day), locale)
    link = terms_url(settings)
    if kind == "end":
        name = " ".join((title or "").split())
        subject = texts["end.subject"].format(when=when, name=name)
        headline = texts["end.headline"].format(name=name, when=when)
        lines = [texts["end.data"], texts["end.export"]]
    else:
        subject = headline = texts["terms.subject"].format(when=when)
        lines = [texts["terms.what"].format(summary=summary)]
    page = "".join(mail.p(line) for line in lines)
    if link:
        lines.append(texts["terms.link"].format(url=link))
        page += mail.p(*mail.linked(texts["terms.link"], link))
    text = "\n\n".join([*lines, texts["why"]]) + "\n"
    msg = mail.message(
        settings,
        to=to,
        subject=subject,
        headline=headline,
        text=text,
        html=page + mail.small(texts["why"]),
        locale=locale,
    )
    await mail.send(settings, msg)
    logger.info("Legal notice sent", extra={"kind": kind})
