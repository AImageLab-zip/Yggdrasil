"""Sessions: cookies, the authentication dependency, refresh, logout and the device list.

A session holds one refresh token (rotated on every refresh) and issues short-lived access
tokens. Both are random and stored as SHA-256 hashes. The access token travels in the
``__Host-ygg_access`` cookie, the refresh token in ``__Host-ygg_refresh``; both are HttpOnly,
Secure, SameSite=Strict, host-only and on ``Path=/``, as the ``__Host-`` prefix requires
(`auth/cookies.py`, which also refuses requests carrying either twice).

Refreshing with the token that was just rotated out still works for ``refresh_grace_seconds``
(two tabs refreshing at once): it yields a new access token and leaves the refresh cookie alone,
since the browser already holds the new one. Presenting it later means it was copied, so the
session is revoked. A refresh token names its session and carries the server's MAC
(``<session>.<secret>.<mac>``), so any older token of a live session, however many rotations
back, is recognised as the server's own and revokes the session too, with nothing more stored.

A session ends when not refreshed for ``session_idle_ttl_seconds``, and in any case
``session_max_ttl_seconds`` after it was opened.
"""

import base64
import hashlib
import hmac
import ipaddress
import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import and_, delete, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth.cookies import ACCESS_COOKIE, COOKIE_PATH, REFRESH_COOKIE, clear_cookies
from ygg_api.auth.models import (
    AccessToken,
    ActivityHour,
    KeySlot,
    SignInMethod,
    SlotKind,
    User,
    UserStatus,
)
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.users import Me, project_creation
from ygg_api.db import Session
from ygg_api.errors import ProblemError, problem_response
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

MAX_USER_AGENT = 512


def now() -> datetime:
    return datetime.now(UTC)


async def record_activity(db: AsyncSession, user_id: uuid.UUID, at: datetime) -> None:
    """Count the account as active in the hour of ``at`` (UTC; once per hour): what
    `GET /v1/admin/activity` charts so superadmins pick a quiet time for maintenance."""
    hour = at.astimezone(UTC).replace(minute=0, second=0, microsecond=0)
    await db.execute(
        insert(ActivityHour).values(hour=hour, user_id=user_id).on_conflict_do_nothing()
    )


def new_token() -> str:
    return secrets.token_urlsafe(32)


def token_hash(token: str) -> bytes:
    return hashlib.sha256(token.encode()).digest()


def _refresh_mac(settings: Settings, body: str) -> str:
    key = hmac.digest(
        settings.auth_pepper.get_secret_value().encode(), b"refresh-token", hashlib.sha256
    )
    mac = hmac.digest(key, body.encode(), hashlib.sha256)
    return base64.urlsafe_b64encode(mac).rstrip(b"=").decode()


def new_refresh_token(session_id: uuid.UUID, settings: Settings) -> str:
    """A refresh token of session ``session_id``: ``<session>.<secret>.<mac>``. Only its hash is
    stored; the MAC lets the server recognise a rotated-out token of its own later."""
    body = f"{session_id}.{new_token()}"
    return f"{body}.{_refresh_mac(settings, body)}"


def issued_for(token: str, settings: Settings) -> uuid.UUID | None:
    """The session a refresh token was issued for, when the server issued it (its MAC
    verifies); None for anything else, tokens issued before they named their session included."""
    session_id, _, rest = token.partition(".")
    secret, _, mac = rest.partition(".")
    if not secret or not mac:
        return None
    if not hmac.compare_digest(_refresh_mac(settings, f"{session_id}.{secret}"), mac):
        return None
    try:
        return uuid.UUID(session_id)
    except ValueError:
        return None


def get_app_settings(request: Request) -> Settings:
    settings: Settings = request.app.state.settings
    return settings


AppSettings = Annotated[Settings, Depends(get_app_settings)]


def ip_prefix(request: Request) -> str | None:
    """The client's network, coarse enough not to identify a household."""
    if request.client is None:
        return None
    try:
        address = ipaddress.ip_address(request.client.host)
    except ValueError:
        return None
    prefix = 24 if address.version == 4 else 48
    return str(ipaddress.ip_network(f"{address}/{prefix}", strict=False))


def client_network(request: Request) -> str:
    """The client as per-IP rate limits count it: an IPv4 address, or an IPv6 client's /64.

    One IPv6 host usually holds a whole /64 and can rotate through it at will (review finding
    M9), so the /64 is the smallest unit a limit can rely on. IPv4-mapped addresses count as
    IPv4.
    """
    host = request.client.host if request.client else "unknown"
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return host
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    if address.version == 4:
        return str(address)
    return str(ipaddress.IPv6Network(f"{address}/64", strict=False))


def _set_cookie(response: Response, name: str, value: str, *, max_age: int) -> None:
    response.set_cookie(
        name,
        value,
        max_age=max_age,
        path=COOKIE_PATH,
        secure=True,
        httponly=True,
        samesite="strict",
    )


def _issue_access_token(
    db: AsyncSession, response: Response, session_id: uuid.UUID, settings: Settings
) -> None:
    token = new_token()
    ttl = settings.access_token_ttl_seconds
    db.add(
        AccessToken(
            token_hash=token_hash(token),
            session_id=session_id,
            expires_at=now() + timedelta(seconds=ttl),
        )
    )
    _set_cookie(response, ACCESS_COOKIE, token, max_age=ttl)


def _session_end(opened_at: datetime, timestamp: datetime, settings: Settings) -> datetime:
    """When a session used at ``timestamp`` ends: after the idle time, but never later than
    ``session_max_ttl_seconds`` after it was opened."""
    return min(
        timestamp + timedelta(seconds=settings.session_idle_ttl_seconds),
        opened_at + timedelta(seconds=settings.session_max_ttl_seconds),
    )


def _set_refresh_cookie(
    response: Response, token: str, expires_at: datetime, timestamp: datetime
) -> None:
    max_age = max(int((expires_at - timestamp).total_seconds()), 0)
    _set_cookie(response, REFRESH_COOKIE, token, max_age=max_age)


async def start_session(
    db: AsyncSession,
    request: Request,
    response: Response,
    user: User,
    method: SignInMethod,
    settings: Settings,
    *,
    passkey_id: uuid.UUID | None = None,
) -> Me:
    """Open a session for ``user`` (with ``passkey_id``, the passkey that signed in) and set
    its cookies. The caller commits."""
    session_id = uuid.uuid7()
    refresh = new_refresh_token(session_id, settings)
    timestamp = now()
    row = SessionRow(
        id=session_id,
        user_id=user.id,
        method=method,
        passkey_id=passkey_id,
        refresh_hash=token_hash(refresh),
        created_at=timestamp,
        expires_at=_session_end(timestamp, timestamp, settings),
        user_agent=(request.headers.get("user-agent") or "")[:MAX_USER_AGENT] or None,
        ip_prefix=ip_prefix(request),
        last_seen_at=timestamp,
    )
    db.add(row)
    await db.flush()
    _issue_access_token(db, response, row.id, settings)
    _set_refresh_cookie(response, refresh, row.expires_at, timestamp)
    user.last_sign_in_at = timestamp
    await record_activity(db, user.id, timestamp)
    return Me.of(user, creation=await project_creation(db, user))


def ensure_active(user: User) -> None:
    if user.status is UserStatus.SUSPENDED:
        raise ProblemError(403, "account-suspended", "This account is suspended.")


# --- Authentication dependency ----------------------------------------------------------------


@dataclass(frozen=True)
class Auth:
    user: User
    session: SessionRow


async def _signed_in(request: Request, db: Session) -> Auth:
    return await authenticate(db, request.cookies.get(ACCESS_COOKIE))


async def authenticate(db: AsyncSession, token: str | None) -> Auth:
    """The session of access token ``token`` (the access cookie's value), as routes see it; for
    connections that are not requests, such as an interactive session's WebSocket."""
    if not token:
        raise ProblemError(401, "unauthenticated", "Sign in first.")
    timestamp = now()
    row = (
        await db.execute(
            select(User, SessionRow)
            .join(SessionRow, SessionRow.user_id == User.id)
            .join(AccessToken, AccessToken.session_id == SessionRow.id)
            .where(
                AccessToken.token_hash == token_hash(token),
                AccessToken.expires_at > timestamp,
                SessionRow.revoked_at.is_(None),
                SessionRow.expires_at > timestamp,
            )
        )
    ).one_or_none()
    if row is None:
        raise ProblemError(401, "unauthenticated", "The access token is invalid or expired.")
    user, session = row
    ensure_active(user)
    return Auth(user=user, session=session)


CurrentAuth = Annotated[Auth, Depends(_signed_in)]
"""A valid session, allowed to do everything its user may do. The default for routes."""


async def _superadmin(auth: CurrentAuth) -> Auth:
    if not auth.user.is_superadmin:
        raise ProblemError(403, "forbidden", "Only superadmins may do this.")
    return auth


Superadmin = Annotated[Auth, Depends(_superadmin)]
"""A superadmin's session, for instance administration."""


# --- Routes -----------------------------------------------------------------------------------

auth_router = APIRouter(prefix="/auth", tags=["auth"])
me_router = APIRouter(prefix="/me", tags=["me"])


def _session_ended(slug: str, detail: str) -> Response:
    response = problem_response(401, slug, detail=detail)
    clear_cookies(response)
    return response


async def _reused(db: AsyncSession, session: SessionRow, timestamp: datetime) -> Response:
    """A rotated-out refresh token came back after the grace time: close the session."""
    session.revoked_at = timestamp
    await db.execute(delete(AccessToken).where(AccessToken.session_id == session.id))
    await db.commit()
    return _session_ended(
        "refresh-token-reused", "A refresh token was used twice; the session is closed."
    )


@auth_router.post("/refresh", status_code=204, response_class=Response)
async def refresh(request: Request, db: Session, settings: AppSettings) -> Response:
    """Rotate the refresh token and issue a new access token (cookies only)."""
    response = Response(status_code=204)
    token = request.cookies.get(REFRESH_COOKIE)
    hashed = token_hash(token) if token else b""
    timestamp = now()
    session = await db.scalar(
        select(SessionRow)
        .where(or_(SessionRow.refresh_hash == hashed, SessionRow.previous_refresh_hash == hashed))
        .with_for_update()
    )
    if session is None:
        # An older token of the session, rotated out more than once: it was copied (audit
        # SEC2-02), and whoever holds the current one must not keep the session either.
        issued = issued_for(token, settings) if token else None
        stale = None
        if issued is not None:
            stale = await db.scalar(
                select(SessionRow).where(SessionRow.id == issued).with_for_update()
            )
        if stale is not None and stale.revoked_at is None and stale.expires_at > timestamp:
            return await _reused(db, stale, timestamp)
        return _session_ended("session-expired", "Sign in again.")
    if session.revoked_at is not None and session.revoked_by_operator:
        return _session_ended("session-ended-by-operator", "An operator ended this session.")
    if (
        session.revoked_at is not None
        or session.expires_at <= timestamp
        or _session_end(session.created_at, timestamp, settings) <= timestamp
    ):
        return _session_ended("session-expired", "Sign in again.")

    if session.refresh_hash != hashed:
        rotated_at = session.rotated_at or session.created_at
        if timestamp > rotated_at + timedelta(seconds=settings.refresh_grace_seconds):
            return await _reused(db, session, timestamp)
    else:
        fresh = new_refresh_token(session.id, settings)
        session.previous_refresh_hash = hashed
        session.refresh_hash = token_hash(fresh)
        session.rotated_at = timestamp
        session.expires_at = _session_end(session.created_at, timestamp, settings)
        _set_refresh_cookie(response, fresh, session.expires_at, timestamp)

    user = await db.get_one(User, session.user_id)
    ensure_active(user)
    session.expires_at = _session_end(session.created_at, timestamp, settings)
    session.last_seen_at = timestamp
    session.ip_prefix = ip_prefix(request)
    await record_activity(db, user.id, timestamp)
    _issue_access_token(db, response, session.id, settings)
    await db.commit()
    return response


@auth_router.post("/logout", status_code=204, response_class=Response)
async def logout(request: Request, db: Session) -> Response:
    """End the current session, whichever of its cookies is still present."""
    hashes = [
        token_hash(token)
        for token in (request.cookies.get(ACCESS_COOKIE), request.cookies.get(REFRESH_COOKIE))
        if token
    ]
    if hashes:
        by_access = select(AccessToken.session_id).where(AccessToken.token_hash.in_(hashes))
        await _revoke(
            db,
            or_(
                SessionRow.id.in_(by_access),
                SessionRow.refresh_hash.in_(hashes),
                SessionRow.previous_refresh_hash.in_(hashes),
            ),
        )
        await db.commit()
    response = Response(status_code=204)
    clear_cookies(response)
    return response


async def revoke_user_sessions(
    db: AsyncSession, user_id: uuid.UUID, *, by_operator: bool = False
) -> None:
    """End every open session of an account (a suspension, an identity reset); `by_operator`
    when a superadmin or `ygg-admin` does it. The caller commits."""
    await _revoke(db, SessionRow.user_id == user_id, by_operator)


async def revoke_passkey_sessions(
    db: AsyncSession, user_id: uuid.UUID, passkey_id: uuid.UUID, *, by_operator: bool = False
) -> None:
    """End the sessions of an account that a passkey opened (it is being deleted). The caller
    commits."""
    await _revoke(
        db, and_(SessionRow.user_id == user_id, SessionRow.passkey_id == passkey_id), by_operator
    )


async def _revoke(db: AsyncSession, condition: object, by_operator: bool = False) -> None:
    ids = list(
        await db.scalars(
            update(SessionRow)
            .where(condition, SessionRow.revoked_at.is_(None))  # type: ignore[arg-type]
            .values(revoked_at=now(), revoked_by_operator=by_operator)
            .returning(SessionRow.id)
        )
    )
    if ids:
        await db.execute(delete(AccessToken).where(AccessToken.session_id.in_(ids)))


@me_router.get("")
async def get_me(auth: CurrentAuth, db: Session) -> Me:
    """The signed-in account."""
    return Me.of(
        auth.user,
        session_id=auth.session.id,
        session_started=auth.session.created_at,
        creation=await project_creation(db, auth.user),
    )


class DeviceSession(ApiModel):
    id: uuid.UUID
    method: SignInMethod
    user_agent: str | None
    ip_prefix: str | None
    """Coarse network of the last refresh: IPv4 /24 or IPv6 /48."""
    created_at: datetime
    last_seen_at: datetime
    """Time of sign-in or of the last refresh (every few minutes while in use)."""
    current: bool
    """This is the session making the request."""
    device_slot_id: uuid.UUID | None
    """The account's device slot the browser holds, as it reported it; null when it holds
    none, or the slot was removed since."""


class DeviceSlotLink(ApiModel):
    slot_id: uuid.UUID | None
    """The account's device slot this browser holds; null: none."""


async def _device_slots(db: AsyncSession, user_id: uuid.UUID) -> set[uuid.UUID]:
    return set(
        await db.scalars(
            select(KeySlot.id).where(KeySlot.user_id == user_id, KeySlot.kind == SlotKind.DEVICE)
        )
    )


@me_router.get("/sessions")
async def list_sessions(auth: CurrentAuth, db: Session) -> list[DeviceSession]:
    """The account's open sessions, most recently used first."""
    slots = await _device_slots(db, auth.user.id)
    rows = await db.scalars(
        select(SessionRow)
        .where(
            SessionRow.user_id == auth.user.id,
            SessionRow.revoked_at.is_(None),
            SessionRow.expires_at > now(),
        )
        .order_by(SessionRow.last_seen_at.desc())
    )
    return [
        DeviceSession(
            id=row.id,
            method=row.method,
            user_agent=row.user_agent,
            ip_prefix=row.ip_prefix,
            created_at=row.created_at,
            last_seen_at=row.last_seen_at,
            current=row.id == auth.session.id,
            device_slot_id=row.device_slot_id if row.device_slot_id in slots else None,
        )
        for row in rows
    ]


@me_router.put("/sessions/current/device-slot", status_code=204, response_class=Response)
async def link_device_slot(body: DeviceSlotLink, auth: CurrentAuth, db: Session) -> Response:
    """Record which of the account's device slots this session's browser holds (none: null), so
    the device list shows each browser once. Plaintext, display and sign-out only: the slot's
    key stays in the browser."""
    if body.slot_id is not None and body.slot_id not in await _device_slots(db, auth.user.id):
        raise ProblemError(422, "slot-unknown", "The account has no such device slot.")
    await db.execute(
        update(SessionRow)
        .where(SessionRow.id == auth.session.id)
        .values(device_slot_id=body.slot_id)
    )
    await db.commit()
    return Response(status_code=204)


@me_router.post("/sessions/sign-out-others", status_code=204, response_class=Response)
async def sign_out_others(auth: CurrentAuth, db: Session) -> Response:
    """Sign every other device of the account out; this session stays."""
    await _revoke(db, and_(SessionRow.user_id == auth.user.id, SessionRow.id != auth.session.id))
    await db.commit()
    return Response(status_code=204)


@me_router.delete("/sessions/{session_id}", status_code=204, response_class=Response)
async def revoke_session(session_id: uuid.UUID, auth: CurrentAuth, db: Session) -> Response:
    """Sign a device out. Revoking the current session also clears its cookies."""
    owned = await db.scalar(
        select(SessionRow.id).where(
            SessionRow.id == session_id,
            SessionRow.user_id == auth.user.id,
            SessionRow.revoked_at.is_(None),
        )
    )
    if owned is None:
        raise ProblemError(404, "not-found", "No such session.")
    await _revoke(db, SessionRow.id == session_id)
    await db.commit()
    response = Response(status_code=204)
    if session_id == auth.session.id:
        clear_cookies(response)
    return response
