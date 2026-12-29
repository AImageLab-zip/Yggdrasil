"""Emails about updates, written by a superadmin for the people who asked for them (spec §13).

Plain text with links, in English and, if they wrote it, Italian. Nothing is sent by itself: a
superadmin first has the exact text sent to themselves (``POST …/test``, which keeps it), then sends
that kept text to the people (``POST …/{id}/send``), saying how many they were told it goes to, with
a new code from their authenticator app (``assurance.require_fresh``). An email goes to people once:
the same text, or the same English one with another Italian one, is refused.

**Who gets it:** active accounts whose consent stands (``auth.updates``), looked at again by each
job as its email goes out. Each person has a job of their own, in a queue of their own
(``jobs.BULK_QUEUE``) that sends one at a time and ``PACE_SECONDS`` apart, so that sign-in codes are
held back neither here nor by a mail server that limits its senders.

Every email says why it came and carries the link that stops them, and the headers for the button
mail programs show (RFC 8058). The text is quoted in the HTML part, never taken as HTML.

``update_emails`` keeps what was sent, when, by whom and to how many; the audit event names that
row and the number. Neither says to whom.
"""

import hashlib
import html
import json
import logging
import re
import uuid
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from typing import Annotated, Literal, Self

import procrastinate
from fastapi import APIRouter
from pydantic import AfterValidator, Field, StringConstraints, model_validator
from sqlalchemy import delete, select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs, mail
from ygg_api.auth import assurance, updates
from ygg_api.auth.models import User, UserStatus
from ygg_api.auth.sessions import Superadmin
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.i18n import Locale, catalog, pick
from ygg_api.instance.models import UpdateEmail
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

TEXTS = catalog(
    "update-email",
    {
        "en": {
            "test": "[Test] {subject}",
            "why": "You get this email because you asked to be told about updates to Yggdrasil.",
            "stop": "Stop these emails",
        },
        "it": {
            "test": "[Prova] {subject}",
            "why": "Ricevi questa email perché hai chiesto di essere avvisato degli aggiornamenti "
            "di Yggdrasil.",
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

    def digest(self) -> bytes:
        parts = [self.subject, self.text, self.subject_it, self.text_it]
        return hashlib.sha256(json.dumps(parts).encode()).digest()


class UpdateEmailOut(ApiModel):
    id: uuid.UUID
    subject: str
    text: str
    subject_it: str | None
    text_it: str | None
    tested_at: datetime
    sent_at: datetime | None
    sent_by: str | None
    """The email of the superadmin who sent it; null once their account is gone."""
    recipients: int | None
    """How many people it was for when it was sent."""
    delivered: int
    """How many emails have gone out so far."""


class UpdateEmails(ApiModel):
    recipients: int
    """How many people an email would go to now."""
    sent: list[UpdateEmailOut]
    """What was sent, latest first."""


class UpdateEmailSend(ApiModel):
    recipients: Annotated[int, Field(ge=1)]
    """How many people the page said it goes to (409 `recipients-changed` when they are others
    by now)."""


def _out(row: UpdateEmail, sent_by: str | None = None) -> UpdateEmailOut:
    return UpdateEmailOut(
        id=row.id,
        subject=row.subject,
        text=row.text,
        subject_it=row.subject_it,
        text_it=row.text_it,
        tested_at=row.tested_at,
        sent_at=row.sent_at,
        sent_by=sent_by,
        recipients=row.recipients,
        delivered=row.delivered,
    )


async def _recipients(db: AsyncSession) -> list[uuid.UUID]:
    wanting = select(User.id).where(User.status == UserStatus.ACTIVE, updates.consents())
    return list(await db.scalars(wanting.order_by(User.id)))


async def _refuse_a_second(db: AsyncSession, subject: str, body: str) -> None:
    """The same English text, whatever the Italian one: most people would get it twice."""
    sent = await db.scalar(
        select(UpdateEmail.id)
        .where(
            UpdateEmail.sent_at.is_not(None),
            UpdateEmail.subject == subject,
            UpdateEmail.text == body,
        )
        .limit(1)
    )
    if sent is not None:
        raise ProblemError(409, "already-sent", "This message was sent already.")


@router.get("")
async def list_update_emails(_: Superadmin, db: Session) -> UpdateEmails:
    """How many people want emails about updates, and what was sent."""
    rows = await db.execute(
        select(UpdateEmail, User.email)
        .outerjoin(User, User.id == UpdateEmail.sent_by)
        .where(UpdateEmail.sent_at.is_not(None))
        .order_by(UpdateEmail.sent_at.desc())
        .limit(SHOWN)
    )
    return UpdateEmails(
        recipients=len(await _recipients(db)), sent=[_out(row, by) for row, by in rows]
    )


@router.post("/test")
async def test_update_email(body: UpdateEmailText, auth: Superadmin, db: Session) -> UpdateEmailOut:
    """Have this exact text emailed to oneself, each version written, and keep it to be sent
    (409 `already-sent` when it was)."""
    await _refuse_a_second(db, body.subject, body.text)
    current = datetime.now(UTC)
    await db.execute(
        delete(UpdateEmail).where(
            UpdateEmail.sent_at.is_(None), UpdateEmail.tested_at < current - UNSENT_KEPT
        )
    )
    row = await db.scalar(
        insert(UpdateEmail)
        .values(
            id=uuid.uuid7(),
            digest=body.digest(),
            subject=body.subject,
            text=body.text,
            subject_it=body.subject_it,
            text_it=body.text_it,
            tested_at=current,
        )
        .on_conflict_do_update(index_elements=[UpdateEmail.digest], set_={"tested_at": current})
        .returning(UpdateEmail)
    )
    if row is None:  # pragma: no cover - the insert returns its row
        raise RuntimeError("Update email row missing after insert")
    versions: list[Locale] = ["en", "it"] if body.text_it else ["en"]
    for version in versions:
        await jobs.defer(
            db, send_update_email, email_id=str(row.id), user_id=str(auth.user.id), test=version
        )
    out = _out(row)
    await db.commit()
    return out


@router.post("/{email_id}/send")
async def send_update_email_to_people(
    email_id: uuid.UUID, body: UpdateEmailSend, auth: Superadmin, db: Session
) -> UpdateEmailOut:
    """Send a tested text to everybody who asked for updates, once. It takes a new code from the
    authenticator app (403 `second-step-required`), and is audited `instance.update-email`."""
    assurance.require_fresh(auth.user, auth.session)
    # One at a time: two texts may share their English version.
    await db.execute(text("SELECT pg_advisory_xact_lock(hashtext('update-emails'))"))
    row = await db.scalar(select(UpdateEmail).where(UpdateEmail.id == email_id).with_for_update())
    if row is None:
        raise ProblemError(404, "not-found", "Send yourself a test of this message first.")
    await _refuse_a_second(db, row.subject, row.text)
    people = await _recipients(db)
    if len(people) != body.recipients:
        raise ProblemError(
            409, "recipients-changed", f"It would now go to {len(people)}. Look again."
        )
    row.sent_at = datetime.now(UTC)
    row.sent_by = auth.user.id
    row.recipients = len(people)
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
    out = _out(row, auth.user.email)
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
    token = updates.unsubscribe_token(settings, user.id)
    page = updates.unsubscribe_page(settings, token)
    msg = mail.message(
        settings,
        to=user.email,
        subject=texts["test"].format(subject=subject) if test else subject,
        text=f"{body}\n\n{texts['why']}\n{texts['stop']}: {page}\n",
        html=(
            f"{as_html(body)}"
            f'<p style="font-size:12px">{html.escape(texts["why"])} '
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
    """One email to one person, if they still want it; or a ``test`` of one version to the
    superadmin who wrote it, who need not have asked for updates."""
    async with jobs.session() as db:
        row = await db.get(UpdateEmail, uuid.UUID(email_id))
        user = await db.scalar(
            select(User).where(
                User.id == uuid.UUID(user_id),
                User.status == UserStatus.ACTIVE,
                User.is_superadmin.is_(True) if test else updates.consents(),
            )
        )
    if row is None or user is None or (test is None and row.sent_at is None):
        logger.info("Update email dropped: no longer wanted")
        return
    settings = get_settings()
    await mail.send(settings, compose(settings, row, user, test=test))
    if test is None:
        async with jobs.session() as db:
            await db.execute(
                update(UpdateEmail)
                .where(UpdateEmail.id == row.id)
                .values(delivered=UpdateEmail.delivered + 1)
            )
            await db.commit()
    logger.info("Update email sent")
