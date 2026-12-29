"""How many people the demo reached, for superadmins (spec §13).

Totals over the accounts the public sign-up made (``users.tier = demo``): how many there are, how
many were made in each of the last weeks and months, how many opened a demo project, and how many
came back on a later day. Visits are recorded per account and project, first and last time only
(``project_visits``, written by ``GET …/visit``), since the migration that brought them
(``VISITS_SINCE``). Weeks begin on Monday; weeks, months and days are UTC. Deleted accounts are in
none of the numbers.
"""

from datetime import UTC, date, datetime, timedelta

from fastapi import APIRouter
from sqlalchemy import ColumnElement, Date, and_, cast, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth.models import AccountTier, User
from ygg_api.auth.sessions import Superadmin
from ygg_api.db import Session
from ygg_api.instance.models import VISITS_SINCE, InstanceSetting
from ygg_api.projects.models import ProjectVisit
from ygg_api.schema import ApiModel

router = APIRouter(prefix="/admin/demo-accounts", tags=["admin"])

PERIODS = 12
"""Weeks, and months, reported: the current one is the last."""


class NewAccounts(ApiModel):
    start: date
    """The period's first day (UTC)."""
    accounts: int


class DemoAccounts(ApiModel):
    total: int
    """Demo accounts there are now."""
    weeks: list[NewAccounts]
    """Made in each of the last 12 weeks, from Monday, oldest first."""
    months: list[NewAccounts]
    """Made in each of the last 12 months, oldest first."""
    visited: int
    """Those that opened a demo project."""
    returned: int
    """Those that opened one, and signed in or opened one again on a later day (UTC)."""
    visits_since: datetime | None
    """Since when opening a demo project is recorded."""


def _there() -> ColumnElement[bool]:
    """Whether a row is a demo account's, and not one deleted since that records still name."""
    return and_(User.tier == AccountTier.DEMO, User.deleted_at.is_(None))


def last_weeks(today: date) -> list[date]:
    monday = today - timedelta(days=today.weekday())
    return [monday - timedelta(weeks=back) for back in reversed(range(PERIODS))]


def last_months(today: date) -> list[date]:
    this = today.year * 12 + today.month - 1
    months = range(this - PERIODS + 1, this + 1)
    return [date(month // 12, month % 12 + 1, 1) for month in months]


async def _made(db: AsyncSession, unit: str, starts: list[date]) -> list[NewAccounts]:
    period = cast(func.date_trunc(unit, func.timezone("UTC", User.created_at)), Date)
    counted = {
        start: accounts
        for start, accounts in await db.execute(
            select(period, func.count()).where(_there(), period >= starts[0]).group_by(period)
        )
    }
    return [NewAccounts(start=start, accounts=counted.get(start, 0)) for start in starts]


@router.get("")
async def get_demo_accounts(_: Superadmin, db: Session) -> DemoAccounts:
    """How many demo accounts there are, came in lately, opened a demo project and came back."""
    today = datetime.now(UTC).date()
    visits = (
        select(
            ProjectVisit.user_id,
            func.min(ProjectVisit.first_at).label("first"),
            func.max(ProjectVisit.last_at).label("last"),
        )
        .group_by(ProjectVisit.user_id)
        .subquery()
    )

    first, last = visits.c.first, func.greatest(visits.c.last, User.last_sign_in_at)
    later_day = cast(func.timezone("UTC", last), Date) > cast(func.timezone("UTC", first), Date)
    visited, returned = (
        await db.execute(
            select(func.count(), func.count().filter(later_day))
            .select_from(User)
            .join(visits, visits.c.user_id == User.id)
            .where(_there())
        )
    ).one()
    total = await db.scalar(select(func.count()).select_from(User).where(_there()))
    since = await db.scalar(
        select(InstanceSetting.value).where(InstanceSetting.name == VISITS_SINCE)
    )
    return DemoAccounts(
        total=total or 0,
        weeks=await _made(db, "week", last_weeks(today)),
        months=await _made(db, "month", last_months(today)),
        visited=visited,
        returned=returned,
        visits_since=datetime.fromisoformat(since["since"]) if since else None,
    )
