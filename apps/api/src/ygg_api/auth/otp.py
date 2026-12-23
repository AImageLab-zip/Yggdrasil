"""Email one-time codes: ``POST /v1/auth/otp`` and ``POST /v1/auth/otp/verify``.

A code is 8 digits, valid ``otp_ttl_seconds``, single use and burnt after ``otp_max_attempts``
wrong guesses. Only HMAC-SHA256(pepper, purpose, email, code) is stored. Requesting a code
answers 202 whatever the address and does the same work either way: the email job decides
whether there is an account to mail, since sign-in codes go only to existing accounts (review
finding L15).

Abuse resistance (review findings M9 and L2):

- Requests are limited per client network, per (address, network) and, higher, per address, so
  a third party elsewhere cannot use up the address's requests.
- A new request replaces only the live codes requested from the same network; up to
  ``LIVE_CODES`` stay live, each with its own attempts, and a check tries all of them.
- Failed checks are counted per address across codes and networks (``OtpGuard``): past
  ``otp_failures_per_day`` each one delays the next check, growing to
  ``otp_failure_max_delay_seconds``. Passkey sign-in is unaffected. So that wrong guesses from
  elsewhere cannot keep the owner out (audit SEC2-04), a network that asked for one of the live
  codes keeps checking its own codes while the address is delayed, under a budget of its own
  (the same settings, per address and network); others wait. While the address is delayed a
  guess thus tries one code (a new request replaces its network's), at most
  ``otp_max_attempts`` times, and codes per hour are capped per address. Addresses are counted by
  their mailbox (``mailbox_key``: subaddresses count as their base address).

Purpose ``sign-up`` (``auth.signup``) needs a solved proof of work per code request and, like
``verify-email``, mails addresses without an account; its code creates a demo account, or signs
in to the address's account.

Purpose ``verify-email`` proves control of an address that may have no account (project
requests): a correct code yields a single-use verification token, redeemed with
``redeem_email_verification``.

An account whose second step is on (``auth.second_step``) gets a challenge in place of a session.
Before the emailed code was right, nothing in the answers or in their timing tells whether an
address has an account, or what it needs.

The email job carries the code encrypted under a key derived from the pepper, so the job
table is no weaker than the hashed codes.
"""

import base64
import hashlib
import hmac
import logging
import os
import secrets
import uuid
from datetime import datetime, timedelta
from typing import Annotated, Literal

import procrastinate
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import APIRouter, Request, Response
from pydantic import Field, StringConstraints
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import jobs, mail
from ygg_api.auth import guard, ratelimit, signup
from ygg_api.auth.models import (
    OtpChallenge,
    OtpPurpose,
    SignInMethod,
    User,
    UserStatus,
)
from ygg_api.auth.second_step import SecondStepNeeded, ask
from ygg_api.auth.sessions import AppSettings, client_network, now, start_session
from ygg_api.auth.tokens import new_token, token_hash
from ygg_api.auth.users import Email, Me, mailbox_key
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.i18n import Locale, catalog, pick
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings, get_settings

EMAIL_VERIFICATION_TTL = timedelta(hours=1)
CODE_DIGITS = 8
LIVE_CODES = 3
"""Live codes kept per address and purpose; a check tries each of them."""

router = APIRouter(prefix="/auth/otp", tags=["auth"])
logger = logging.getLogger(__name__)


def _key(settings: Settings, label: str) -> bytes:
    return hmac.digest(settings.auth_pepper.get_secret_value().encode(), label.encode(), "sha256")


def code_hash(settings: Settings, purpose: OtpPurpose, email: str, code: str) -> bytes:
    return hmac.digest(
        _key(settings, "otp-code"), f"{purpose}\0{email}\0{code}".encode(), hashlib.sha256
    )


def _mail_aad(to: str, purpose: str) -> bytes:
    return f"{to}\0{purpose}".encode()


def seal_code(settings: Settings, to: str, purpose: OtpPurpose, code: str) -> str:
    nonce = os.urandom(12)
    sealed = AESGCM(_key(settings, "otp-mail")).encrypt(
        nonce, code.encode(), _mail_aad(to, purpose)
    )
    return base64.b64encode(nonce + sealed).decode()


def open_code(settings: Settings, to: str, purpose: str, sealed: str) -> str:
    raw = base64.b64decode(sealed)
    code = AESGCM(_key(settings, "otp-mail")).decrypt(raw[:12], raw[12:], _mail_aad(to, purpose))
    return code.decode()


TEXTS = catalog(
    "otp",
    {
        "en": {
            "sign-in.subject": "Yggdrasil sign-in code",
            "sign-in.intro": "Your sign-in code is",
            "sign-in.outro": "It expires in {minutes} minutes. If you did not try to sign in, "
            "ignore this email.",
            "sign-up.subject": "Yggdrasil sign-up code",
            "sign-up.intro": "Your code to sign up to Yggdrasil is",
            "sign-up.outro": "It expires in {minutes} minutes. If you already have an account, "
            "the code signs you in to it. If you did not try to sign up, ignore this email.",
            "verify-email.subject": "Yggdrasil verification code",
            "verify-email.intro": "Your email verification code is",
            "verify-email.outro": "It expires in {minutes} minutes. If you did not try to verify "
            "this address, ignore this email.",
        },
        "it": {
            "sign-in.subject": "Codice di accesso a Yggdrasil",
            "sign-in.intro": "Il tuo codice di accesso è",
            "sign-in.outro": "Scade tra {minutes} minuti. Se non hai provato ad accedere, ignora "
            "questa email.",
            "sign-up.subject": "Codice di registrazione a Yggdrasil",
            "sign-up.intro": "Il tuo codice per registrarti a Yggdrasil è",
            "sign-up.outro": "Scade tra {minutes} minuti. Se hai già un account, il codice ti fa "
            "accedere a quello. Se non hai provato a registrarti, ignora questa email.",
            "verify-email.subject": "Codice di verifica Yggdrasil",
            "verify-email.intro": "Il tuo codice di verifica dell'indirizzo email è",
            "verify-email.outro": "Scade tra {minutes} minuti. Se non hai provato a verificare "
            "questo indirizzo, ignora questa email.",
        },
    },
)


@jobs.app.task(
    name="auth.send_otp_email",
    retry=procrastinate.RetryStrategy(max_attempts=4, wait=15),
)
async def send_otp_email(
    to: str, purpose: str, sealed_code: str, locale: str | None = None
) -> None:
    """Mail a code, in the account's language, else the request's. A sign-in code is
    mailed only when the address has an account: the request queued this job either way, so
    its answer and timing do not tell (review finding L15)."""
    settings = get_settings()
    async with jobs.session() as db:
        account = (
            await db.execute(select(User.id, User.locale).where(User.email == to))
        ).one_or_none()
    if OtpPurpose(purpose) is OtpPurpose.SIGN_IN and account is None:
        logger.info("Sign-in code not sent: no account", extra={"purpose": purpose})
        return
    code = open_code(settings, to, purpose, sealed_code)
    chosen = pick(account.locale if account else None, locale, settings.default_locale)
    texts = TEXTS[chosen]
    subject, intro = texts[f"{purpose}.subject"], texts[f"{purpose}.intro"]
    outro = texts[f"{purpose}.outro"].format(minutes=settings.otp_ttl_seconds // 60)
    text = f"{intro}\n\n    {code}\n\n{outro}\n"
    html = f"<p>{intro}</p>{mail.code(code)}<p>{outro}</p>"
    msg = mail.message(settings, to=to, subject=subject, text=text, html=html, locale=chosen)
    await mail.send(settings, msg)
    logger.info("Code email sent", extra={"purpose": purpose})


class OtpRequest(ApiModel):
    email: Email
    purpose: OtpPurpose
    locale: Locale | None = None
    """The page's language: the code email uses it unless the account chose one."""
    proof: signup.SignUpProof | None = None
    """Purpose ``sign-up`` only, and required there: a solved ``GET /v1/auth/sign-up/challenge``."""


Code = Annotated[str, StringConstraints(pattern=rf"^[0-9]{{{CODE_DIGITS}}}$")]


class OtpVerify(ApiModel):
    email: Email
    purpose: OtpPurpose
    code: Code
    remember: bool | None = None
    """Signing in: whether the person asked to be remembered on this browser (as when it is left
    out). If not, the session ends with the browser, and the next sign-in there is a new browser's
    again."""
    second_step: bool | None = None
    """True: the client can go on with the account's second step (`SecondStepResult`). One that
    cannot gets 403 `second-step-unsupported` for an account that has it on."""


class SignedInResult(ApiModel):
    purpose: Literal["sign-in"]
    user: Me


class SignedUpResult(ApiModel):
    purpose: Literal["sign-up"]
    user: Me
    created: bool
    """A demo account was created; false when the address already had an account, now signed
    in."""


class SecondStepResult(SecondStepNeeded):
    purpose: Literal["second-step"]


class EmailVerifiedResult(ApiModel):
    purpose: Literal["verify-email"]
    verification_token: str
    """Single-use proof that the address was verified; pass it to the request that needs it."""
    expires_at: datetime


OtpResult = Annotated[
    SignedInResult | SignedUpResult | SecondStepResult | EmailVerifiedResult,
    Field(discriminator="purpose"),
]


def require_requests_open(settings: Settings) -> None:
    """Refuse when the instance takes no project requests (``YGG_PROJECT_REQUESTS``)."""
    if not settings.project_requests:
        raise ProblemError(404, "requests-closed", "This instance takes no project requests.")


@router.post("", status_code=202, response_class=Response)
async def request_code(
    body: OtpRequest, request: Request, db: Session, settings: AppSettings
) -> Response:
    """Email a code. The answer, and the work done, are the same whether or not a code is sent."""
    if body.purpose is OtpPurpose.VERIFY_EMAIL:
        # Addresses are verified only for project requests.
        require_requests_open(settings)
    if body.purpose is OtpPurpose.SIGN_UP:
        signup.require_open(settings)
        await signup.spend_proof(db, settings, body.proof)
    network = client_network(request)
    mailbox = mailbox_key(body.email)
    await ratelimit.hit(db, settings, "otp-request-ip", network, settings.auth_requests_per_ip)
    await ratelimit.hit(
        db, settings, "otp-email-network", f"{mailbox}\0{network}", settings.otp_requests_per_email
    )
    await ratelimit.hit(db, settings, "otp-email", mailbox, settings.otp_requests_per_email_total)

    timestamp = now()
    tag = ratelimit.subject_hash(settings, "otp-network", network)
    live = (
        OtpChallenge.email == body.email,
        OtpChallenge.purpose == body.purpose,
        OtpChallenge.used_at.is_(None),
    )
    # A new code replaces the live ones requested from the same network, not anyone else's.
    await db.execute(
        update(OtpChallenge).where(*live, OtpChallenge.network_tag == tag).values(used_at=timestamp)
    )
    code = f"{secrets.randbelow(10**CODE_DIGITS):0{CODE_DIGITS}d}"
    db.add(
        OtpChallenge(
            id=uuid.uuid7(),
            email=body.email,
            purpose=body.purpose,
            code_hash=code_hash(settings, body.purpose, body.email, code),
            expires_at=timestamp + timedelta(seconds=settings.otp_ttl_seconds),
            network_tag=tag,
        )
    )
    await db.flush()
    # At most LIVE_CODES stay live: the newest.
    newest = select(OtpChallenge.id).where(*live).order_by(OtpChallenge.id.desc()).limit(LIVE_CODES)
    await db.execute(
        update(OtpChallenge)
        .where(*live, OtpChallenge.id.not_in(newest.scalar_subquery()))
        .values(used_at=timestamp)
    )
    # Queued for every address; the job mails sign-in codes to existing accounts only.
    await jobs.defer(
        db,
        send_otp_email,
        to=body.email,
        purpose=body.purpose.value,
        sealed_code=seal_code(settings, body.email, body.purpose, code),
        locale=body.locale,
    )
    await db.commit()
    return Response(status_code=202)


@router.post("/verify")
async def verify_code(
    body: OtpVerify, request: Request, response: Response, db: Session, settings: AppSettings
) -> OtpResult:
    """Check a code. Sign-in codes open a session, or ask for the account's second step;
    verify-email codes yield a token."""
    await ratelimit.hit(
        db, settings, "otp-verify-ip", client_network(request), settings.auth_requests_per_ip
    )
    timestamp = now()
    network = client_network(request)
    challenges = (
        await db.scalars(
            select(OtpChallenge)
            .where(
                OtpChallenge.email == body.email,
                OtpChallenge.purpose == body.purpose,
                OtpChallenge.used_at.is_(None),
                OtpChallenge.expires_at > timestamp,
            )
            .order_by(OtpChallenge.id.desc())
            .limit(LIVE_CODES)
            .with_for_update()
        )
    ).all()
    mailbox = mailbox_key(body.email)
    address = await guard.of(db, settings, "otp-failures", mailbox, timestamp)
    # The codes this network asked for, and its own failures for the address (audit SEC2-04).
    tag = ratelimit.subject_hash(settings, "otp-network", network)
    own = [c for c in challenges if c.network_tag == tag]
    own_guard = (
        await guard.of(db, settings, "otp-failures-network", f"{mailbox}\0{network}", timestamp)
        if own
        else None
    )
    if guard.delayed(address, timestamp):
        # Past the address's budget only a network that asked for a live code may still check
        # it, its own codes only and within its own budget: someone else's wrong guesses must not
        # keep the owner out.
        if own_guard is None or guard.delayed(own_guard, timestamp):
            await db.commit()  # the attempt counts against the client network
            delayed = address if own_guard is None else own_guard
            raise guard.refused(delayed, timestamp)
        challenges = own
    expected = code_hash(settings, body.purpose, body.email, body.code)
    matches = [c for c in challenges if hmac.compare_digest(c.code_hash, expected)]
    if not matches:
        # The guess was tried against every live code, so each counts it.
        for challenge in challenges:
            challenge.attempts += 1
            if challenge.attempts >= settings.otp_max_attempts:
                challenge.used_at = timestamp
        guard.count_failure(address, settings, timestamp)
        if own_guard is not None:
            guard.count_failure(own_guard, settings, timestamp)
        await db.commit()
        raise _invalid_code()
    challenge = matches[0]
    # The address is proven: the other live codes are void too.
    for live in challenges:
        live.used_at = timestamp

    if body.purpose is OtpPurpose.VERIFY_EMAIL:
        token = new_token()
        challenge.grant_hash = token_hash(token)
        challenge.grant_expires_at = timestamp + EMAIL_VERIFICATION_TTL
        await db.commit()
        return EmailVerifiedResult(
            purpose="verify-email",
            verification_token=token,
            expires_at=challenge.grant_expires_at,
        )

    # Locked: a session opened as the second step is being turned on would outlive it.
    user = await db.scalar(select(User).where(User.email == body.email).with_for_update())
    created = False
    if user is None and body.purpose is OtpPurpose.SIGN_UP:
        user = await signup.create_demo_account(db, request, settings, body.email)
        created = True
    refusal = _sign_in_refusal(user)
    if refusal is not None or user is None:
        await db.commit()  # the code is spent either way
        raise refusal or _invalid_code()
    remember = body.remember is not False
    if user.second_step_at is not None:
        # The code is spent either way: it says no more than that the mailbox is theirs.
        needed = await ask(db, user, remember=remember) if body.second_step else None
        await db.commit()
        if needed is None:
            raise ProblemError(
                403,
                "second-step-unsupported",
                "This account signs in with a second step: reload the page, or update ygg.",
            )
        return SecondStepResult(purpose="second-step", **needed.model_dump())
    me = await start_session(
        db, request, response, user, SignInMethod.OTP, settings, remember=remember
    )
    await db.commit()
    if body.purpose is OtpPurpose.SIGN_UP:
        return SignedUpResult(purpose="sign-up", user=me, created=created)
    return SignedInResult(purpose="sign-in", user=me)


def _invalid_code() -> ProblemError:
    return ProblemError(400, "otp-invalid", "The code is wrong, expired or already used.")


def _sign_in_refusal(user: User | None) -> ProblemError | None:
    if user is None:
        return _invalid_code()
    if user.status is UserStatus.SUSPENDED:
        return ProblemError(403, "account-suspended", "This account is suspended.")
    return None


async def redeem_email_verification(db: AsyncSession, token: str) -> str | None:
    """The address a verify-email token proves, or None. The token is spent; caller commits."""
    challenge = await db.scalar(
        select(OtpChallenge)
        .where(
            OtpChallenge.grant_hash == token_hash(token),
            OtpChallenge.grant_expires_at > now(),
        )
        .with_for_update()
    )
    if challenge is None:
        return None
    challenge.grant_hash = None
    return challenge.email
