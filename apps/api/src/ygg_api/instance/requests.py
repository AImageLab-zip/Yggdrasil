"""Project requests (spec §11 step 1, §13, §16): the public form and the superadmins' inbox.

Anyone may ask for a hosted project (or for on-prem support) from the SPA's public request
route (architecture §15, deviation 6). The address is proved first: ``POST /v1/auth/otp`` with
purpose `verify-email`, then ``…/verify`` yields a single-use token that
``POST /v1/project-requests`` redeems; the requester gets a copy of what they sent by email.
Submissions are rate-limited per client IP and per address.

Superadmins handle them in the inbox (``/v1/admin/project-requests``): approving creates the
project shell with the requester as its first admin (``projects.routes.create_shell``, which
creates the account if needed and emails the invitation) and copies the request's own project
fields (never the requester's name, address or institution) into the project's brief, which its
admins read to start the setup; declining and asking for details
email the requester the superadmin's message (a question with `YGG_PROJECT_REQUESTS_REPLY_TO`
as its Reply-To, so the answer reaches someone). Each decision is audited on the instance chain.

Requests are plaintext (spec §4): superadmins must read them. They are about a project, never
patient data.
"""

import logging
import uuid
from datetime import UTC, datetime
from typing import Annotated, Literal

import procrastinate
from fastapi import APIRouter, Query, Request
from pydantic import AfterValidator, Field, StringConstraints
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs, legal_texts, mail
from ygg_api.auth import ratelimit
from ygg_api.auth.models import User, UserStatus
from ygg_api.auth.otp import redeem_email_verification, require_requests_open
from ygg_api.auth.sessions import AppSettings, Superadmin, client_network
from ygg_api.auth.users import find_user, mailbox_key
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.i18n import Locale, catalog, pick
from ygg_api.instance import notices
from ygg_api.instance.models import (
    EthicsStatus,
    ProjectRequest,
    ProjectRequestMessage,
    RequestMessageKind,
    RequestStatus,
    Support,
)
from ygg_api.projects.models import Encryption
from ygg_api.projects.routes import CreateProject, Quotas, Slug, Summary, Title, create_shell
from ygg_api.schema import ApiModel
from ygg_api.settings import get_settings

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/project-requests", tags=["requests"])
admin_router = APIRouter(prefix="/admin/project-requests", tags=["admin"])

OPEN = frozenset({RequestStatus.PENDING, RequestStatus.DETAILS_REQUESTED})
"""Requests a superadmin can still approve, decline or ask about."""

_BIDI = dict.fromkeys(map(ord, "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"))
"""Bidirectional embedding, override and isolate controls: they can make a title read backwards
in the console and in mail clients."""


def _without_bidi(value: str) -> str:
    stripped = value.translate(_BIDI).strip()
    if not stripped:
        raise ValueError("The text is empty without its direction controls.")
    return stripped


NoBidi = AfterValidator(_without_bidi)
Line = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200), NoBidi
]
Text = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=5000), NoBidi
]
Modality = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]


# --- Public form ------------------------------------------------------------------------------


class InstanceInfo(ApiModel):
    """What the web app shows before anyone signs in."""

    project_requests: bool
    """Whether this instance takes project requests (the public form)."""
    public_sign_up: bool = False
    """Whether anyone may create a demo account on their own (`YGG_PUBLIC_SIGN_UP`): not
    while the privacy notice or the terms of use are missing."""
    terms_url: str | None
    """The terms of use (`YGG_TERMS_URL`, else on the instance's landing site), or null when it
    has none."""
    privacy_url: str | None
    """The privacy notice (`YGG_PRIVACY_URL`, else on the instance's landing site), or null when
    it has none."""
    institution_name: str | None
    """The institution that runs this installation (`YGG_INSTITUTION_NAME`), or null when it
    names none."""
    operator_email: str | None = None
    """Where to write to the operator (`YGG_OPERATOR_EMAIL`), or null when unset."""
    site_url: str | None
    """The landing site and its documentation (`YGG_SITE_URL`, without a trailing slash), or null
    when the instance has none: the app links help pages there."""


info_router = APIRouter(prefix="/instance", tags=["requests"])


@info_router.get("")
async def instance_info(settings: AppSettings) -> InstanceInfo:
    """Public facts about this instance."""
    site = settings.site_url.rstrip("/") if settings.site_url else None
    return InstanceInfo(
        project_requests=settings.project_requests,
        public_sign_up=legal_texts.sign_up_open(settings),
        # The institution's own texts, wherever it publishes them, before the landing site's.
        terms_url=settings.terms_url or (f"{site}/terms/" if site else None),
        privacy_url=settings.privacy_url or (f"{site}/privacy/" if site else None),
        institution_name=settings.institution_name,
        operator_email=settings.operator_email,
        site_url=site,
    )


class ProjectRequestIn(ApiModel):
    """The request form (spec §16). Describe the project; never include patient data."""

    verification_token: Annotated[str, Field(min_length=1, max_length=128)]
    """From `POST /v1/auth/otp/verify` with purpose `verify-email`; proves the address."""
    requester_name: Line
    institution: Line
    project_title: Annotated[Title, NoBidi]
    summary: Text
    """What the project studies and what it needs from the platform."""
    modalities: Annotated[list[Modality], Field(max_length=30)]
    """Imaging modalities and formats (catalog names or free text); empty for forms only."""
    data_volume: Line
    """Estimated data volume, for example "300 patients, about 200 GB"."""
    annotators: Annotated[int, Field(ge=1, le=100_000)]
    """Expected number of annotators."""
    ethics: EthicsStatus
    """Ethics approval: obtained, under review, or not required."""
    duration: Line
    """Expected duration, for example "2 years"."""
    support: Support
    """A project hosted by the operator, or support for an on-prem installation."""
    locale: Locale | None = None
    """The language of the form: replies are written in it."""


class ProjectRequestReceipt(ApiModel):
    id: uuid.UUID
    email: str
    """The verified address, where replies will go."""
    created_at: datetime


@router.post("", status_code=201)
async def submit_request(
    body: ProjectRequestIn, request: Request, db: Session, settings: AppSettings
) -> ProjectRequestReceipt:
    """Submit a project request from a verified address. Superadmins reply by email."""
    require_requests_open(settings)
    network = client_network(request)
    await ratelimit.hit(
        db, settings, "project-request-ip", network, settings.project_requests_per_ip
    )
    email = await redeem_email_verification(db, body.verification_token)
    if email is None:
        await db.commit()  # The attempt counts against the IP.
        raise ProblemError(
            400,
            "verification-invalid",
            "The email verification is missing, expired or already used; verify the address again.",
        )
    await ratelimit.hit(
        db,
        settings,
        "project-request-email",
        mailbox_key(email),
        settings.project_requests_per_email,
    )
    row = ProjectRequest(
        id=uuid.uuid7(),
        email=email,
        **body.model_dump(exclude={"verification_token"}, by_alias=False),
    )
    db.add(row)
    await db.flush()
    await jobs.defer(db, notices.notify_request, request_id=str(row.id))
    await jobs.defer(db, send_request_receipt, request_id=str(row.id))
    await db.commit()
    await db.refresh(row)
    return ProjectRequestReceipt(id=row.id, email=row.email, created_at=row.created_at)


# --- Emails -----------------------------------------------------------------------------------

TEXTS = catalog(
    "project-request",
    {
        "en": {
            "ask.subject": "More details needed: {title}",
            "ask.headline": "More details needed",
            "ask.opening": "Thank you for requesting the Yggdrasil project “{title}”. Before we "
            "can decide, we need a few more details:",
            "decline.subject": "Project request declined: {title}",
            "decline.headline": "Your project request was declined",
            "decline.opening": "Thank you for requesting the Yggdrasil project “{title}”. We "
            "cannot offer it.",
            "reply": "Reply to this email to answer.",
            "receipt.subject": "Request received: {title}",
            "receipt.headline": "We received your project request",
            "receipt.opening": "The operators reply to this address about quotas and duration; "
            "once it is approved, an invitation follows.",
            "receipt.copy": "What you sent:",
            "field.institution": "Institution",
            "field.title": "Project title",
            "field.summary": "Summary",
            "field.ethics": "Ethics approval",
            "ethics.approved": "approved",
            "ethics.pending": "under review",
            "ethics.not-required": "not required",
            "field.modalities": "Imaging modalities",
            "field.volume": "Estimated data volume",
            "field.annotators": "Number of annotators",
            "field.duration": "Expected duration",
            "none": "none",
        },
        "it": {
            "ask.subject": "Servono altri dettagli: {title}",
            "ask.headline": "Servono altri dettagli",
            "ask.opening": "Grazie per aver richiesto il progetto Yggdrasil “{title}”. Prima di "
            "decidere ci servono alcuni altri dettagli:",
            "decline.subject": "Richiesta di progetto rifiutata: {title}",
            "decline.headline": "La tua richiesta di progetto è stata rifiutata",
            "decline.opening": "Grazie per aver richiesto il progetto Yggdrasil “{title}”. Non "
            "possiamo offrirlo.",
            "reply": "Rispondi a questa email per dare seguito.",
            "receipt.subject": "Richiesta ricevuta: {title}",
            "receipt.headline": "Abbiamo ricevuto la tua richiesta di progetto",
            "receipt.opening": "I gestori rispondono a questo indirizzo per quote e durata; una "
            "volta approvata, segue un invito.",
            "receipt.copy": "Cosa hai inviato:",
            "field.institution": "Istituzione",
            "field.title": "Titolo del progetto",
            "field.summary": "Sintesi",
            "field.ethics": "Approvazione etica",
            "ethics.approved": "ottenuta",
            "ethics.pending": "in valutazione",
            "ethics.not-required": "non necessaria",
            "field.modalities": "Modalità di imaging",
            "field.volume": "Volume di dati stimato",
            "field.annotators": "Numero di annotatori",
            "field.duration": "Durata prevista",
            "none": "nessuna",
        },
    },
)


@jobs.app.task(
    name="instance.send_request_email",
    retry=procrastinate.RetryStrategy(max_attempts=4, wait=15),
)
async def send_request_email(
    to: str,
    kind: str,
    project_title: str,
    message: str,
    request_id: str | None = None,
    locale: str | None = None,
) -> None:
    """Email a requester a superadmin's question or decision, in the language of their form,
    unless the request is gone by now (retention deleted it while the job waited). Jobs
    queued before jobs named their request name no request and are sent as before."""
    if request_id is not None:
        async with jobs.session() as db:
            row = await db.get(ProjectRequest, uuid.UUID(request_id))
        if row is None:
            logger.info("Project request email dropped: the request no longer exists")
            return
    settings = get_settings()
    chosen = pick(locale, settings.default_locale)
    texts = TEXTS[chosen]
    title = " ".join(project_title.split())  # No line breaks in headers.
    subject = texts[f"{kind}.subject"].format(title=title)
    opening = texts[f"{kind}.opening"].format(title=title)
    quoted = f"\n\n{message}" if message else ""
    # Only a question asks for an answer, and only where answers are read: the setting is read
    # when the job runs, so a question queued before it was removed promises nothing.
    reply_to = settings.project_requests_reply_to if kind == "ask" else None
    text = f"{opening}{quoted}\n\n{texts['reply']}\n" if reply_to else f"{opening}{quoted}\n"
    page = (
        mail.p(opening)
        + (mail.quote(message) if message else "")
        + (mail.p(texts["reply"]) if reply_to else "")
    )
    msg = mail.message(
        settings,
        to=to,
        subject=subject,
        headline=texts[f"{kind}.headline"],
        text=text,
        html=page,
        locale=chosen,
    )
    if reply_to:
        msg["Reply-To"] = reply_to
    await mail.send(settings, msg)
    logger.info("Project request email sent", extra={"kind": kind})


@jobs.app.task(
    name="instance.send_request_receipt",
    retry=procrastinate.RetryStrategy(max_attempts=4, wait=15),
)
async def send_request_receipt(request_id: str) -> None:
    """Email the requester a copy of the request they sent, in the language of their form, so
    they know it arrived (the address was verified by the code), unless the request is gone."""
    async with jobs.session() as db:
        row = await db.get(ProjectRequest, uuid.UUID(request_id))
    if row is None:
        logger.info("Project request receipt dropped: the request no longer exists")
        return
    settings = get_settings()
    chosen = pick(row.locale, settings.default_locale)
    texts = TEXTS[chosen]
    title = " ".join(row.project_title.split())  # No line breaks in headers.
    opening = texts["receipt.opening"]
    fields = [
        (texts["field.institution"], row.institution),
        (texts["field.summary"], row.summary),
        (texts["field.modalities"], ", ".join(row.modalities) or texts["none"]),
        (texts["field.volume"], row.data_volume),
        (texts["field.annotators"], str(row.annotators)),
        (texts["field.duration"], row.duration),
    ]
    listed = "\n".join(f"{label}: {value}" for label, value in fields)
    text = f"{opening}\n\n{texts['receipt.copy']}\n{title}\n{listed}\n"
    page = (
        mail.p(opening)
        + mail.p(texts["receipt.copy"])
        + mail.p(mail.strong(title))
        + mail.bullets([f"{label}: {value}" for label, value in fields])
    )
    msg = mail.message(
        settings,
        to=row.email,
        subject=texts["receipt.subject"].format(title=title),
        headline=texts["receipt.headline"],
        text=text,
        html=page,
        locale=chosen,
    )
    await mail.send(settings, msg)
    logger.info("Project request receipt sent")


def request_brief(row: ProjectRequest, default_locale: str | None = None) -> str:
    """The requester's own project fields as plain text, in the language of their form: the
    project's brief. Never their name, address or institution."""
    texts = TEXTS[pick(row.locale, default_locale)]
    fields = [
        (texts["field.title"], row.project_title),
        (texts["field.summary"], row.summary),
        (texts["field.modalities"], ", ".join(row.modalities) or texts["none"]),
        (texts["field.volume"], row.data_volume),
        (texts["field.annotators"], str(row.annotators)),
        (texts["field.ethics"], texts[f"ethics.{row.ethics.value}"]),
        (texts["field.duration"], row.duration),
    ]
    return "\n".join(f"{label}: {value}" for label, value in fields)


# --- Inbox ------------------------------------------------------------------------------------


class ProjectRequestOut(ApiModel):
    id: uuid.UUID
    email: str
    requester_name: str
    institution: str
    project_title: str
    summary: str
    modalities: list[str]
    data_volume: str
    annotators: int
    ethics: EthicsStatus
    duration: str
    support: Support
    status: RequestStatus
    handled_by: uuid.UUID | None
    """The superadmin who last approved, declined or asked for details."""
    handled_at: datetime | None
    reply: str | None
    """The latest message emailed to the requester."""
    project_id: uuid.UUID | None
    """The shell that approval created (null once that project is deleted)."""
    created_at: datetime
    updated_at: datetime

    @classmethod
    def of(cls, row: ProjectRequest) -> ProjectRequestOut:
        return cls.model_validate(row, from_attributes=True)


class RequestStep(ApiModel):
    """One step of a request's history after it arrived."""

    id: uuid.UUID
    kind: RequestMessageKind
    message: str | None
    """What the requester was emailed; null for an approval or a decline without a message."""
    author_id: uuid.UUID | None
    author_email: str | None
    """The superadmin who acted; null once that account is deleted."""
    created_at: datetime


class ProjectRequestDetail(ProjectRequestOut):
    history: list[RequestStep]
    """Each question, approval and decline, oldest first (the request's `created_at` is when
    it arrived)."""


async def _detail(db: AsyncSession, row: ProjectRequest) -> ProjectRequestDetail:
    steps = await db.execute(
        select(ProjectRequestMessage, User.email)
        .outerjoin(User, User.id == ProjectRequestMessage.author_id)
        .where(ProjectRequestMessage.request_id == row.id)
        .order_by(ProjectRequestMessage.created_at, ProjectRequestMessage.id)
    )
    history = [
        RequestStep(
            id=step.id,
            kind=step.kind,
            message=step.message,
            author_id=step.author_id,
            author_email=email,
            created_at=step.created_at,
        )
        for step, email in steps
    ]
    return ProjectRequestDetail(**ProjectRequestOut.of(row).model_dump(), history=history)


@admin_router.get("")
async def list_requests(
    _: Superadmin,
    db: Session,
    status: Annotated[RequestStatus | None, Query(description="Only requests in this status.")] = (
        None
    ),
    after: Annotated[uuid.UUID | None, Query(description="Return requests after this ID.")] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> list[ProjectRequestOut]:
    """Project requests by ID (oldest first)."""
    query = select(ProjectRequest).order_by(ProjectRequest.id).limit(limit)
    if status is not None:
        query = query.where(ProjectRequest.status == status)
    if after is not None:
        query = query.where(ProjectRequest.id > after)
    return [ProjectRequestOut.of(row) for row in await db.scalars(query)]


async def _get(db: AsyncSession, request_id: uuid.UUID, *, lock: bool = False) -> ProjectRequest:
    query = select(ProjectRequest).where(ProjectRequest.id == request_id)
    row = await db.scalar(query.with_for_update() if lock else query)
    if row is None:
        raise ProblemError(404, "not-found", "No such project request.")
    return row


async def _open(db: AsyncSession, request_id: uuid.UUID) -> ProjectRequest:
    row = await _get(db, request_id, lock=True)
    if row.status not in OPEN:
        raise ProblemError(409, "request-closed", f"This request is already {row.status.value}.")
    return row


@admin_router.get("/{request_id}")
async def get_request(request_id: uuid.UUID, _: Superadmin, db: Session) -> ProjectRequestDetail:
    """One project request, with its history."""
    return await _detail(db, await _get(db, request_id))


async def _handled(
    db: AsyncSession,
    row: ProjectRequest,
    status: RequestStatus,
    action: audit.AuditAction,
    actor_id: uuid.UUID,
    message: str | None = None,
) -> ProjectRequestDetail:
    row.status = status
    row.handled_by = actor_id
    row.handled_at = datetime.now(UTC)
    kind = {
        RequestStatus.DETAILS_REQUESTED: RequestMessageKind.ASK,
        RequestStatus.APPROVED: RequestMessageKind.APPROVE,
        RequestStatus.DECLINED: RequestMessageKind.DECLINE,
    }[status]
    db.add(
        ProjectRequestMessage(
            id=uuid.uuid7(), request_id=row.id, kind=kind, message=message, author_id=actor_id
        )
    )
    await audit.append(db, action, actor_id=actor_id, object_id=row.id, instance=True)
    await db.commit()
    await db.refresh(row)
    return await _detail(db, row)


class Approval(ApiModel):
    """The project shell to create for the requester."""

    slug: Slug
    """Unique URL name: lowercase letters, digits and inner hyphens."""
    encryption: Encryption
    """Who holds the project's key, as in ``CreateProject``."""
    title: Title | None = None
    """The project's title; the requested one when absent."""
    summary: Summary = ""
    """Public summary; the new admin can write it in the wizard."""
    quotas: Quotas = Field(default_factory=Quotas)
    """Storage, member and processor quotas agreed with the requester (spec §16)."""


@admin_router.post("/{request_id}/approve")
async def approve_request(
    request_id: uuid.UUID, body: Approval, auth: Superadmin, db: Session, settings: AppSettings
) -> ProjectRequestDetail:
    """Approve: create the project shell with the requester as its first admin (creating the
    account if needed) and email them the invitation. The request's own project fields become
    the project's brief, which its admins read to start the setup."""
    row = await _open(db, request_id)
    requester = await find_user(db, row.email)
    if requester is not None and requester.status is UserStatus.SUSPENDED:
        raise ProblemError(
            409, "requester-suspended", "The requester's account is suspended; reinstate it first."
        )
    project = await create_shell(
        db,
        settings,
        CreateProject(
            slug=body.slug,
            encryption=body.encryption,
            title=body.title or row.project_title,
            summary=body.summary,
            admin_email=row.email,
            quotas=body.quotas,
            brief=request_brief(row, settings.default_locale),
        ),
        actor_id=auth.user.id,
        request_locale=row.locale,
        from_request=True,
    )
    row.project_id = project.id
    return await _handled(
        db, row, RequestStatus.APPROVED, audit.AuditAction.PROJECT_REQUEST_APPROVE, auth.user.id
    )


class Reply(ApiModel):
    message: Text
    """Emailed to the requester."""


class Decline(ApiModel):
    message: Text | None = None
    """Emailed to the requester with the decision; omit to send the decision alone."""


async def _reply(
    db: AsyncSession, row: ProjectRequest, kind: Literal["ask", "decline"], message: str | None
) -> None:
    row.reply = message
    await jobs.defer(
        db,
        send_request_email,
        to=row.email,
        kind=kind,
        project_title=row.project_title,
        message=message or "",
        request_id=str(row.id),
        locale=row.locale,
    )


@admin_router.post("/{request_id}/ask")
async def ask_for_details(
    request_id: uuid.UUID, body: Reply, auth: Superadmin, db: Session, settings: AppSettings
) -> ProjectRequestDetail:
    """Ask the requester for more details by email. The request stays open; the requester
    answers by replying to the email, which goes to `YGG_PROJECT_REQUESTS_REPLY_TO` (409
    `no-reply-address` while it is unset)."""
    if settings.project_requests_reply_to is None:
        raise ProblemError(
            409,
            "no-reply-address",
            "Set YGG_PROJECT_REQUESTS_REPLY_TO to the mailbox that reads requesters' answers.",
        )
    row = await _open(db, request_id)
    await _reply(db, row, "ask", body.message)
    return await _handled(
        db,
        row,
        RequestStatus.DETAILS_REQUESTED,
        audit.AuditAction.PROJECT_REQUEST_ASK,
        auth.user.id,
        body.message,
    )


@admin_router.post("/{request_id}/decline")
async def decline_request(
    request_id: uuid.UUID, body: Decline, auth: Superadmin, db: Session
) -> ProjectRequestDetail:
    """Decline the request and tell the requester by email."""
    row = await _open(db, request_id)
    await _reply(db, row, "decline", body.message)
    return await _handled(
        db,
        row,
        RequestStatus.DECLINED,
        audit.AuditAction.PROJECT_REQUEST_DECLINE,
        auth.user.id,
        body.message,
    )
