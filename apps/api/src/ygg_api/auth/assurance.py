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
``second_step_proven`` tells the two apart. It is set by

- a signature by the account's keys, which the mailbox does not give;
- a person who made sure it was them: a superadmin, or ``ygg-admin`` on the server;
- until the admin's time is over, an account that never had keys: it has nothing else to show, and
  nobody is asked for more in that time.

Only a proven step replaces a person's confirmation where one is needed (``projects.policy``), and
once the time is over **an admin whose step is on but unproven has none of an admin's powers**
(``withheld``): the Console answers 403 `second-step-unproven`, and in a project they may do what an
annotator may (``projects.authz``), until they prove it or a person confirms them. Another admin may
do that for their own project alone (``memberships.admin_confirmed_at``).

Everything else an account signs in with starts from the moment the step is turned on
(``second_step._begin``): what the mailbox alone could have made before is gone.
"""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import Select, select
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
    unproven: bool = False
    """On, but turned on with nothing more than the mailbox: `POST /v1/me/second-step/prove`."""
    by_keys: bool = False
    """The account has keys that prove it; without, or once they were replaced with an emailed code,
    only a person can."""
    withheld: bool = False
    """Unproven, and an admin's time is over: what only admins may do waits (403
    `second-step-unproven`) until it is proven or a person confirms it."""


async def lock(db: AsyncSession, user_id: Select[uuid.UUID]) -> User | None:
    """The account ``user_id`` finds, locked. **The account's row comes first**, before its
    sessions, passkeys, challenges and codes: turning the second step on takes all of them, and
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
    on = user.second_step_at is not None
    if on and user.second_step_proven:
        return SecondStepState(on=True)
    if not await is_admin(db, user):
        user.second_step_due = None
        return SecondStepState(on=on, unproven=on, by_keys=on and _has_vouched_keys(user))
    if user.second_step_due is None:
        user.second_step_due = datetime.now(UTC) + timedelta(days=settings.second_step_grace_days)
    over = time_is_over(user)
    return SecondStepState(
        on=on,
        due=user.second_step_due,
        required=over and not on,
        unproven=on,
        by_keys=on and _has_vouched_keys(user),
        withheld=over and on,
    )


def _has_vouched_keys(user: User) -> bool:
    return user.x25519_public is not None and user.keys_vouched


def time_is_over(user: User) -> bool:
    """Whether this admin's time to turn the second step on is over; false for everybody else."""
    return user.second_step_due is not None and user.second_step_due <= datetime.now(UTC)


def withheld(user: User) -> bool:
    """Whether an admin's powers wait: their time is over, and their second step is on without
    anything but the mailbox behind it."""
    return user.second_step_at is not None and not user.second_step_proven and time_is_over(user)


def acts_as_superadmin(user: User) -> bool:
    """Whether ``user`` may do now what only superadmins may."""
    return user.is_superadmin and not withheld(user)


def proof_required() -> ProblemError:
    return ProblemError(
        403,
        "second-step-unproven",
        "Your second sign-in step was turned on without your keys: open them to confirm it is you, "
        "or ask a superadmin or another admin of the project to confirm it.",
    )


def makes_vouched_keys(user: User, session: Session) -> bool:
    """Whether keys made in ``session`` have more than the mailbox behind them (``keys_vouched``):
    an account's first ones, as they take nothing from anybody, but not once an admin's time is
    over, when they could be made to prove a second step."""
    if user.key_generation == 0 and not time_is_over(user):
        return True
    return vouches(user, session)


async def overdue(db: AsyncSession, user: User) -> bool:
    """Whether this admin's time to turn the second step on is over. Costs a query only for
    those."""
    return user.second_step_at is None and time_is_over(user) and await is_admin(db, user)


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
