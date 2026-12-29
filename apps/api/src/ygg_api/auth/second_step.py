"""The second sign-in step (spec §9): who has it on, how it is passed, set up, changed and reset.

``auth.assurance`` says who needs it, by when, and what asks for it. Once on, the person signs in
with either code (owner decision of 29 December 2026): the emailed one (``auth.otp``), and then
passes the step in that session when something first asks for it (``POST
/v1/me/second-step/confirm``, with a code from the app or a recovery code); or one from the app in
its place (``POST /v1/auth/authenticator``), which passes it at once. The page offers both to
everybody, and nothing tells whether an address has an account, or an app.

**Authenticator apps** use TOTP (RFC 6238: SHA-1, 6 digits, 30 s, the only parameters every app
takes), from the ``cryptography`` library. The secret is stored encrypted (AES-256-GCM, a key
derived from the server's pepper, bound to the account). A code is good in its own 30 seconds and
the ones before and after, and only once: ``totp_counter`` keeps the last one used. Wrong codes are
counted per account and day (``auth.guard``), so new sessions from someone who reads the mailbox buy
no more guesses. **Signing in with the app, no email comes first**: whoever knows an address could
guess, so browsers the account does not know get a handful of wrong codes a month between them
(``guard.strangers``), and then only an emailed code opens it there.

**Recovery codes**, eight, are shown once as the second step is turned on. Each has 80 random bits
and works once; only its SHA-256 is kept, so they still work should the server lose its pepper.
Their checks do not wait for the count above: wrong authenticator codes sent by somebody else must
not keep the owner out.

**What it starts from.** Before it is on, an emailed code opens sessions, and turns it on. So the
moment it is turned on, every other session of the account ends.

**Changes** (another authenticator app, new recovery codes, turning it off) need a session an
emailed code opened and the second step passed in the last minutes (``assurance.require_both``), and
are emailed to the account, as is a reset. **A superadmin resets** another person's
(``instance.users``), and ``ygg-admin reset-second-step`` anybody's: then the emailed code is enough
again, and an admin, whose time is over at once, turns it on again before anything else.
"""

import base64
import binascii
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import uuid
from datetime import datetime, timedelta
from typing import Annotated
from urllib.parse import quote

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA1
from cryptography.hazmat.primitives.twofactor.totp import TOTP
from fastapi import APIRouter, Request, Response
from pydantic import StringConstraints
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth import assurance, browsers, guard, ratelimit, second_step_notices
from ygg_api.auth.assurance import SecondStepState
from ygg_api.auth.models import RecoveryCode, User
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.sessions import (
    AppSettings,
    SettingUpAuth,
    client_network,
    ensure_active,
    now,
    revoke_other_sessions,
    start_session,
)
from ygg_api.auth.users import Email, Me, mailbox_key
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

SETUP_TTL = timedelta(minutes=30)
STEP_SECONDS = 30
DIGITS = 6
SECRET_BYTES = 20
RECOVERY_CODES = 8
_FAILURES = "second-step-failures"
"""An account's wrong authenticator codes: in its sessions, and at sign-in on browsers it knows."""
RECOVERY_CHARS = 16
_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ0123456789"
"""Crockford's: no I, L, O or U, so a code read from paper has one spelling."""

auth_router = APIRouter(prefix="/auth/authenticator", tags=["auth"])
me_router = APIRouter(prefix="/me/second-step", tags=["me"])
logger = logging.getLogger(__name__)


# --- Authenticator codes ------------------------------------------------------------------------


def _box(settings: Settings, label: str) -> AESGCM:
    pepper = settings.auth_pepper.get_secret_value().encode()
    return AESGCM(hmac.digest(pepper, label.encode(), hashlib.sha256))


def _seal(settings: Settings, label: str, user_id: uuid.UUID, plaintext: bytes) -> bytes:
    nonce = os.urandom(12)
    return nonce + _box(settings, label).encrypt(nonce, plaintext, user_id.bytes)


def _open(settings: Settings, label: str, user_id: uuid.UUID, sealed: bytes) -> bytes | None:
    try:
        return _box(settings, label).decrypt(sealed[:12], sealed[12:], user_id.bytes)
    except InvalidTag:
        return None


def _matching_step(secret: bytes, code: str, at: datetime, after: int | None) -> int | None:
    """The 30-second step whose code this is: now, the one before or after, and later than the last
    one used (``after``)."""
    totp = TOTP(secret, DIGITS, SHA1(), STEP_SECONDS)  # noqa: S303 (RFC 6238's HMAC)
    current = int(at.timestamp()) // STEP_SECONDS
    found = None
    for step in (current - 1, current, current + 1):
        # Every step is computed and compared, whichever matches.
        right = hmac.compare_digest(totp.generate(step * STEP_SECONDS), code.encode())
        if right and (after is None or step > after):
            found = step
    return found


def _matches(settings: Settings, user: User | None, code: str) -> bool:
    """Whether ``code`` is one the app of ``user`` shows and has not used. As much work for nobody,
    or for somebody without an app."""
    sealed = user.totp_secret if user is not None else None
    secret = _open(settings, "totp-secret", user.id, sealed) if user and sealed else None
    step = _matching_step(
        secret or _NOBODYS_SECRET, code, now(), user.totp_counter if user else None
    )
    return secret is not None and step is not None


def _take_authenticator_code(settings: Settings, user: User, code: str) -> bool:
    """Whether ``code`` is right and unused; it is used now. The caller holds the user row."""
    if user.totp_secret is None:
        return False
    secret = _open(settings, "totp-secret", user.id, user.totp_secret)
    if secret is None:
        logger.error("An authenticator app's secret does not open: did YGG_AUTH_PEPPER change?")
        return False
    step = _matching_step(secret, code, now(), user.totp_counter)
    if step is None:
        return False
    user.totp_counter = step
    return True


# --- Recovery codes -------------------------------------------------------------------------------


def _recovery_hash(user_id: uuid.UUID, code: str) -> bytes:
    return hashlib.sha256(user_id.bytes + code.encode()).digest()


async def _new_recovery_codes(db: AsyncSession, user: User) -> list[str]:
    """Replace the account's recovery codes: the only time they are known."""
    await db.execute(delete(RecoveryCode).where(RecoveryCode.user_id == user.id))
    codes = [
        "".join(secrets.choice(_ALPHABET) for _ in range(RECOVERY_CHARS))
        for _ in range(RECOVERY_CODES)
    ]
    db.add_all(RecoveryCode(user_id=user.id, code_hash=_recovery_hash(user.id, c)) for c in codes)
    return ["-".join(re.findall("....", code)) for code in codes]


async def _take_recovery_code(db: AsyncSession, user: User, code: str) -> bool:
    used = await db.scalar(
        delete(RecoveryCode)
        .where(
            RecoveryCode.user_id == user.id, RecoveryCode.code_hash == _recovery_hash(user.id, code)
        )
        .returning(RecoveryCode.user_id)
    )
    return used is not None


async def _codes_left(db: AsyncSession, user_id: uuid.UUID) -> int:
    left = await db.scalar(
        select(func.count()).select_from(RecoveryCode).where(RecoveryCode.user_id == user_id)
    )
    return left or 0


def _spelled(code: str) -> str:
    """A typed code as it is stored: capitals, no spaces or dashes, the letters people read into a
    digit turned back."""
    return re.sub(r"[\s-]", "", code).upper().translate(str.maketrans("OIL", "011"))


async def _take_code(
    db: AsyncSession, settings: Settings, user: User, typed: str, *, recovery: bool = True
) -> bool:
    """Whether ``typed`` passes the second step of ``user``: an authenticator code, or with
    ``recovery`` a recovery code. Either is used up. The caller holds the user row, and commits
    whatever the answer, so that a wrong code counts; past the day's budget authenticator codes
    are not checked for a while (429)."""
    code = _spelled(typed)
    if len(code) == RECOVERY_CHARS:
        if not recovery or not await _take_recovery_code(db, user, code):
            return False
        await audit.append(
            db,
            audit.AuditAction.USER_RECOVERY_CODE,
            actor_id=user.id,
            object_id=user.id,
            instance=True,
        )
        left = await _codes_left(db, user.id)
        await second_step_notices.notify(db, user, "recovery-code", left=left)
        return True
    failures = await guard.of(db, settings, _FAILURES, str(user.id), now())
    if guard.delayed(failures, now()):
        raise guard.refused(failures, now())
    if re.fullmatch(rf"[0-9]{{{DIGITS}}}", code) and _take_authenticator_code(settings, user, code):
        return True
    guard.count_failure(failures, settings, now())
    return False


def _wrong_code() -> ProblemError:
    return ProblemError(400, "second-step-invalid", "The code is wrong or was already used.")


# --- Signing in -----------------------------------------------------------------------------------


Code = Annotated[str, StringConstraints(min_length=1, max_length=40)]
"""An authenticator app's six digits, or a recovery code; spaces, dashes and case do not matter."""


class AuthenticatorSignIn(ApiModel):
    email: Email
    code: Annotated[str, StringConstraints(min_length=1, max_length=40)]
    """The six digits the app shows; spaces do not matter. Never a recovery code: whoever lost the
    app signs in with an emailed code."""
    remember: bool = True
    """Whether the person asked to be remembered on this browser, as with an emailed code."""


_NOBODYS_SECRET = bytes(SECRET_BYTES)
"""Codes for addresses with no account, or no app, are computed too, and then refused."""


@auth_router.post("")
async def sign_in_with_authenticator(
    body: AuthenticatorSignIn,
    request: Request,
    response: Response,
    db: Session,
    settings: AppSettings,
) -> Me:
    """Sign in with a code from the account's authenticator app, in place of an emailed one. 400
    `second-step-invalid` for a wrong code, an address without an account and an account without
    an app alike; 429 `authenticator-closed` after a few of them from browsers the account does not
    know: an emailed code still signs in. The session has passed the second step."""
    await ratelimit.hit(
        db, settings, "authenticator-ip", client_network(request), settings.auth_requests_per_ip
    )
    code = _spelled(body.code)
    if not re.fullmatch(rf"[0-9]{{{DIGITS}}}", code):
        await db.commit()
        raise _wrong_code()
    # A browser the account remembers counts with its other checks, so that strangers who know no
    # more than the address cannot keep its owner from the app there.
    timestamp = now()
    known = await browsers.knows(db, request, body.email)
    try:
        if known is None:
            failures = await guard.strangers(db, settings, mailbox_key(body.email), timestamp)
        else:
            # The account first, as ``step_up`` has them.
            await assurance.lock(db, select(User.id).where(User.id == known))
            failures = await guard.of(db, settings, _FAILURES, str(known), timestamp)
            if guard.delayed(failures, timestamp):
                raise guard.refused(failures, timestamp)
    except ProblemError:
        await db.commit()
        raise
    # Until the code is right, the same work whoever's address it is: read, not locked.
    user = await db.scalar(select(User).where(User.email == body.email))
    right = _matches(settings, user, code)
    if user is not None and right:
        # Used once: the account's row, locked, says whether somebody else just did.
        user = await assurance.lock(db, select(User.id).where(User.id == user.id))
        right = user is not None and _take_authenticator_code(settings, user, code)
    if user is None or not right:
        if known is None:
            failures.failures += 1
        else:
            guard.count_failure(failures, settings, timestamp)
        await db.commit()
        raise _wrong_code()
    try:
        ensure_active(user)
    except ProblemError:
        await db.commit()  # the code is spent either way
        raise
    me = await start_session(
        db, request, response, user, settings, by_app=True, remember=body.remember
    )
    await db.commit()
    return me


# --- The account's own second step ----------------------------------------------------------------


class MySecondStep(SecondStepState):
    since: datetime | None
    recovery_codes: int
    """Recovery codes left."""
    may_turn_off: bool
    """Admins may not."""


async def _mine(
    db: AsyncSession, settings: Settings, user: User, session: SessionRow
) -> MySecondStep:
    state = await assurance.settle(db, settings, user, session)
    return MySecondStep(
        **state.model_dump(),
        since=user.second_step_at,
        recovery_codes=await _codes_left(db, user.id),
        may_turn_off=state.on and not await assurance.is_admin(db, user),
    )


@me_router.get("")
async def get_second_step(auth: SettingUpAuth, db: Session, settings: AppSettings) -> MySecondStep:
    """The account's second sign-in step."""
    return await _mine(db, settings, auth.user, auth.session)


async def _locked(db: AsyncSession, auth: SettingUpAuth) -> tuple[User, SessionRow]:
    """The caller's account and session, locked and as they are now: two changes at once come one
    after the other, and the second sees what the first did (401 if it ended this session)."""
    user = await db.get_one(User, auth.user.id, with_for_update=True, populate_existing=True)
    session = await db.get_one(
        SessionRow, auth.session.id, with_for_update=True, populate_existing=True
    )
    if session.revoked_at is not None:
        raise ProblemError(401, "unauthenticated", "Sign in again.")
    return user, session


class AuthenticatorSetup(ApiModel):
    secret: str
    """The authenticator app's secret (base32), for typing where the code cannot be scanned."""
    uri: str
    """The `otpauth://` address the QR code holds."""
    setup: str
    """Pass it back with the first code; it holds the secret, encrypted, and expires."""


async def _require_may_turn_on(db: AsyncSession, user: User) -> None:
    """Only admins turn it on; whoever has it on from when they were one goes on with it. Others are
    never asked for it, and an emailed code would be enough to lock them out of their account."""
    if user.second_step_at is None and not await assurance.is_admin(db, user):
        raise ProblemError(
            403, "second-step-admins-only", "Only admins sign in with a second step."
        )


@me_router.post("/authenticator/options")
async def start_authenticator(
    auth: SettingUpAuth, db: Session, settings: AppSettings
) -> AuthenticatorSetup:
    """A new secret for an authenticator app. Nothing changes until its first code is sent back. For
    admins (403 `second-step-admins-only`), and whoever has the second step on."""
    await _require_may_turn_on(db, auth.user)
    assurance.require_both(auth.user, auth.session)
    secret = secrets.token_bytes(SECRET_BYTES)
    encoded = base64.b32encode(secret).decode()
    # The app lists it by this name: the host tells two installations apart.
    issuer = f"Yggdrasil ({settings.app_host})"
    label = quote(f"{issuer}:{auth.user.email}", safe=":@")
    sealed = _seal(
        settings,
        "totp-setup",
        auth.user.id,
        json.dumps({"secret": encoded, "expires": int((now() + SETUP_TTL).timestamp())}).encode(),
    )
    return AuthenticatorSetup(
        secret=encoded,
        uri=f"otpauth://totp/{label}?secret={encoded}&issuer={quote(issuer)}",
        setup=base64.b64encode(sealed).decode(),
    )


def _secret_of(settings: Settings, user: User, setup: str) -> bytes:
    try:
        opened = _open(settings, "totp-setup", user.id, base64.b64decode(setup, validate=True))
    except binascii.Error, ValueError:
        opened = None
    values = json.loads(opened) if opened is not None else None
    if values is None or values["expires"] < now().timestamp():
        raise ProblemError(400, "second-step-expired", "This set-up expired. Start again.")
    return base64.b32decode(values["secret"])


class AuthenticatorCode(ApiModel):
    setup: Annotated[str, StringConstraints(max_length=1000)]
    code: Code
    keys_proof: Annotated[str, StringConstraints(max_length=1000)] | None = None
    """Ignored: a page opened before passkeys went still sends it. It goes with their tables."""


class SecondStepOn(ApiModel):
    second_step: MySecondStep
    recovery_codes: list[str] | None
    """Shown this once: null when the ones the account has stay good."""


@me_router.post("/authenticator")
async def set_authenticator(
    body: AuthenticatorCode, auth: SettingUpAuth, db: Session, settings: AppSettings
) -> SecondStepOn:
    """Turn the second step on with an authenticator app, or move it to another one, with the first
    code the app shows. Changing it needs both codes: a session an emailed one opened (403
    `emailed-code-required`), and the step passed in the last minutes (403
    `second-step-required`)."""
    user, session = await _locked(db, auth)
    await _require_may_turn_on(db, user)
    assurance.require_both(user, session)
    secret = _secret_of(settings, user, body.setup)
    code = _spelled(body.code)
    step = _matching_step(secret, code, now(), None) if len(code) == DIGITS else None
    if step is None:
        raise _wrong_code()
    user.totp_secret = _seal(settings, "totp-secret", user.id, secret)
    user.totp_counter = step
    first = user.second_step_at is None
    codes = None
    if first:
        # Anybody with the mailbox could have opened the other sessions.
        await revoke_other_sessions(db, session)
        codes = await _new_recovery_codes(db, user)
        user.second_step_at = now()
    session.second_step_at = now()
    await audit.append(
        db,
        audit.AuditAction.USER_SECOND_STEP_ON,
        actor_id=user.id,
        object_id=user.id,
        instance=True,
        note="authenticator",
    )
    await second_step_notices.notify(db, user, "on" if first else "changed")
    await db.flush()
    result = SecondStepOn(
        second_step=await _mine(db, settings, user, session), recovery_codes=codes
    )
    await db.commit()
    return result


class RecoveryCodes(ApiModel):
    recovery_codes: list[str]


def _require_on(user: User) -> None:
    if user.second_step_at is None:
        raise ProblemError(409, "second-step-off", "Turn the second sign-in step on first.")


@me_router.post("/recovery-codes")
async def renew_recovery_codes(auth: SettingUpAuth, db: Session) -> RecoveryCodes:
    """New recovery codes; the earlier ones stop working."""
    user, session = await _locked(db, auth)
    _require_on(user)
    assurance.require_both(user, session)
    codes = await _new_recovery_codes(db, user)
    await second_step_notices.notify(db, user, "changed")
    await db.commit()
    return RecoveryCodes(recovery_codes=codes)


class StepUp(ApiModel):
    code: Code


async def step_up(
    db: AsyncSession, settings: Settings, user: User, code: str | None, *, recovery: bool
) -> None:
    """Check that the person at the keyboard is ``user`` now, with a code (403
    `confirmation-required` without one). Commits, so a code confirms one thing."""
    if code is None:
        raise ProblemError(
            403, "confirmation-required", "Confirm this with a code from your authenticator app."
        )
    user = await db.get_one(User, user.id, with_for_update=True, populate_existing=True)
    try:
        right = await _take_code(db, settings, user, code, recovery=recovery)
    finally:
        await db.commit()
    if not right:
        raise _wrong_code()


@me_router.post("/confirm", status_code=204, response_class=Response)
async def confirm(
    body: StepUp, auth: SettingUpAuth, db: Session, settings: AppSettings
) -> Response:
    """Pass the second step in this session: signed in with an emailed code, before what only an
    admin may do, and again before a change of the step or of the account's keys."""
    _require_on(auth.user)
    await step_up(db, settings, auth.user, body.code, recovery=True)
    _, session = await _locked(db, auth)
    session.second_step_at = now()
    await db.commit()
    return Response(status_code=204)


async def turn_off(db: AsyncSession, user: User) -> None:
    """Take the second step away: its secret and recovery codes go. The caller audits, tells
    the person and commits."""
    user.second_step_at = None
    user.totp_secret = None
    user.totp_counter = None
    await db.execute(delete(RecoveryCode).where(RecoveryCode.user_id == user.id))


async def reset(db: AsyncSession, user: User, *, actor_id: uuid.UUID | None) -> None:
    """Take ``user``'s second step away for an operator who made sure of the person: they sign in
    with an emailed code, and an admin turns it on again before anything else: their time is over
    now, or whoever reads the mailbox would have the rest of it. Audited in the instance chain and
    emailed. The caller locks ``user`` and commits."""
    _require_on(user)
    await turn_off(db, user)
    if await assurance.is_admin(db, user):
        user.second_step_due = now()
    await audit.append(
        db,
        audit.AuditAction.USER_SECOND_STEP_RESET,
        actor_id=actor_id,
        object_id=user.id,
        instance=True,
    )
    await second_step_notices.notify(db, user, "reset")


@me_router.delete("", status_code=204, response_class=Response)
async def turn_off_mine(auth: SettingUpAuth, db: Session) -> Response:
    """Turn the second step off, for someone who is not an admin (409 `second-step-needed`)."""
    user, session = await _locked(db, auth)
    _require_on(user)
    assurance.require_both(user, session)
    if await assurance.is_admin(db, user):
        raise ProblemError(409, "second-step-needed", "Admins sign in with a second step.")
    await turn_off(db, user)
    await audit.append(
        db,
        audit.AuditAction.USER_SECOND_STEP_OFF,
        actor_id=user.id,
        object_id=user.id,
        instance=True,
    )
    await second_step_notices.notify(db, user, "off")
    await db.commit()
    return Response(status_code=204)
