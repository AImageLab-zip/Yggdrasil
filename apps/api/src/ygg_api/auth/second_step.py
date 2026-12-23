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

**What it starts from** (``_begin``). Before it is on, an emailed code makes sessions and passkeys,
and turns it on. So the moment it is turned on, and again the moment it is proven
(``auth.assurance``), the account keeps what whoever did that has just shown (with the account's
keys, the passkeys that open them): every other passkey, authenticator app,
recovery code and session goes, and the email says which passkeys. **Proving** it later takes the
account's keys together with the authenticator app or a passkey (``POST …/prove``).

**Changes** (another authenticator app, new recovery codes, a passkey more or less, turning it
off) need the second step passed in the last minutes (``assurance.require_recent``), and are
emailed to the account, as is a reset. **A superadmin resets** another person's
(``instance.users``), and ``ygg-admin reset-second-step`` anybody's: then the emailed code is enough
again, and an admin, whose time is over at once, turns it on again before anything else. **A
superadmin confirms** the unproven one of a person who cannot prove it, and ``ygg-admin
confirm-second-step`` anybody's.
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
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth import assurance, guard, keys, ratelimit, second_step_notices
from ygg_api.auth.assurance import SecondStepState
from ygg_api.auth.models import Passkey, RecoveryCode, SecondStepChallenge, SignInMethod, User
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.passkeys import (
    KeysProof,
    PasskeyAssertion,
    confirm_with_passkey,
    drop_others,
    shown_in,
)
from ygg_api.auth.sessions import (
    AppSettings,
    SettingUpAuth,
    client_network,
    ensure_active,
    now,
    revoke_other_sessions,
    start_session,
)
from ygg_api.auth.tokens import new_token, token_hash
from ygg_api.auth.users import Me
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects.models import Membership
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
    asked = select(SecondStepChallenge).where(
        SecondStepChallenge.token_hash == token_hash(body.token),
        SecondStepChallenge.expires_at > now(),
    )
    # The account first, then what belongs to it, as everywhere (``assurance.lock``).
    user = await assurance.lock(db, asked.with_only_columns(SecondStepChallenge.user_id))
    pending = await db.scalar(asked.with_for_update())
    if pending is None or user is None:
        await db.commit()
        raise ProblemError(400, "second-step-expired", "This sign-in expired. Start again.")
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
        **state.model_dump(),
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


class AuthenticatorCode(KeysProof):
    setup: Annotated[str, StringConstraints(max_length=1000)]
    code: Code


class SecondStepOn(ApiModel):
    second_step: MySecondStep
    recovery_codes: list[str] | None
    """Shown this once: null when the ones the account has stay good."""
    removed_passkeys: list[str]
    """The names of the passkeys that went, not having been used for this; empty for one without a
    name."""


async def _proven(db: AsyncSession, user: User, proof: bytes | None) -> bool:
    """Whether whoever asks showed more than the mailbox, as ``assurance`` describes."""
    if user.key_generation == 0:
        return not assurance.time_is_over(user)
    return await _shows_keys(db, user, proof)


async def _shows_keys(db: AsyncSession, user: User, proof: bytes | None) -> bool:
    return user.keys_vouched and proof is not None and await keys.proves(db, user, proof)


async def _begin(
    db: AsyncSession,
    user: User,
    session: SessionRow,
    *,
    shown: set[uuid.UUID],
    app: bool,
    by_keys: bool,
) -> tuple[list[str], list[str]]:
    """Leave the account what ``session`` has just shown: the passkeys in ``shown`` and those of the
    session; the authenticator app (``app``); and, if it showed the account's keys (``by_keys``),
    the passkeys that open them. New recovery codes, and the names of the passkeys that went.
    Everything else could have been made with an emailed code, or by whoever turned the step on."""
    if not app:
        user.totp_secret = None
        user.totp_counter = None
    shown = shown | await shown_in(db, session)
    kept, dropped = await drop_others(db, user, shown, by_keys=by_keys)
    await revoke_other_sessions(db, session, kept_passkeys=kept)
    await db.execute(delete(SecondStepChallenge).where(SecondStepChallenge.user_id == user.id))
    return await _new_recovery_codes(db, user), dropped


async def _done(
    db: AsyncSession,
    settings: Settings,
    user: User,
    codes: list[str] | None,
    dropped: list[str],
) -> SecondStepOn:
    await db.flush()
    result = SecondStepOn(
        second_step=await _mine(db, settings, user),
        recovery_codes=codes,
        removed_passkeys=dropped,
    )
    await db.commit()
    return result


async def _turn_on(
    db: AsyncSession,
    settings: Settings,
    user: User,
    session: SessionRow,
    *,
    proof: bytes | None,
    how: str,
    shown: set[uuid.UUID],
    app: bool,
) -> SecondStepOn:
    first = user.second_step_at is None
    proven = (first or not user.second_step_proven) and await _proven(db, user, proof)
    codes, dropped = None, list[str]()
    if first or proven:
        by_keys = await _shows_keys(db, user, proof)
        codes, dropped = await _begin(db, user, session, shown=shown, app=app, by_keys=by_keys)
    if first:
        user.second_step_at = now()
        user.second_step_proven = False
    if proven:
        user.second_step_proven = True
    session.second_step_at = now()
    await audit.append(
        db,
        audit.AuditAction.USER_SECOND_STEP_ON,
        actor_id=user.id,
        object_id=user.id,
        instance=True,
        note=how,
    )
    kind: second_step_notices.Kind = "on" if first else "proven" if proven else "changed"
    await second_step_notices.notify(db, user, kind, names=dropped)
    return await _done(db, settings, user, codes, dropped)


@me_router.post("/authenticator")
async def set_authenticator(
    body: AuthenticatorCode, auth: SettingUpAuth, db: Session, settings: AppSettings
) -> SecondStepOn:
    """Turn the second step on with an authenticator app, or move it to another one, with the first
    code the app shows. Changing it needs the second step passed in the last minutes (403
    `second-step-required`)."""
    user, session = await _locked(db, auth)
    await _require_may_turn_on(db, user)
    assurance.require_recent(user, session)
    secret = _secret_of(settings, user, body.setup)
    code = _spelled(body.code)
    step = _matching_step(secret, code, now(), None) if len(code) == DIGITS else None
    if step is None:
        raise _wrong_code()
    user.totp_secret = _seal(settings, "totp-secret", user.id, secret)
    user.totp_counter = step
    return await _turn_on(
        db,
        settings,
        user,
        session,
        proof=body.keys_proof,
        how="authenticator",
        shown=set(),
        app=True,
    )


class UsePasskey(KeysProof):
    assertion: PasskeyAssertion | None = None
    """An assertion by one of the caller's passkeys, over a challenge from
    `POST /v1/me/passkeys/confirm/options`; not needed for one this session registered or signed
    in with."""


@me_router.post("/passkey")
async def use_passkeys(
    body: UsePasskey, auth: SettingUpAuth, db: Session, settings: AppSettings
) -> SecondStepOn:
    """Turn the second step on with a passkey the caller has here: one asserted now, or registered
    or signed in with in this session (409 `no-passkey` without one, 403 `confirmation-required`
    when the account has only others). Signing in with an emailed code then needs a passkey, or a
    recovery code. The account's other passkeys go, but those that open its keys when `keysProof`
    shows them: they could be anybody's who had the mailbox, and the email names them."""
    await _require_may_turn_on(db, auth.user)
    assurance.require_recent(auth.user, auth.session)
    if await _passkeys(db, auth.user.id) == 0:
        raise ProblemError(409, "no-passkey", "Register a passkey first.")
    shown = await shown_in(db, auth.session)
    if body.assertion is not None or not shown:
        shown.add(await confirm_with_passkey(db, auth.user, body.assertion, settings))
    user, session = await _locked(db, auth)
    await _require_may_turn_on(db, user)
    assurance.require_recent(user, session)
    return await _turn_on(
        db,
        settings,
        user,
        session,
        proof=body.keys_proof,
        how="passkey",
        shown=shown,
        # Kept as it is where the step is on already, and this only adds a passkey to it.
        app=False,
    )


class ProveSecondStep(ApiModel):
    keys_proof: Annotated[Base64Bytes, byte_length(64, 64)]
    """As `KeysProof` has it: the account's keys are open."""
    code: Code | None = None
    """What the authenticator app shows now; not a recovery code."""
    assertion: PasskeyAssertion | None = None
    """Or an assertion by one of the caller's passkeys, over a challenge from
    `POST /v1/me/passkeys/confirm/options`."""


@me_router.post("/prove")
async def prove_second_step(
    body: ProveSecondStep, auth: SettingUpAuth, db: Session, settings: AppSettings
) -> SecondStepOn:
    """Show that the second step is the account's owner's, where it was turned on with nothing more
    than the mailbox (``assurance``): with the account's keys (403 `keys-proof-invalid`), and what
    passes the step now. Whatever was not shown goes, as when it is turned on, and the recovery
    codes are new. Changes nothing once it is proven."""
    _require_on(auth.user)
    if not await _proven(db, auth.user, body.keys_proof):
        raise ProblemError(
            403, "keys-proof-invalid", "The account's keys do not vouch for this request."
        )
    asked = StepUp(code=body.code, assertion=body.assertion)
    passkey = await step_up(db, settings, auth.user, asked, recovery=False)
    user, session = await _locked(db, auth)
    _require_on(user)
    session.second_step_at = now()
    if user.second_step_proven or not await _proven(db, user, body.keys_proof):
        return await _done(db, settings, user, None, [])
    codes, dropped = await _begin(
        db,
        user,
        session,
        shown=set() if passkey is None else {passkey},
        app=passkey is None,
        by_keys=True,
    )
    user.second_step_proven = True
    await _audit_proven(db, user, actor_id=user.id)
    await second_step_notices.notify(db, user, "proven", names=dropped)
    return await _done(db, settings, user, codes, dropped)


async def _audit_proven(db: AsyncSession, user: User, *, actor_id: uuid.UUID | None) -> None:
    await audit.append(
        db,
        audit.AuditAction.USER_SECOND_STEP_PROVEN,
        actor_id=actor_id,
        object_id=user.id,
        instance=True,
    )


async def vouch_for(db: AsyncSession, user: User, *, actor_id: uuid.UUID | None) -> bool:
    """A person made sure that ``user``'s second step, on but unproven, is theirs: a superadmin, or
    an operator on the server. Audited in the instance chain and emailed; whether there was a step
    to confirm. The caller locks ``user`` and commits.

    Everything the step takes was made by whoever turned it on (``_begin``), so there is nothing to
    take away. It says nothing about the keys, which somebody else may have made: they would prove
    the next step, after a reset. Nor does a word about the keys say anything about the step."""
    if user.second_step_at is None or user.second_step_proven:
        return False
    user.second_step_proven = True
    await _audit_proven(db, user, actor_id=actor_id)
    await second_step_notices.notify(db, user, "confirmed")
    return True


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
) -> uuid.UUID | None:
    """Check that the person at the keyboard is ``user`` now, with a passkey or a code (403
    `confirmation-required` without either), and say which passkey, if one. Commits, so what they
    gave confirms one thing."""
    code = confirmation.code if confirmation is not None else None
    if code is None:
        assertion = confirmation.assertion if confirmation is not None else None
        return await confirm_with_passkey(db, user, assertion, settings)
    user = await db.get_one(User, user.id, with_for_update=True, populate_existing=True)
    try:
        right = await _take_code(db, settings, user, code, recovery=recovery)
    finally:
        await db.commit()
    if not right:
        raise _wrong_code()
    return None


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
    # Another admin's word was about the step that goes.
    await db.execute(
        update(Membership)
        .where(Membership.user_id == user.id, Membership.admin_confirmed_at.is_not(None))
        .values(admin_confirmed_at=None)
    )
    user.totp_secret = None
    user.totp_counter = None
    await db.execute(delete(RecoveryCode).where(RecoveryCode.user_id == user.id))
    await db.execute(delete(SecondStepChallenge).where(SecondStepChallenge.user_id == user.id))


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
