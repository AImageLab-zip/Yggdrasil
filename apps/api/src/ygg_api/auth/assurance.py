"""How much stands behind an account beyond its mailbox (spec §9).

**The second sign-in step** is for admins: superadmins and the admins of projects. Whoever has it
on gives a code from their authenticator app after the emailed one (``auth.second_step``). An admin
who has not turned it on may put it off until ``users.second_step_due``: 30 days after the upgrade
that brought it, or ``second_step_grace_days`` after they first use Yggdrasil as an admin. From then
on their session can do nothing but turn it on (``auth.sessions.CurrentAuth``), which they do on the
spot, so nobody is locked out.

**Once it is on, it counts**, whoever turned it on (owner decision of 24 December 2026): nobody
proves that it is theirs, or waits for somebody else to say so. Turning it on takes no more than
being signed in, and an emailed code opens a session. So whoever takes an admin's mailbox before
the admin has turned it on can turn it on in their place; the address is told, and an operator
resets it.

Every other session ends the moment the step is turned on: the mailbox alone could have opened it.
"""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth.models import Session, SignInMethod, User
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
    replaces_passkey: bool = False
    """A passkey, which no longer works, opened one of this admin's sessions of the last weeks: the
    set-up page says so."""


async def lock(db: AsyncSession, user_id: Select[uuid.UUID]) -> User | None:
    """The account ``user_id`` finds, locked. **The account's row comes first**, before its
    sessions, challenges and codes: turning the second step on takes all of them, and
    somebody refreshing or signing in elsewhere at the same moment would otherwise wait for it in a
    circle."""
    return await db.scalar(
        select(User)
        .where(User.id == user_id.scalar_subquery())
        .with_for_update()
        .execution_options(populate_existing=True)
    )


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
    if user.second_step_due is None:
        user.second_step_due = datetime.now(UTC) + timedelta(days=settings.second_step_grace_days)
    # Ended sessions are kept a while (``auth.housekeeping``).
    by_passkey = select(Session.id).where(
        Session.user_id == user.id, Session.method == SignInMethod.PASSKEY
    )
    had_passkey = await db.scalar(by_passkey.limit(1))
    return SecondStepState(
        on=False,
        due=user.second_step_due,
        required=_time_is_over(user),
        replaces_passkey=had_passkey is not None,
    )


def _time_is_over(user: User) -> bool:
    """Whether this admin's time to turn the second step on is over; false for everybody else."""
    return user.second_step_due is not None and user.second_step_due <= datetime.now(UTC)


async def overdue(db: AsyncSession, user: User) -> bool:
    """Whether this admin's time to turn the second step on is over. Costs a query only for
    those."""
    return user.second_step_at is None and _time_is_over(user) and await is_admin(db, user)


def setup_required() -> ProblemError:
    return ProblemError(
        403,
        "second-step-setup",
        "Admins sign in with a second step: open Yggdrasil in a browser and set it up.",
    )


def vouches(user: User, session: Session) -> bool:
    """Whether ``session`` shows more than the account's mailbox: it passed the second step."""
    return user.second_step_at is not None and session.second_step_at is not None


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
