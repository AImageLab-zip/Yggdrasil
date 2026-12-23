"""The second sign-in step (spec §9): who has it on, how it is passed, set up, changed and reset.

``auth.assurance`` says who needs it and by when. Once on:

- **Signing in with a passkey** passes it: the passkey is something the person has, unlocked by
  something they are or know.
- **Signing in with an emailed code** answers with a challenge instead of a session: a token,
  good for ``CHALLENGE_TTL`` and ``MAX_ATTEMPTS`` codes, that ``POST /v1/auth/second-step`` takes
  back with a code from the authenticator app, or a recovery code. Nothing about the account is
  told before the emailed code was right. Clients say they can answer it (``secondStep``); one that
  cannot, such as an older command line, is told to update.

**Authenticator apps** use TOTP (RFC 6238: SHA-1, 6 digits, 30 s, the only parameters every app
takes), from the ``cryptography`` library. The secret is stored encrypted (AES-256-GCM, a key
derived from the server's pepper, bound to the account). A code is good in its own 30 seconds and
the ones before and after, and only once: ``totp_counter`` keeps the last one used. Wrong codes are
counted per account and day (``auth.guard``), so new challenges from someone who reads the mailbox
buy no more guesses.

**Recovery codes**, eight, are shown once as the second step is turned on. Each has 80 random bits
and works once; only its SHA-256 is kept, so they still work should the server lose its pepper.
Their checks do not wait for the count above: wrong authenticator codes sent by somebody else must
not keep the owner out.

**Changes** (another authenticator app, new recovery codes, a passkey more or less, turning it
off) need the second step passed in the last minutes (``assurance.require_recent``), and are
emailed to the account, as is a reset. **A superadmin resets** another person's
(``instance.users``), and ``ygg-admin reset-second-step`` anybody's: then the emailed code is enough
again, and an admin turns it on again before anything else.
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
from ygg_api.auth import assurance, guard, keys, ratelimit, second_step_notices
from ygg_api.auth.assurance import SecondStepState
from ygg_api.auth.models import Passkey, RecoveryCode, SecondStepChallenge, SignInMethod, User
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.passkeys import PasskeyAssertion, confirm_with_passkey
from ygg_api.auth.sessions import (
    AppSettings,
    SettingUpAuth,
    client_network,
    ensure_active,
    now,
    start_session,
)
from ygg_api.auth.tokens import new_token, token_hash
from ygg_api.auth.users import Me
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.schema import ApiModel, Base64Bytes, byte_length
from ygg_api.settings import Settings

CHALLENGE_TTL = timedelta(minutes=10)
MAX_ATTEMPTS = 5
SETUP_TTL = timedelta(minutes=30)
STEP_SECONDS = 30
DIGITS = 6
SECRET_BYTES = 20
RECOVERY_CODES = 8
RECOVERY_CHARS = 16
_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ0123456789"
"""Crockford's: no I, L, O or U, so a code read from paper has one spelling."""

auth_router = APIRouter(prefix="/auth/second-step", tags=["auth"])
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
    failures = await guard.of(db, settings, "second-step-failures", str(user.id), now())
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


class SecondStepNeeded(ApiModel):
    """The emailed code was right; the account's second step comes next."""

    token: str
    """Pass it to `POST /v1/auth/second-step`."""
    expires_at: datetime
    authenticator: bool
    """The account has an authenticator app; without one, a passkey or a recovery code goes on."""
    passkey: bool
    """The account has a passkey: signing in with it passes both steps."""


async def ask(db: AsyncSession, user: User, *, remember: bool) -> SecondStepNeeded:
    """What an emailed code opens for an account whose second step is on. The caller commits."""
    token = new_token()
    expires_at = now() + CHALLENGE_TTL
    await db.execute(delete(SecondStepChallenge).where(SecondStepChallenge.expires_at < now()))
    db.add(
        SecondStepChallenge(
            id=uuid.uuid7(),
            user_id=user.id,
            token_hash=token_hash(token),
            remember=remember,
            expires_at=expires_at,
        )
    )
    return SecondStepNeeded(
        token=token,
        expires_at=expires_at,
        authenticator=user.totp_secret is not None,
        passkey=await _passkeys(db, user.id) > 0,
    )


class SecondStep(ApiModel):
    token: Annotated[str, StringConstraints(max_length=100)]
    """From the answer to the emailed code."""
    code: Code


@auth_router.post("")
async def pass_second_step(
    body: SecondStep, request: Request, response: Response, db: Session, settings: AppSettings
) -> Me:
    """Finish a sign-in whose emailed code was right, with the second step's code; opens a
    session. 400 `second-step-invalid` for a wrong code, `second-step-expired` once the sign-in has
    to start again."""
    await ratelimit.hit(
        db, settings, "second-step-ip", client_network(request), settings.auth_requests_per_ip
    )
    pending = await db.scalar(
        select(SecondStepChallenge)
        .where(
            SecondStepChallenge.token_hash == token_hash(body.token),
            SecondStepChallenge.expires_at > now(),
        )
        .with_for_update()
    )
    if pending is None:
        await db.commit()
        raise ProblemError(400, "second-step-expired", "This sign-in expired. Start again.")
    user = await db.get_one(User, pending.user_id, with_for_update=True)
    ensure_active(user)
    try:
        right = await _take_code(db, settings, user, body.code)
    except ProblemError:
        await db.commit()
        raise
    if not right:
        pending.attempts += 1
        if pending.attempts >= MAX_ATTEMPTS:
            await db.delete(pending)
        await db.commit()
        raise _wrong_code()
    await db.delete(pending)
    me = await start_session(
        db,
        request,
        response,
        user,
        SignInMethod.OTP,
        settings,
        second_step=True,
        remember=pending.remember,
    )
    await db.commit()
    return me


# --- The account's own second step ----------------------------------------------------------------


class MySecondStep(SecondStepState):
    since: datetime | None
    authenticator: bool
    passkeys: int
    recovery_codes: int
    """Recovery codes left."""
    may_turn_off: bool
    """Admins may not."""


async def _passkeys(db: AsyncSession, user_id: uuid.UUID) -> int:
    count = await db.scalar(
        select(func.count()).select_from(Passkey).where(Passkey.user_id == user_id)
    )
    return count or 0


async def _mine(db: AsyncSession, settings: Settings, user: User) -> MySecondStep:
    state = await assurance.settle(db, settings, user)
    return MySecondStep(
        on=state.on,
        due=state.due,
        required=state.required,
        since=user.second_step_at,
        authenticator=user.totp_secret is not None,
        passkeys=await _passkeys(db, user.id),
        recovery_codes=await _codes_left(db, user.id),
        may_turn_off=state.on and not await assurance.is_admin(db, user),
    )


@me_router.get("")
async def get_second_step(auth: SettingUpAuth, db: Session, settings: AppSettings) -> MySecondStep:
    """The account's second sign-in step."""
    return await _mine(db, settings, auth.user)


async def _locked(db: AsyncSession, auth: SettingUpAuth) -> tuple[User, SessionRow]:
    """The caller's account and session, locked: two changes at once come one after the other."""
    user = await db.get_one(User, auth.user.id, with_for_update=True)
    session = await db.get_one(SessionRow, auth.session.id, with_for_update=True)
    return user, session


class AuthenticatorSetup(ApiModel):
    secret: str
    """The authenticator app's secret (base32), for typing where the code cannot be scanned."""
    uri: str
    """The `otpauth://` address the QR code holds."""
    setup: str
    """Pass it back with the first code; it holds the secret, encrypted, and expires."""


@me_router.post("/authenticator/options")
async def start_authenticator(
    auth: SettingUpAuth, db: Session, settings: AppSettings
) -> AuthenticatorSetup:
    """A new secret for an authenticator app. Nothing changes until its first code is sent back."""
    assurance.require_recent(auth.user, auth.session)
    secret = secrets.token_bytes(SECRET_BYTES)
    encoded = base64.b32encode(secret).decode()
    issuer = settings.webauthn_rp_name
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


class KeysProof(ApiModel):
    keys_proof: Annotated[Base64Bytes, byte_length(64, 64)] | None = None
    """The account's identity's signature of an unchanged bundle (specs/ygg1 §11.5, the stored keys
    as both the previous and the next), sent when they are unlocked: it shows that more than the
    mailbox stands behind this request."""


class AuthenticatorCode(KeysProof):
    setup: Annotated[str, StringConstraints(max_length=1000)]
    code: Code


class SecondStepOn(ApiModel):
    second_step: MySecondStep
    recovery_codes: list[str] | None
    """Shown this once: null when the ones the account has stay good."""


async def _proven(db: AsyncSession, user: User, proof: bytes | None) -> bool:
    """Whether whoever asks showed more than the mailbox, as ``assurance`` describes."""
    if user.key_generation == 0:
        return True
    return user.keys_vouched and proof is not None and await keys.proves(db, user, proof)


async def _turn_on(
    db: AsyncSession,
    settings: Settings,
    user: User,
    session: SessionRow,
    *,
    proof: bytes | None,
    how: str,
) -> SecondStepOn:
    first = user.second_step_at is None
    if first:
        user.second_step_at = now()
        user.second_step_proven = await _proven(db, user, proof)
    elif not user.second_step_proven and await _proven(db, user, proof):
        user.second_step_proven = True
    session.second_step_at = now()
    codes = await _new_recovery_codes(db, user) if first else None
    await audit.append(
        db,
        audit.AuditAction.USER_SECOND_STEP_ON,
        actor_id=user.id,
        object_id=user.id,
        instance=True,
        note=how,
    )
    await second_step_notices.notify(db, user, "on" if first else "changed")
    await db.flush()
    result = SecondStepOn(second_step=await _mine(db, settings, user), recovery_codes=codes)
    await db.commit()
    return result


@me_router.post("/authenticator")
async def set_authenticator(
    body: AuthenticatorCode, auth: SettingUpAuth, db: Session, settings: AppSettings
) -> SecondStepOn:
    """Turn the second step on with an authenticator app, or move it to another one, with the first
    code the app shows. Changing it needs the second step passed in the last minutes (403
    `second-step-required`)."""
    user, session = await _locked(db, auth)
    assurance.require_recent(user, session)
    secret = _secret_of(settings, user, body.setup)
    code = _spelled(body.code)
    step = _matching_step(secret, code, now(), None) if len(code) == DIGITS else None
    if step is None:
        raise _wrong_code()
    user.totp_secret = _seal(settings, "totp-secret", user.id, secret)
    user.totp_counter = step
    return await _turn_on(db, settings, user, session, proof=body.keys_proof, how="authenticator")


@me_router.post("/passkey")
async def use_passkeys(
    body: KeysProof, auth: SettingUpAuth, db: Session, settings: AppSettings
) -> SecondStepOn:
    """Turn the second step on with the account's passkeys alone (409 `no-passkey` without one):
    signing in with an emailed code then needs one of them, or a recovery code."""
    user, session = await _locked(db, auth)
    assurance.require_recent(user, session)
    if await _passkeys(db, user.id) == 0:
        raise ProblemError(409, "no-passkey", "Register a passkey first.")
    return await _turn_on(db, settings, user, session, proof=body.keys_proof, how="passkey")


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
    assurance.require_recent(user, session)
    codes = await _new_recovery_codes(db, user)
    await second_step_notices.notify(db, user, "changed")
    await db.commit()
    return RecoveryCodes(recovery_codes=codes)


class StepUp(ApiModel):
    """Either of the two."""

    code: Code | None = None
    assertion: PasskeyAssertion | None = None
    """An assertion by one of the caller's passkeys, over a challenge from
    `POST /v1/me/passkeys/confirm/options`."""


async def step_up(
    db: AsyncSession,
    settings: Settings,
    user: User,
    confirmation: StepUp | None,
    *,
    recovery: bool,
) -> None:
    """Check that the person at the keyboard is ``user`` now, with a passkey or a code (403
    `confirmation-required` without either). Commits, so what they gave confirms one thing."""
    code = confirmation.code if confirmation is not None else None
    if code is None:
        assertion = confirmation.assertion if confirmation is not None else None
        await confirm_with_passkey(db, user, assertion, settings)
        return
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
    """Pass the second step again in this session, before a change of it."""
    _require_on(auth.user)
    await step_up(db, settings, auth.user, body, recovery=True)
    _, session = await _locked(db, auth)
    session.second_step_at = now()
    await db.commit()
    return Response(status_code=204)


async def turn_off(db: AsyncSession, user: User) -> None:
    """Take the second step away: its secret and recovery codes go, passkeys stay. The caller
    audits, tells the person and commits."""
    user.second_step_at = None
    user.second_step_proven = False
    user.totp_secret = None
    user.totp_counter = None
    await db.execute(delete(RecoveryCode).where(RecoveryCode.user_id == user.id))
    await db.execute(delete(SecondStepChallenge).where(SecondStepChallenge.user_id == user.id))


async def reset(db: AsyncSession, user: User, *, actor_id: uuid.UUID | None) -> None:
    """Take ``user``'s second step away for an operator who made sure of the person: they sign in
    with an emailed code, and an admin turns it on again before anything else. Audited in the
    instance chain and emailed. The caller locks ``user`` and commits."""
    _require_on(user)
    await turn_off(db, user)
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
    assurance.require_recent(user, session)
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
