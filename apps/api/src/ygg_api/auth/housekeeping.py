"""Periodic cleanup of expired sign-in state."""

import logging
from datetime import timedelta
from typing import Any, cast

from sqlalchemy import CursorResult, delete, or_

from ygg_api import jobs
from ygg_api.auth.browsers import COOKIE_MAX_AGE
from ygg_api.auth.models import (
    AccessToken,
    ActivityHour,
    DeviceApproval,
    KnownBrowser,
    OtpChallenge,
    OtpGuard,
    RateLimitCounter,
    SecondStepChallenge,
    Session,
    SpentProof,
    WebAuthnChallenge,
)
from ygg_api.auth.sessions import now
from ygg_api.auth.signup import DAY_SECONDS
from ygg_api.settings import get_settings

# Revoked and expired sessions stay listed nowhere, but are kept a while for investigations.
SESSION_RETENTION = timedelta(days=30)
# Hours in which accounts were active (`GET /v1/admin/activity`): eight weeks show the weekly
# pattern a superadmin needs to pick a time for maintenance.
ACTIVITY_RETENTION = timedelta(days=56)

logger = logging.getLogger(__name__)


@jobs.app.periodic(cron="*/15 * * * *")
@jobs.app.task(name="auth.cleanup", **jobs.alone("auth.cleanup"))
async def cleanup(timestamp: int) -> None:
    """Delete expired codes, past days' failure counts, ceremonies, rate-limit windows, access
    tokens, spent sign-up proofs, old sessions and activity hours."""
    del timestamp  # the scheduled time; cleanup is relative to now
    settings = get_settings()
    current = now()
    statements = {
        "otp_challenges": delete(OtpChallenge).where(
            OtpChallenge.expires_at < current,
            or_(OtpChallenge.grant_expires_at.is_(None), OtpChallenge.grant_expires_at < current),
        ),
        # A guard matters for its day (and a delay may run into the next one).
        "otp_guards": delete(OtpGuard).where(
            OtpGuard.day < (current - timedelta(days=1)).date(),
            or_(OtpGuard.next_at.is_(None), OtpGuard.next_at < current),
        ),
        "webauthn_challenges": delete(WebAuthnChallenge).where(
            WebAuthnChallenge.expires_at < current
        ),
        # The longest window is the sign-up limits' day.
        "rate_limit_counters": delete(RateLimitCounter).where(
            RateLimitCounter.window_start
            < current - timedelta(seconds=max(settings.rate_limit_window_seconds, DAY_SECONDS))
        ),
        "spent_proofs": delete(SpentProof).where(SpentProof.expires_at < current),
        "access_tokens": delete(AccessToken).where(AccessToken.expires_at < current),
        "device_approvals": delete(DeviceApproval).where(DeviceApproval.expires_at < current),
        "second_step_challenges": delete(SecondStepChallenge).where(
            SecondStepChallenge.expires_at < current
        ),
        "known_browsers": delete(KnownBrowser).where(
            KnownBrowser.last_seen_at < current - timedelta(seconds=COOKIE_MAX_AGE)
        ),
        "sessions": delete(Session).where(
            or_(Session.expires_at < current, Session.revoked_at.is_not(None)),
            or_(
                Session.expires_at < current - SESSION_RETENTION,
                Session.revoked_at < current - SESSION_RETENTION,
            ),
        ),
        "activity_hours": delete(ActivityHour).where(
            ActivityHour.hour < current - ACTIVITY_RETENTION
        ),
    }
    async with jobs.session() as db:
        deleted = {
            name: cast("CursorResult[Any]", await db.execute(stmt)).rowcount
            for name, stmt in statements.items()
        }
        await db.commit()
    logger.info("Auth cleanup", extra={"deleted": deleted})
