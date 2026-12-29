"""Failed code checks counted per subject and UTC day (``OtpGuard``; review finding M9): past
``otp_failures_per_day`` each one delays the next check, 1 minute at first, doubling up to
``otp_failure_max_delay_seconds``. For emailed codes (``auth.otp``) and authenticator codes
(``auth.second_step``).

Authenticator codes typed on an unknown browser, with no more than an email address before them,
have a budget of their own (``strangers``), which counts for weeks and then closes."""

import math
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth import ratelimit
from ygg_api.auth.models import OtpGuard
from ygg_api.errors import ProblemError
from ygg_api.settings import Settings

FIRST_FAILURE_DELAY_SECONDS = 60
STRANGER_FAILURES = 5
STRANGER_DAYS = 30
"""Wrong authenticator codes an address may get in this many days from browsers it does not know.
Each guess has 3 in a million, so about 1 in 5,500 a year for whoever never stops: less than
guessing emailed codes gives (1 in 2,300)."""


def delayed(guard: OtpGuard, timestamp: datetime) -> bool:
    return guard.next_at is not None and guard.next_at > timestamp


def refused(guard: OtpGuard, timestamp: datetime) -> ProblemError:
    wait = math.ceil((guard.next_at - timestamp).total_seconds()) if guard.next_at else 1
    return ProblemError(
        429,
        "rate-limited",
        "Too many wrong codes; try again later.",
        headers={"Retry-After": str(wait)},
    )


async def of(
    db: AsyncSession, settings: Settings, kind: str, key: str, timestamp: datetime
) -> OtpGuard:
    """A failure count (the address's, or an address's from one network), locked until the
    caller commits."""
    subject = ratelimit.subject_hash(settings, kind, key)
    await db.execute(
        insert(OtpGuard)
        .values(subject=subject, day=timestamp.date(), failures=0)
        .on_conflict_do_nothing(index_elements=[OtpGuard.subject])
    )
    guard = await db.scalar(select(OtpGuard).where(OtpGuard.subject == subject).with_for_update())
    if guard is None:  # pragma: no cover - the insert above guarantees a row
        raise RuntimeError("OTP guard row missing after insert")
    return guard


def count_failure(guard: OtpGuard, settings: Settings, timestamp: datetime) -> None:
    """One more failed check; past the daily budget, delay the next one (1 minute, doubling)."""
    if guard.day != timestamp.date():
        guard.day = timestamp.date()
        guard.failures = 0
    guard.failures += 1
    over = guard.failures - settings.otp_failures_per_day
    if over > 0:
        delay = min(
            FIRST_FAILURE_DELAY_SECONDS * 2 ** min(over - 1, 16),
            settings.otp_failure_max_delay_seconds,
        )
        guard.next_at = timestamp + timedelta(seconds=delay)


async def strangers(
    db: AsyncSession, settings: Settings, mailbox: str, timestamp: datetime
) -> OtpGuard:
    """The wrong authenticator codes for ``mailbox`` from browsers it does not know, locked until
    the caller commits; 429 `authenticator-closed` once they are used up, whether or not the
    address has an account. ``day`` is here the last day they count, set by the first of them, so
    that ``auth.housekeeping`` keeps the row until then."""
    guard = await of(db, settings, "authenticator-sign-in", mailbox, timestamp)
    today = timestamp.date()
    if guard.failures == 0 or guard.day < today:
        guard.failures = 0
        guard.day = today + timedelta(days=STRANGER_DAYS)
    if guard.failures >= STRANGER_FAILURES:
        raise ProblemError(
            429,
            "authenticator-closed",
            "Too many wrong codes. Sign in with a code by email instead.",
        )
    return guard
