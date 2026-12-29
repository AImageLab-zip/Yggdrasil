"""Export links: setting and revoking them (admins), and following them (anyone with the link;
an internal release's, only members of its project) (spec §14, architecture §18).

**The token** is made in the admin's browser: ``ygx_`` and 256 random bits in unpadded URL-safe
base64 (43 characters). ``PUT …/exports/{id}/link`` sends it with a copy sealed for the
project's admins (an `export-link` small object whose ID is the export ID); the server keeps the
token's SHA-256 for lookups and the sealed copy, never the token. Replacing the link stops the
old token at once (`export.link`).

**Revoking** a ready export (``…:revoke``) stops its link at once and defers, in the same
transaction, the job that deletes its files (`export.revoke`).

**Following a link** needs no session: ``GET /x/{token}`` and ``GET /x/{token}/{part}``, outside
``/v1`` (Caddy routes ``/x/*`` to the API), and safe methods, so the `Origin` check does not
apply. Every request checks, in order:

- the token: an unknown one (or another shape) is 404, and a client's tenth miss within a
  minute is 429 (``export_link_misses_per_minute``);
- revocation and expiry: 410 (`link-revoked`, `link-expired`), as for a failed or cancelled
  export (`link-gone`); an export not ready yet is 409 `export-not-ready`;
- then a single-part export answers 303 to a fresh presigned GET of its part (an inert
  octet-stream attachment that serves Range), and a multi-part export answers its **index** as
  JSON (each part's number, size, SHA-256 and link ``/x/{token}/{n}``, which answers 303). A
  single-part export answers its index too to a request that accepts ``application/json`` (or
  ``?format=json``), so a link page can show it.
- a browser's navigation (``Accept`` naming ``text/html``, no ``format``) answers 303 to the
  web app's **link page**, ``/download#<token>``, which reads the JSON index and shows
  the parts, their SHA-256s, the expiry and the curl commands; command-line tools (``Accept:
  */*``) keep the redirect to the download. A part link (``/x/{token}/{n}``) always downloads.
- ``?format=txt`` answers the **URL list**, for curl without a browser or JSON tools (an owner
  decision): one absolute URL per line and part, ``{app}/x/{token}/{n}/{file name}``,
  so ``curl -L --remote-name-all $(curl -s '<link>?format=txt')`` saves every part under its
  file name (``export-{export id}-part-NNNN.zip``). ``/x/{token}/{n}/{file name}`` answers as
  ``/x/{token}/{n}`` does; the name is only for clients that name files after the URL.

**Protected links** (an owner decision): the admin may protect a link with a **code**
the downloader must also give, in the ``X-Ygg-Link-Code`` header (never in the URL, so it
reaches no access log). The code is made in the admin's browser: 20 characters of Crockford's
base32 (100 random bits), shown in four groups of five; the server refuses any other shape, so
no admin can choose a weak one, and keeps only its SHA-256 salted with the export ID
(`code_hash`): at 100 bits, a slow hash would add nothing against offline guessing. Every
answer for a protected link (the index, the URL list, each part) needs the code, checked
right after the token and before anything about the export is told: none is 403
`link-code-required`; a wrong one is 403 `link-code-invalid`, counted against the client
(with unknown tokens) and against the link, both ``export_link_misses_per_minute``, and once
either is used up every code is 429 until the minute ends, the right one too, so a refused
client learns nothing; `export.link-code-refused` is audited at most once per export, network
and clock hour. A part link with ``?format=json`` answers ``{url}`` instead of the redirect, so
the link page can send the header and then navigate to the download.

**Internal releases** (`ExportPurpose.INTERNAL`; an owner decision) are not checked and may hold
personal data, so their link is no credential: every answer but the browser's redirect needs the
session of an active member who may read, in the app, everything the release holds
(`_member`), checked right after the token and before a code, on every request. No session is 401,
as on `/v1`; anyone else is 403 (`link-members-only`, `link-beyond-access`), told nothing of the
export. `export.download` then names the member, at most once per export, member and clock hour.

A presigned GET lives ``export_download_url_ttl_seconds`` (5 minutes by default, an hour at most)
and never past the expiry. It is a bearer URL of the storage host: once issued, it downloads
without the link's code or a session, and after the link is revoked or replaced (or the member
removed), until it expires or the purge deletes the archive (review finding R1-L12), so it lives
minutes, not the link's days. A download that started keeps going; resuming one later goes through
the link again. Each redirect counts as a download: its time and the client's coarse network are
recorded, and `export.download` is audited at most once per export, network and clock hour.
"""

import contextlib
import hashlib
import hmac
import re
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Path, Query, Request, Response
from fastapi.responses import JSONResponse, PlainTextResponse, RedirectResponse
from pydantic import Field
from sqlalchemy import and_, exists, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations import independence
from ygg_api.annotations.models import Annotation, AnnotationRevision, RevisionStatus
from ygg_api.auth import assurance, ratelimit
from ygg_api.auth.cookies import ACCESS_COOKIE
from ygg_api.auth.sessions import (
    AppSettings,
    CurrentAuth,
    authenticate,
    client_network,
    ip_prefix,
)
from ygg_api.data import assets
from ygg_api.data.models import Asset
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.exports.api import RUNS_IN
from ygg_api.exports.models import (
    ENDED,
    Destination,
    Export,
    ExportDownload,
    ExportInput,
    ExportInputKind,
    ExportPart,
    ExportPurpose,
    ExportStatus,
)
from ygg_api.exports.routes import ExportOut, export_out
from ygg_api.exports.sweep import schedule_purge
from ygg_api.processors.schema import utc
from ygg_api.projects import epochs
from ygg_api.projects.authz import Permission, ProjectAccess, allowed, require
from ygg_api.projects.models import Project
from ygg_api.schema import ApiModel, EncryptedText
from ygg_api.storage import AppStorage

TOKEN = re.compile(r"^ygx_[A-Za-z0-9_-]{43}$")
"""``ygx_`` and 32 random bytes in unpadded URL-safe base64."""
MISS_WINDOW_SECONDS = 60
DOWNLOAD_AUDIT_WINDOW = "hour"
"""`export.download` is audited once per export, coarse network (an internal one: member) and this
clock unit."""

LinkToken = Annotated[str, Field(pattern=TOKEN.pattern)]

CODE_HEADER = "X-Ygg-Link-Code"
"""The request header a protected link's code travels in."""
CODE = re.compile(r"^[0-9A-HJKMNP-TV-Z]{20}$")
"""A link code, normalised: 20 characters of Crockford's base32, 100 random bits."""
_CODE_SEPARATORS = re.compile(r"[\s-]")
_CODE_CONFUSABLES = str.maketrans({"O": "0", "I": "1", "L": "1"})


def token_hash(token: str) -> bytes:
    return hashlib.sha256(token.encode("ascii")).digest()


def normalise_code(text: str) -> str | None:
    """A link code as typed (any case, grouped with hyphens or spaces, O for 0 and I or L for
    1, as Crockford's base32 reads them), or None when it is not one."""
    if len(text) > 64:
        return None
    code = _CODE_SEPARATORS.sub("", text).upper().translate(_CODE_CONFUSABLES)
    return code if CODE.match(code) else None


def code_hash(export_id: uuid.UUID, code: str) -> bytes:
    """What the server keeps of a link code: SHA-256 under a fixed label, salted with the
    export ID. The code's 100 random bits make offline guessing hopeless at any hash speed."""
    return hashlib.sha256(b"ygg-export-link-code\0" + export_id.bytes + code.encode()).digest()


# --- Admins: set, replace and revoke ---------------------------------------------------------


class LinkRequest(ApiModel):
    token: LinkToken
    """The new link token, made by the client: ``ygx_`` and 256 random bits (unpadded URL-safe
    base64). The server stores only its SHA-256."""
    link: EncryptedText
    """The same token sealed for the project's admins: an `export-link` small object whose
    `id` is the export ID, at the current epoch (with the code, when there is one)."""
    code: str | None = Field(default=None, max_length=64)
    """A code that protects the link: 20 characters of Crockford's base32 (100 random bits)
    made by the client, hyphens allowed. Downloads must then send it in `X-Ygg-Link-Code`.
    The server stores only a salted hash. Absent or null: the link works without a code (and a
    replaced link loses its code)."""


member_router = APIRouter(prefix="/projects/{project_id}/exports", tags=["exports"])


async def _export(db: AsyncSession, access: ProjectAccess, export_id: uuid.UUID) -> Export:
    row = await db.scalar(
        select(Export)
        .where(Export.id == export_id, Export.project_id == access.project.id)
        .with_for_update()
    )
    if row is None:
        raise ProblemError(404, "not-found", "No such export.")
    return row


@member_router.put("/{export_id}/link")
async def set_link(
    export_id: uuid.UUID,
    body: LinkRequest,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    auth: CurrentAuth,
    db: Session,
) -> ExportOut:
    """Set or replace an export's link; a replaced token stops working at once."""
    export = await _export(db, access, export_id)
    if export.destination is not Destination.HOST:
        raise ProblemError(
            409, "export-destination", "The worker stores this archive; it has no link."
        )
    if export.status in ENDED:
        raise ProblemError(409, "export-final", f"The export already ended: {export.status.value}.")
    if body.link.id != export.id:
        raise ProblemError(422, "invalid-link", "The sealed link's ID must be the export's ID.")
    epochs.check_current(access.project, body.link.epoch)
    code = None
    if body.code is not None:
        code = normalise_code(body.code)
        if code is None:
            raise ProblemError(
                422,
                "invalid-link-code",
                "A link code is 20 characters of Crockford's base32 (100 random bits).",
            )
    export.link_hash = token_hash(body.token)
    export.link_code_hash = code_hash(export.id, code) if code is not None else None
    export.link = body.link.model_dump(mode="json", by_alias=True)
    await audit.append(
        db,
        audit.AuditAction.EXPORT_LINK,
        actor_id=auth.user.id,
        object_id=export.id,
        project_id=access.project.id,
    )
    try:
        await db.commit()
    except IntegrityError:
        raise ProblemError(409, "link-taken", "Make a new random token.") from None
    await db.refresh(export)
    return await export_out(db, export)


@member_router.post("/{export_id}:revoke")
async def revoke_export(
    export_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    auth: CurrentAuth,
    db: Session,
) -> ExportOut:
    """Revoke a ready export: its link stops at once and its files are deleted (by the host, or
    for a worker-stored archive by the worker, which confirms it)."""
    export = await _export(db, access, export_id)
    if export.status is not ExportStatus.READY:
        raise ProblemError(
            409,
            "export-status",
            f"Only a ready export is revoked; this one is {export.status.value}"
            + (" (cancel it instead)." if export.status not in ENDED else "."),
        )
    export.status = ExportStatus.REVOKED
    export.revoked_at = datetime.now(UTC)
    await audit.append(
        db,
        audit.AuditAction.EXPORT_REVOKE,
        actor_id=auth.user.id,
        object_id=export.id,
        project_id=access.project.id,
    )
    await schedule_purge(db, export)
    await db.commit()
    await db.refresh(export)
    return await export_out(db, export)


# --- Anyone with the link ---------------------------------------------------------------------


class LinkPart(ApiModel):
    number: int
    size: int
    sha256: str
    """Lowercase hexadecimal."""
    url: str
    """This part's link: it answers 303 to a fresh download URL."""


class LinkIndex(ApiModel):
    """What a link to a multi-part export answers (and any link, to `Accept:
    application/json`)."""

    export: uuid.UUID
    project: str | None = None
    """The title of the project the release comes from (plaintext, spec §4), so whoever was
    given the link can tell what it is; the release's own title is sealed for the admins."""
    internal: bool = False
    """The release is for the project's own work: not checked, it may contain personal data."""
    expires: datetime
    """When the link stops and the files are deleted."""
    size: int
    """All parts together, in bytes."""
    parts: list[LinkPart]


class PartDownload(ApiModel):
    """A part link's answer with `format=json`: the download URL it would redirect to."""

    url: str
    """A fresh presigned GET of the part on the storage host."""


public_router = APIRouter(prefix="/x", tags=["links"])

TokenPath = Annotated[str, Path(max_length=200, description="The link token (`ygx_…`).")]


async def _miss(db: AsyncSession, settings: AppSettings, request: Request) -> ProblemError:
    """Count a miss for the client; 429 past the limit, 404 otherwise. Commits the count."""
    try:
        await ratelimit.hit(
            db,
            settings,
            "export-link-miss",
            client_network(request),
            settings.export_link_misses_per_minute,
            window_seconds=MISS_WINDOW_SECONDS,
        )
    except ProblemError as refused:
        await db.commit()
        return refused
    await db.commit()
    return ProblemError(404, "not-found", "No such export link.")


CODE_MISS = "export-link-code-miss"
"""The rate-limit kind of wrong codes per link (per client, they count as link misses)."""
CODE_AUDIT = "export-link-code-audit"
"""A one-hour counter per export and network: `export.link-code-refused` is audited on its
first count."""
DOWNLOAD_AUDIT = "export-download-audit"
"""The same per internal export and member, for `export.download`."""


async def _first_this_hour(
    db: AsyncSession, settings: AppSettings, kind: str, subject: str
) -> bool:
    """Whether this is the first ``kind`` of ``subject`` in the clock hour. Counts it."""
    try:
        await ratelimit.hit(db, settings, kind, subject, 1, window_seconds=3600)
    except ProblemError:
        return False
    return True


async def _check_code(
    db: AsyncSession, settings: AppSettings, request: Request, export: Export
) -> None:
    """A protected link: the request must carry the right code. Refusals commit their counts."""
    given = request.headers.get(CODE_HEADER)
    if given is None:
        await db.rollback()
        raise ProblemError(
            403, "link-code-required", f"This link is protected: send its code in {CODE_HEADER}."
        )
    network = client_network(request)
    limit = settings.export_link_misses_per_minute
    link = str(export.id)
    try:
        await ratelimit.check(
            db, settings, "export-link-miss", network, limit, window_seconds=MISS_WINDOW_SECONDS
        )
        await ratelimit.check(
            db, settings, CODE_MISS, link, limit, window_seconds=MISS_WINDOW_SECONDS
        )
    except ProblemError:
        await db.rollback()
        raise
    code = normalise_code(given)
    expected = export.link_code_hash or b""
    if code is not None and hmac.compare_digest(code_hash(export.id, code), expected):
        return
    for kind, subject in (("export-link-miss", network), (CODE_MISS, link)):
        # Checked above, so this attempt is answered as wrong and the next one as limited.
        with contextlib.suppress(ProblemError):
            await ratelimit.hit(
                db, settings, kind, subject, limit, window_seconds=MISS_WINDOW_SECONDS
            )
    if await _first_this_hour(db, settings, CODE_AUDIT, f"{link}\0{network}"):
        await audit.append(
            db,
            audit.AuditAction.EXPORT_LINK_CODE_REFUSED,
            actor_id=None,
            object_id=export.id,
            project_id=export.project_id,
        )
    await db.commit()
    raise ProblemError(403, "link-code-invalid", "Wrong code for this link.")


async def _member(db: AsyncSession, request: Request, export: Export) -> uuid.UUID:
    """The signed-in member following an internal release's link, who may open it: an active one
    who may read in the app everything it holds. An archive cannot be opened in part, so it is
    refused to a member limited to one site and to one it would show annotations the app hides
    from them (other readers' drafts, independent readings, known answers) or the process log. A
    release is not encrypted and its link is emailed, so an account whose second step is on passes
    it first: its mailbox alone would open both."""
    auth = await authenticate(db, request.cookies.get(ACCESS_COOKIE))
    user = auth.user
    try:
        access = await require(db, auth, Permission.DATA_READ, export.project_id)
    except ProblemError as refused:
        if refused.status != 404:
            raise
        raise ProblemError(
            403, "link-members-only", "Only members of its project open this release."
        ) from None
    assurance.require_passed(user, auth.session)
    beyond = access.site_scope is not None
    visible = await independence.visible_to(db, access, user.id)
    if not beyond and visible is not None:
        kind, held = ExportInput.kind, ExportInput.object_id
        # At the revision it holds: another reader's draft stays one once a later one is submitted.
        annotation = exists().where(
            Annotation.id == held,
            visible,
            AnnotationRevision.annotation_id == Annotation.id,
            AnnotationRevision.revision == ExportInput.revision,
            or_(
                AnnotationRevision.status != RevisionStatus.DRAFT,
                AnnotationRevision.revision == Annotation.revision,
                Annotation.author_user_id == user.id,
            ),
        )
        asset = (await assets.readable(db, access)).where(Asset.id == held).exists()
        hidden = or_(
            kind == ExportInputKind.ANNOTATION_LOG,
            and_(kind == ExportInputKind.ANNOTATION, ~annotation),
            and_(kind == ExportInputKind.ASSET, ~asset),
        )
        beyond = bool(
            await db.scalar(select(exists().where(ExportInput.export_id == export.id, hidden)))
        )
    if beyond:
        raise ProblemError(
            403, "link-beyond-access", "This release holds data your membership does not cover."
        )
    return user.id


async def _resolve(
    db: AsyncSession, settings: AppSettings, request: Request, token: str, *, lock: bool
) -> tuple[Export, list[ExportPart], uuid.UUID | None]:
    """The export behind ``token``, downloadable now, with its completed parts in order and, for
    an internal one, the member following the link."""
    export = None
    if TOKEN.match(token):
        query = select(Export).where(Export.link_hash == token_hash(token))
        export = await db.scalar(query.with_for_update() if lock else query)
    if export is None:
        raise await _miss(db, settings, request)
    internal = export.purpose is ExportPurpose.INTERNAL
    member = await _member(db, request, export) if internal else None
    if export.link_code_hash is not None:
        await _check_code(db, settings, request, export)
    now = datetime.now(UTC)
    if export.status is ExportStatus.REVOKED:
        raise ProblemError(
            410, "link-revoked", "This export link was revoked; its files are deleted."
        )
    if export.status is ExportStatus.EXPIRED or (
        export.expires_at is not None and export.expires_at <= now
    ):
        raise ProblemError(410, "link-expired", "This export link expired; its files are deleted.")
    if export.status in ENDED:
        raise ProblemError(410, "link-gone", f"This export {export.status.value}; it has no files.")
    if export.status is not ExportStatus.READY:
        raise ProblemError(409, "export-not-ready", "This export is not ready yet.")
    project_status = await db.scalar(select(Project.status).where(Project.id == export.project_id))
    if project_status not in RUNS_IN:
        raise ProblemError(409, "project-status", "The project does not serve exports now.")
    parts = list(
        await db.scalars(
            select(ExportPart)
            .where(ExportPart.export_id == export.id, ExportPart.completed_at.is_not(None))
            .order_by(ExportPart.number)
        )
    )
    if not parts or any(part.object_key is None for part in parts):
        raise ProblemError(409, "export-not-ready", "This export has no files on this server.")
    return export, parts, member


async def _index(
    db: AsyncSession, export: Export, parts: list[ExportPart], token: str
) -> LinkIndex:
    if export.expires_at is None:
        raise RuntimeError("A ready export without its expiry")
    project = await db.scalar(select(Project.title).where(Project.id == export.project_id))
    return LinkIndex(
        export=export.id,
        project=project,
        internal=export.purpose is ExportPurpose.INTERNAL,
        expires=utc(export.expires_at),
        size=sum(part.size or 0 for part in parts),
        parts=[
            LinkPart(
                number=part.number,
                size=part.size or 0,
                sha256=(part.sha256 or b"").hex(),
                url=f"/x/{token}/{part.number}",
            )
            for part in parts
        ],
    )


async def _download(
    db: AsyncSession,
    storage: AppStorage,
    settings: AppSettings,
    request: Request,
    export: Export,
    part: ExportPart,
    member: uuid.UUID | None,
    *,
    as_json: bool = False,
) -> Response:
    """Count the download (an internal export's as ``member``'s), then redirect to a fresh
    presigned GET of ``part`` (or, ``as_json``, answer it as ``{url}``)."""
    if export.expires_at is None or part.object_key is None:
        raise RuntimeError("A ready part without its expiry or object")
    now = datetime.now(UTC)
    remaining = int((export.expires_at - now).total_seconds())
    if remaining < 1:
        raise ProblemError(410, "link-expired", "This export link expired; its files are deleted.")
    network = ip_prefix(request)
    if member is not None:
        first = await _first_this_hour(db, settings, DOWNLOAD_AUDIT, f"{export.id}\0{member}")
    else:
        first = not await db.scalar(
            select(
                exists().where(
                    ExportDownload.export_id == export.id,
                    ExportDownload.network.is_not_distinct_from(network),
                    ExportDownload.at >= func.date_trunc(DOWNLOAD_AUDIT_WINDOW, func.now()),
                )
            )
        )
    db.add(ExportDownload(export_id=export.id, at=now, network=network))
    export.downloads += 1
    if first:
        await audit.append(
            db,
            audit.AuditAction.EXPORT_DOWNLOAD,
            actor_id=member,
            object_id=export.id,
            project_id=export.project_id,
        )
    url = storage.presign_get(
        part.object_key,
        expires_in=min(settings.export_download_url_ttl_seconds, remaining),
        filename=file_name(export, part),
    )
    await db.commit()
    if as_json:
        return JSONResponse(PartDownload(url=url).model_dump(mode="json"), headers=NO_STORE)
    return RedirectResponse(url, status_code=303, headers={"Referrer-Policy": "no-referrer"})


IndexFormat = Literal["json", "txt"]
NO_STORE = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}


LINK_PAGE = "/download"
"""The web app's link page, on the app's own host (Caddy routes only ``/x/*`` to the API)."""


def _wants_page(request: Request) -> bool:
    """A browser's navigation: it asks for HTML first, and not for JSON."""
    accept = request.headers.get("accept", "")
    return "text/html" in accept and "application/json" not in accept


def _wants_index(request: Request, format: IndexFormat | None) -> bool:
    return format == "json" or "application/json" in request.headers.get("accept", "")


def file_name(export: Export, part: ExportPart) -> str:
    """The name a part's URL in the URL list ends with (curl's ``--remote-name``)."""
    return f"export-{export.id}-part-{part.number:04d}.zip"


def _url_list(
    settings: AppSettings, export: Export, parts: list[ExportPart], token: str
) -> PlainTextResponse:
    """One absolute URL per part and line, for `curl --remote-name-all` or `xargs`."""
    app = settings.web_origins[0].rstrip("/")
    lines = "".join(f"{app}/x/{token}/{part.number}/{file_name(export, part)}\n" for part in parts)
    return PlainTextResponse(lines, headers=NO_STORE)


@public_router.get(
    "/{token}",
    response_model=LinkIndex,
    responses={
        200: {
            "content": {"text/plain": {"schema": {"type": "string"}}},
            "description": "The index: JSON, or with `format=txt` one part URL per line.",
        },
        303: {
            "description": "A single-part export: its download URL; a browser's navigation: "
            "the web app's link page (`/download#<token>`)."
        },
    },
)
async def open_link(
    token: TokenPath,
    request: Request,
    db: Session,
    storage: AppStorage,
    settings: AppSettings,
    format: Annotated[
        IndexFormat | None,
        Query(
            description="`json`: the index, as to `Accept: application/json`; `txt`: one "
            "absolute part URL per line (for curl and xargs)."
        ),
    ] = None,
) -> Response | LinkIndex:
    """Follow an export link, signed out (an internal release's: with the session of a member of
    its project who may read all it holds): a browser is sent to the app's link page; otherwise a
    single-part export redirects to its download, a multi-part one answers its index (so does
    any export to `Accept: application/json` or `format=json`); `format=txt` answers the parts'
    URLs as plain text, one per line. A protected link needs its code in `X-Ygg-Link-Code` for
    every answer but the browser's redirect, which reads nothing of the export."""
    if format is None and TOKEN.match(token) and _wants_page(request):
        # A browser following the link: the app's link page shows the parts, their SHA-256s,
        # the expiry and the curl commands. The token stays in the fragment, which browsers
        # never send, so it reaches no server or log on the way.
        return RedirectResponse(f"{LINK_PAGE}#{token}", status_code=303, headers=NO_STORE)
    export, parts, member = await _resolve(db, settings, request, token, lock=True)
    if format == "txt":
        listing = _url_list(settings, export, parts, token)
        await db.rollback()
        return listing
    if len(parts) > 1 or _wants_index(request, format):
        index = await _index(db, export, parts, token)
        await db.rollback()
        return index
    return await _download(db, storage, settings, request, export, parts[0], member)


PartFormat = Annotated[
    Literal["json"] | None,
    Query(
        description="`json`: answer the download URL as `PartDownload` instead of redirecting "
        "(for a page that must send a protected link's code, or refresh a member's session)."
    ),
]
PART_RESPONSES: dict[int | str, dict[str, Any]] = {
    200: {"model": PartDownload, "description": "With `format=json`: the download URL."},
    303: {"description": "The part's download URL."},
}


@public_router.get("/{token}/{part}", status_code=303, responses=PART_RESPONSES)
async def open_part(
    token: TokenPath,
    part: Annotated[int, Path(ge=1, le=9999)],
    request: Request,
    db: Session,
    storage: AppStorage,
    settings: AppSettings,
    format: PartFormat = None,
) -> Response:
    """Follow the link of one archive part, signed out (an internal release's: as a member): 303
    to its download URL (with `format=json`, the URL as JSON)."""
    return await _open_part(db, storage, settings, request, token, part, as_json=format == "json")


@public_router.get("/{token}/{part}/{name}", status_code=303, responses=PART_RESPONSES)
async def open_named_part(
    token: TokenPath,
    part: Annotated[int, Path(ge=1, le=9999)],
    name: Annotated[
        str,
        Path(
            pattern=r"^[A-Za-z0-9._-]{1,200}$",
            description="A file name for clients that name downloads after the URL (the URL "
            "list's); not checked.",
        ),
    ],
    request: Request,
    db: Session,
    storage: AppStorage,
    settings: AppSettings,
    format: PartFormat = None,
) -> Response:
    """Follow the link of one archive part as the URL list names it: 303 to its download URL, as
    `/x/{token}/{part}`."""
    del name
    return await _open_part(db, storage, settings, request, token, part, as_json=format == "json")


async def _open_part(
    db: AsyncSession,
    storage: AppStorage,
    settings: AppSettings,
    request: Request,
    token: str,
    part: int,
    *,
    as_json: bool = False,
) -> Response:
    export, parts, member = await _resolve(db, settings, request, token, lock=True)
    found = next((row for row in parts if row.number == part), None)
    if found is None:
        await db.rollback()
        raise ProblemError(404, "not-found", "The export has no such part.")
    return await _download(db, storage, settings, request, export, found, member, as_json=as_json)
