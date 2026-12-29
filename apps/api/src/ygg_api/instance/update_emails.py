"""Emails about updates, written by a superadmin for the people they pick (spec §13).

Plain text with links, in English and, if they wrote it, Italian. Nothing is sent by itself: a
superadmin picks accounts and sends the text to them (``POST …/send``), with a new code from their
authenticator app (``assurance.require_fresh``). They may have it sent to themselves first
(``POST …/test``).

**Who can get it:** active accounts, but for the people who stopped these emails
(``auth.updates``). Who never said anything about them can: the email then gives the true reason,
that they have an account. The page asks for the accounts (`GET /v1/admin/users`) and the superadmin
picks; here it is decided again, whoever cannot get it is left out and counted in the answer, and
each job looks once more as its email goes out.

**Nobody gets a text twice**, the English one deciding: ``update_email_recipients`` keeps who each
sending was for, and those who got it, or are about to, are left out of the next. Other people can
get the same text later.

Each person has a message and a job of their own, in a queue of their own (``jobs.BULK_QUEUE``) that
sends one at a time and ``PACE_SECONDS`` apart, so that sign-in codes are held back neither here nor
by a mail server that limits its senders.

Every email says why it came and carries the link that stops them, and the headers for the button
mail programs show (RFC 8058). The text is quoted in the HTML part, never taken as HTML.

The audit event names the sending and the number of people, never who.
"""

import html
import logging
import re
import uuid
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from typing import Annotated, Any, Literal, Self

import procrastinate
from fastapi import APIRouter, Response
from pydantic import AfterValidator, Field, StringConstraints, model_validator
from sqlalchemy import (
    Boolean,
    ColumnElement,
    delete,
    literal_column,
    not_,
    or_,
    select,
    text,
    update,
)
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs, mail
from ygg_api.auth import assurance, updates
from ygg_api.auth.models import User, UserStatus
from ygg_api.auth.sessions import Superadmin
from ygg_api.auth.users import AccountProfile, UpdatesChoice, profile_of
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.i18n import Locale, catalog, pick
from ygg_api.instance.models import UpdateEmail, UpdateEmailRecipient
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings, get_settings

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin/update-emails", tags=["admin"])

TASK = "instance.send_update_email"
PACE_SECONDS = 2
"""How far apart the emails of one message are."""
UNSENT_KEPT = timedelta(days=30)
"""How long a text that was only tested is kept."""
SHOWN = 50
MAX_PICKED = 10_000

TEXTS = catalog(
    "update-email",
    {
        "en": {
            "test": "[Test] {subject}",
            "why": "You get this email because you asked to be told about updates to Yggdrasil.",
            "why_account": "You get this email because you have an account on Yggdrasil.",
            "stop": "Stop these emails",
        },
        "it": {
            "test": "[Prova] {subject}",
            "why": "Ricevi questa email perché hai chiesto di essere avvisato degli aggiornamenti "
            "di Yggdrasil.",
            "why_account": "Ricevi questa email perché hai un account su Yggdrasil.",
            "stop": "Non ricevere più queste email",
        },
    },
)


# --- What a superadmin writes ---------------------------------------------------------------------

# Everything str.splitlines breaks at but \n, and the other control characters: a header takes no
# line break and PostgreSQL no NUL.
_SEPARATORS = "\N{LINE SEPARATOR}\N{PARAGRAPH SEPARATOR}"
_CONTROL = re.compile(rf"[\x00-\x09\x0b-\x1f\x7f-\x9f{_SEPARATORS}]")


def _one_line(value: str) -> str:
    if "\n" in value or _CONTROL.search(value):
        raise ValueError("One line, without control characters")
    return value


def _plain(value: str) -> str:
    value = value.replace("\r\n", "\n").replace("\t", " ")
    if _CONTROL.search(value):
        raise ValueError("Control characters are not allowed")
    return "\n".join(line.rstrip() for line in value.split("\n")).strip()


Subject = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=150),
    AfterValidator(_one_line),
]
Body = Annotated[str, AfterValidator(_plain), Field(min_length=1, max_length=10_000)]


class UpdateEmailText(ApiModel):
    subject: Subject
    text: Body
    """Plain text; an empty line starts a paragraph, and http and https addresses become links."""
    subject_it: Subject | None = None
    text_it: Body | None = None
    """For the people whose language is Italian; the others, and everybody without it, get the
    English one."""

    @model_validator(mode="after")
    def _whole(self) -> Self:
        if (self.subject_it is None) != (self.text_it is None):
            raise ValueError("The Italian version needs both a subject and a text")
        if not self.text or self.text_it == "":
            raise ValueError("The text is empty")
        return self


class UpdateEmailOut(ApiModel):
    id: uuid.UUID
    subject: str
    text: str
    subject_it: str | None
    text_it: str | None
    sent_at: datetime
    sent_by: str | None
    """The email of the superadmin who sent it; null once their account is gone."""
    recipients: int
    """How many people it was for when it was sent."""
    delivered: int
    """How many emails have gone out so far."""


class UpdateEmailSent(UpdateEmailOut):
    skipped: int
    """How many of the accounts it was asked for were left out: their person stopped these emails or
    already got this text, or the account is not active any more."""


class UpdateEmailPerson(ApiModel):
    """An account that an email was for."""

    id: uuid.UUID
    email: str
    profile: AccountProfile | None
    sent_at: datetime | None
    """When their email went out."""
    waiting: bool
    """It is still to go out. Neither sent nor waiting: they stopped the emails first, or the mail
    server refused it, and the same text can go to them again."""


class UpdateEmailSend(UpdateEmailText):
    user_ids: Annotated[list[uuid.UUID], Field(min_length=1, max_length=MAX_PICKED)]
    """The accounts it is for."""


def _out(row: UpdateEmail, sent_by: str | None) -> dict[str, Any]:
    return {
        "id": row.id,
        "subject": row.subject,
        "text": row.text,
        "subject_it": row.subject_it,
        "text_it": row.text_it,
        "sent_at": row.sent_at,
        "sent_by": sent_by,
        "recipients": row.recipients or 0,
        "delivered": row.delivered,
    }


def _waiting() -> ColumnElement[bool]:
    """Whether a recipient's job is still to run or running."""
    return literal_column(
        "EXISTS (SELECT 1 FROM procrastinate_jobs WHERE task_name = 'instance.send_update_email'"
        " AND status IN ('todo', 'doing') AND args->>'test' IS NULL"
        " AND args->>'email_id' = update_email_recipients.email_id::text"
        " AND args->>'user_id' = update_email_recipients.user_id::text)",
        Boolean(),
    )


async def _got(db: AsyncSession, subject: str, body: str) -> set[uuid.UUID]:
    """Who got this English text, whatever the Italian one, or is about to."""
    return set(
        await db.scalars(
            select(UpdateEmailRecipient.user_id)
            .join(UpdateEmail, UpdateEmail.id == UpdateEmailRecipient.email_id)
            .where(
                UpdateEmail.subject == subject,
                UpdateEmail.text == body,
                or_(UpdateEmailRecipient.sent_at.is_not(None), _waiting()),
            )
        )
    )


def _new(body: UpdateEmailText, **fields: Any) -> UpdateEmail:
    return UpdateEmail(
        id=uuid.uuid7(),
        subject=body.subject,
        text=body.text,
        subject_it=body.subject_it,
        text_it=body.text_it,
        **fields,
    )


@router.get("")
async def list_update_emails(_: Superadmin, db: Session) -> list[UpdateEmailOut]:
    """What was sent, latest first."""
    rows = await db.execute(
        select(UpdateEmail, User.email)
        .outerjoin(User, User.id == UpdateEmail.sent_by)
        .where(UpdateEmail.sent_at.is_not(None))
        .order_by(UpdateEmail.sent_at.desc())
        .limit(SHOWN)
    )
    return [UpdateEmailOut(**_out(row, by)) for row, by in rows]


@router.get("/{email_id}/people")
async def list_update_email_people(
    email_id: uuid.UUID, _: Superadmin, db: Session
) -> list[UpdateEmailPerson]:
    """Who an email was for, by email address, without the accounts deleted since."""
    rows = await db.execute(
        select(User, UpdateEmailRecipient.sent_at, _waiting())
        .select_from(UpdateEmailRecipient)
        .join(User, User.id == UpdateEmailRecipient.user_id)
        .where(UpdateEmailRecipient.email_id == email_id)
        .order_by(User.email)
    )
    return [
        UpdateEmailPerson(
            id=user.id,
            email=user.email,
            profile=profile_of(user),
            sent_at=sent_at,
            waiting=waiting and sent_at is None,
        )
        for user, sent_at, waiting in rows
    ]


@router.post("/test", status_code=204, response_class=Response)
async def test_update_email(body: UpdateEmailText, auth: Superadmin, db: Session) -> Response:
    """Have this text emailed to oneself, each version written. Nobody has to before sending it."""
    current = datetime.now(UTC)
    await db.execute(
        delete(UpdateEmail).where(
            UpdateEmail.sent_at.is_(None), UpdateEmail.tested_at < current - UNSENT_KEPT
        )
    )
    row = _new(body, tested_at=current)
    db.add(row)
    versions: list[Locale] = ["en", "it"] if body.text_it else ["en"]
    for version in versions:
        await jobs.defer(
            db, send_update_email, email_id=str(row.id), user_id=str(auth.user.id), test=version
        )
    await db.commit()
    return Response(status_code=204)


@router.post("/send")
async def send_update_email_to_people(
    body: UpdateEmailSend, auth: Superadmin, db: Session
) -> UpdateEmailSent:
    """Send a text to these accounts, each their own email. Left out and counted (`skipped`): who
    stopped these emails, who already got this text and accounts not active (409 `nobody-left` when
    that is everybody). It takes a new code from the authenticator app (403
    `second-step-required`), and is audited `instance.update-email`."""
    assurance.require_fresh(auth.user, auth.session)
    # One at a time, so that a text pressed twice goes to nobody twice.
    await db.execute(text("SELECT pg_advisory_xact_lock(hashtext('update-emails'))"))
    picked = set(body.user_ids)
    allowed = set(
        await db.scalars(
            select(User.id).where(
                User.id.in_(picked), User.status == UserStatus.ACTIVE, not_(updates.stopped())
            )
        )
    )
    people = sorted(allowed - await _got(db, body.subject, body.text))
    if not people:
        raise ProblemError(
            409,
            "nobody-left",
            "None of these people can get it: they stopped these emails or already got it, or "
            "their account is not active.",
        )
    row = _new(body, sent_at=datetime.now(UTC), sent_by=auth.user.id, recipients=len(people))
    db.add(row)
    await db.flush()
    db.add_all(UpdateEmailRecipient(email_id=row.id, user_id=user_id) for user_id in people)
    for place, user_id in enumerate(people):
        await jobs.defer(
            db,
            send_update_email,
            delay_seconds=place * PACE_SECONDS,
            email_id=str(row.id),
            user_id=str(user_id),
        )
    await audit.append(
        db,
        audit.AuditAction.INSTANCE_UPDATE_EMAIL,
        actor_id=auth.user.id,
        object_id=row.id,
        instance=True,
        note=f"To {len(people)}",
    )
    out = UpdateEmailSent(**_out(row, auth.user.email), skipped=len(picked) - len(people))
    await db.commit()
    return out


# --- The email ------------------------------------------------------------------------------------

_LINK = re.compile(r"https?://[^\s<>\"']+")


def _linked(line: str) -> str:
    """One line as HTML: everything quoted, addresses as links, without the punctuation or the
    closing bracket after them."""
    out, end = "", 0
    for match in _LINK.finditer(line):
        url = match[0].rstrip(".,;:!?")
        if url.endswith(")") and "(" not in url:
            url = url.rstrip(").,;:!?")
        out += html.escape(line[end : match.start()])
        out += f'<a href="{html.escape(url)}">{html.escape(url)}</a>'
        end = match.start() + len(url)
    return out + html.escape(line[end:])


def as_html(body: str) -> str:
    """Plain text as paragraphs, its line breaks kept."""
    paragraphs = re.split(r"\n{2,}", body)
    return "".join(
        f"<p>{'<br>'.join(_linked(line) for line in paragraph.split(chr(10)))}</p>"
        for paragraph in paragraphs
    )


def compose(
    settings: Settings, row: UpdateEmail, user: User, *, test: Locale | None
) -> EmailMessage:
    """The email one person gets, in their language when it was written in it; a ``test`` one is in
    the version it names, and says so in its subject."""
    language = test or pick(user.locale, settings.default_locale)
    if language == "it" and row.subject_it is not None and row.text_it is not None:
        subject, body = row.subject_it, row.text_it
    else:
        language, subject, body = "en", row.subject, row.text
    texts = TEXTS[language]
    # Never "you asked" to somebody who did not.
    why = texts["why" if UpdatesChoice.of(user) is UpdatesChoice.ASKED else "why_account"]
    token = updates.unsubscribe_token(settings, user.id)
    page = updates.unsubscribe_page(settings, token)
    msg = mail.message(
        settings,
        to=user.email,
        subject=texts["test"].format(subject=subject) if test else subject,
        text=f"{body}\n\n{why}\n{texts['stop']}: {page}\n",
        html=(
            f"{as_html(body)}"
            f'<p style="font-size:12px">{html.escape(why)} '
            f'<a href="{html.escape(page)}">{html.escape(texts["stop"])}</a></p>'
        ),
        locale=language,
    )
    # Folded, the address would be encoded and no mail program would find it.
    msg.policy = msg.policy.clone(max_line_length=998)
    msg["List-Unsubscribe"] = f"<{updates.one_click_url(settings, token)}>"
    msg["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
    return msg


@jobs.app.task(
    name=TASK,
    queue=jobs.BULK_QUEUE,
    retry=procrastinate.RetryStrategy(max_attempts=4, exponential_wait=5),
)
async def send_update_email(
    email_id: str, user_id: str, test: Literal["en", "it"] | None = None
) -> None:
    """One email to one person, once and unless they stopped them meanwhile; or a ``test`` of one
    version to the superadmin who wrote it, whatever they said about updates."""
    async with jobs.session() as db:
        row = await db.get(UpdateEmail, uuid.UUID(email_id))
        user = await db.scalar(
            select(User).where(
                User.id == uuid.UUID(user_id),
                User.status == UserStatus.ACTIVE,
                User.is_superadmin.is_(True) if test else not_(updates.stopped()),
            )
        )
        due = test is not None or await db.scalar(
            select(UpdateEmailRecipient.user_id).where(
                UpdateEmailRecipient.email_id == uuid.UUID(email_id),
                UpdateEmailRecipient.user_id == uuid.UUID(user_id),
                UpdateEmailRecipient.sent_at.is_(None),
            )
        )
    if row is None or user is None or not due:
        logger.info("Update email dropped: stopped, sent or gone")
        return
    settings = get_settings()
    await mail.send(settings, compose(settings, row, user, test=test))
    if test is None:
        async with jobs.session() as db:
            await db.execute(
                update(UpdateEmailRecipient)
                .where(
                    UpdateEmailRecipient.email_id == row.id,
                    UpdateEmailRecipient.user_id == user.id,
                )
                .values(sent_at=datetime.now(UTC))
            )
            await db.execute(
                update(UpdateEmail)
                .where(UpdateEmail.id == row.id)
                .values(delivered=UpdateEmail.delivered + 1)
            )
            await db.commit()
    logger.info("Update email sent")
