"""How much stands behind an account beyond its mailbox (spec §9).

**The second sign-in step** is for admins: superadmins and the admins of projects. A passkey is
the whole sign-in, second step included; anyone else who has it on gives a code from their
authenticator app after the emailed one (``auth.second_step``). An admin who has not turned it on
may put it off until ``users.second_step_due``: 30 days after the upgrade that brought it, or
``second_step_grace_days`` after they first use Yggdrasil as an admin. From then on their session
can do nothing but turn it on (``auth.sessions.CurrentAuth``), which they do on the spot, so
nobody is locked out.

Turning it on takes no more than being signed in, and an emailed code opens a session. So whoever
took an admin's mailbox before the admin turned it on could turn it on in their place.
``second_step_proven`` tells the two apart: it is set when the request carries a signature by the
account's keys, which the mailbox does not give, or when the account never had keys. Only then does
the second step replace a person's confirmation where one is needed (``projects.policy``).
"""

from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth.models import Session, User
from ygg_api.errors import ProblemError
from ygg_api.projects.models import Membership, MembershipState
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

_ADMIN = "admin"
"""``projects.authz.Role.ADMIN``, whose module needs this one."""
RECENT = timedelta(minutes=10)
"""How long passing the second step lets a session change it."""


class SecondStepState(ApiModel):
    """What the app has to ask about the second sign-in step."""

    on: bool
    due: datetime | None = None
    """Off, and this admin has to turn it on by then; null for everybody else."""
    required: bool = False
    """That time has passed: every other request answers 403 `second-step-setup`."""


async def is_admin(db: AsyncSession, user: User) -> bool:
    """Whether the second step is for this account: a superadmin, or an admin of a project."""
    if user.is_superadmin:
        return True
    found = await db.scalar(
        select(Membership.project_id)
        .where(
            Membership.user_id == user.id,
            Membership.role == _ADMIN,
            Membership.state != MembershipState.REMOVED,
        )
        .limit(1)
    )
    return found is not None


async def settle(db: AsyncSession, settings: Settings, user: User) -> SecondStepState:
    """The account's state, its time to turn the second step on started or stopped as they became
    an admin or no longer are one. Stored as a session opens and at each refresh, whose routes
    commit; `GET /v1/me` only reads it."""
    if user.second_step_at is not None:
        return SecondStepState(on=True)
    if not await is_admin(db, user):
        user.second_step_due = None
        return SecondStepState(on=False)
    now = datetime.now(UTC)
    if user.second_step_due is None:
        user.second_step_due = now + timedelta(days=settings.second_step_grace_days)
    return SecondStepState(on=False, due=user.second_step_due, required=user.second_step_due <= now)


async def overdue(db: AsyncSession, user: User) -> bool:
    """Whether this admin's time to turn the second step on is over. Costs a query only for
    those."""
    return (
        user.second_step_at is None
        and user.second_step_due is not None
        and user.second_step_due <= datetime.now(UTC)
        and await is_admin(db, user)
    )


def setup_required() -> ProblemError:
    return ProblemError(
        403,
        "second-step-setup",
        "Admins sign in with a second step: open Yggdrasil in a browser and set it up.",
    )


def vouches(user: User, session: Session) -> bool:
    """Whether ``session`` shows more than the account's mailbox: it passed a second step that
    whoever holds the account turned on."""
    return (
        user.second_step_at is not None
        and user.second_step_proven
        and session.second_step_at is not None
    )


def require_recent(user: User, session: Session) -> None:
    """Refuse a change of how the account is protected unless its second step, once on, was passed
    in the last minutes: an unattended session, or one an emailed code opened, changes nothing."""
    if user.second_step_at is None:
        return
    passed = session.second_step_at
    if passed is None or passed < datetime.now(UTC) - RECENT:
        raise ProblemError(
            403, "second-step-required", "Confirm it is you with your second sign-in step."
        )
