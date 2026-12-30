"""Public sign-up (spec §9): anyone may create a demo account, when the operator allows it.

Off unless ``YGG_PUBLIC_SIGN_UP`` is set. The steps:

1. ``GET /v1/auth/sign-up/challenge``: a proof-of-work challenge, signed by the server and
   valid ``PROOF_TTL``. The browser finds the number ``n`` (at most ``maxNumber``) for which
   SHA-256(salt ‖ n), in hex, equals ``challenge``: on average half of
   ``sign_up_proof_difficulty`` hashes. The scheme is ALTCHA's, computed here and in the web app
   with the standard SHA-256 and HMAC, no third-party service.
2. ``POST /v1/auth/otp`` with purpose ``sign-up`` and the solved ``proof``: each proof requests
   one code (``spent_proofs``), on top of the code requests' usual limits. The code is mailed
   whether or not the address has an account, so the answer does not tell.
3. ``POST /v1/auth/otp/verify`` with purpose ``sign-up``: the code proves the address. An
   address without an account gets a demo account (``AccountTier.DEMO``), limited per client
   network and for the whole instance per UTC day; an address with one is signed in to it, as by
   a sign-in code. The web app then asks for the profile and the research-use terms
   (``auth.profile``) before anything else.

A demo account is an ordinary account otherwise: it sees only projects it is invited to.
"""

import hashlib
import hmac
import logging
import secrets
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Request
from pydantic import Field, StringConstraints
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import legal_texts
from ygg_api.auth import ratelimit
from ygg_api.auth.models import AccountTier, SpentProof, User
from ygg_api.auth.sessions import AppSettings, client_network, now
from ygg_api.auth.users import get_or_create_user
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

PROOF_TTL = timedelta(minutes=10)
"""How long a challenge may be solved and used."""
DAY_SECONDS = 86400
"""The window of the daily sign-up limits: a UTC day."""

router = APIRouter(prefix="/auth/sign-up", tags=["auth"])
logger = logging.getLogger(__name__)


class SignUpChallenge(ApiModel):
    """A proof-of-work challenge: find ``number`` ≤ ``maxNumber`` with
    hex(SHA-256(salt ‖ number)) = ``challenge``."""

    algorithm: Literal["SHA-256"] = "SHA-256"
    challenge: str
    salt: str
    max_number: int
    signature: str
    """The server's HMAC of ``challenge``: send it back with the solution."""


Hex = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]


class SignUpProof(ApiModel):
    """A solved ``SignUpChallenge``."""

    salt: Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{24}\.[0-9]{10}$")]
    """As issued: 24 hex digits, a dot and the expiry in epoch seconds (10 digits)."""
    number: Annotated[int, Field(ge=0, le=100_000_000)]
    signature: Hex


def require_open(settings: Settings) -> None:
    """Refuse when the instance takes no sign-ups (``YGG_PUBLIC_SIGN_UP``), or has no privacy notice
    or terms to show yet (``legal_texts``)."""
    if not legal_texts.sign_up_open(settings):
        raise ProblemError(404, "sign-up-closed", "This instance takes no sign-ups.")


def _sign(settings: Settings, salt: str, challenge: str) -> str:
    """The server's HMAC of the salt and the challenge. Signing the salt too binds the expiry it
    carries: SHA-256(salt ‖ number) alone is ambiguous, as digits can move from the number to the
    salt (ALTCHA's salt splicing), which would give one solved challenge several salts."""
    key = hmac.digest(
        settings.auth_pepper.get_secret_value().encode(), b"sign-up-proof", hashlib.sha256
    )
    return hmac.new(key, f"{salt}\0{challenge}".encode(), hashlib.sha256).hexdigest()


def _hash(salt: str, number: int) -> str:
    return hashlib.sha256(f"{salt}{number}".encode()).hexdigest()


def new_challenge(settings: Settings) -> SignUpChallenge:
    expires = int((now() + PROOF_TTL).timestamp())
    salt = f"{secrets.token_hex(12)}.{expires}"
    challenge = _hash(salt, secrets.randbelow(settings.sign_up_proof_difficulty + 1))
    return SignUpChallenge(
        challenge=challenge,
        salt=salt,
        max_number=settings.sign_up_proof_difficulty,
        signature=_sign(settings, salt, challenge),
    )


def _proof_invalid() -> ProblemError:
    return ProblemError(
        400, "proof-invalid", "The sign-up check is wrong, expired or already used; start again."
    )


async def spend_proof(db: AsyncSession, settings: Settings, proof: SignUpProof | None) -> None:
    """Check a solved challenge and mark it used, in the caller's transaction."""
    if proof is None:
        raise _proof_invalid()
    expires = datetime.fromtimestamp(int(proof.salt.split(".", 1)[1]), UTC)
    expected = _sign(settings, proof.salt, _hash(proof.salt, proof.number))
    current = now()
    if (
        not hmac.compare_digest(expected, proof.signature)
        or expires <= current
        or expires > current + PROOF_TTL
    ):
        raise _proof_invalid()
    spent = await db.scalar(
        insert(SpentProof)
        .values(digest=hashlib.sha256(proof.salt.encode()).digest(), expires_at=expires)
        .on_conflict_do_nothing(index_elements=[SpentProof.digest])
        .returning(SpentProof.digest)
    )
    if spent is None:
        raise _proof_invalid()


async def create_demo_account(
    db: AsyncSession, request: Request, settings: Settings, email: str
) -> User:
    """A demo account for a verified address that has none, within the daily limits. The
    caller commits."""
    require_open(settings)
    network = client_network(request)
    await ratelimit.hit(
        db, settings, "sign-up-ip", network, settings.sign_up_per_ip, window_seconds=DAY_SECONDS
    )
    await ratelimit.hit(
        db,
        settings,
        "sign-up-instance",
        "instance",
        settings.sign_up_per_day,
        window_seconds=DAY_SECONDS,
    )
    user = await get_or_create_user(db, email)
    user.tier = AccountTier.DEMO
    logger.info("Demo account created")
    return user


@router.get("/challenge")
async def sign_up_challenge(
    request: Request, db: Session, settings: AppSettings
) -> SignUpChallenge:
    """A proof-of-work challenge to solve before asking for a sign-up code."""
    require_open(settings)
    await ratelimit.hit(
        db, settings, "sign-up-challenge", client_network(request), settings.auth_requests_per_ip
    )
    await db.commit()
    return new_challenge(settings)
