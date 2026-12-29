"""How many people the demo reached (spec §13): new accounts by week and month, visits to demo
projects and who came back."""

import uuid
from datetime import UTC, date, datetime, timedelta

import httpx2
from conftest import NewProject, SignIn, create_user
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_demo_projects import demo_ring, visitor

from ygg_api.auth.models import AccountTier, User
from ygg_api.instance.demo_accounts import last_months, last_weeks
from ygg_api.instance.models import VISITS_SINCE, InstanceSetting
from ygg_api.projects.models import ProjectVisit

URL = "/v1/admin/demo-accounts"
DAY = timedelta(days=1)


def test_the_periods_end_with_the_current_one() -> None:
    weeks = last_weeks(date(2026, 12, 29))
    assert (weeks[0], weeks[-1], len(weeks)) == (date(2026, 10, 12), date(2026, 12, 28), 12)
    months = last_months(date(2027, 1, 31))
    assert (months[0], months[-1], len(months)) == (date(2026, 2, 1), date(2027, 1, 1), 12)


async def test_new_accounts_are_counted_by_week_and_month(
    superadmin: httpx2.AsyncClient, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    empty = (await superadmin.get(URL)).json()
    assert (empty["total"], empty["visited"], empty["returned"]) == (0, 0, 0)
    assert len(empty["weeks"]) == len(empty["months"]) == 12 and empty["visitsSince"] is None

    now = datetime.now(UTC)
    for name, made, tier in (
        ("new", now, AccountTier.DEMO),
        ("newer", now, AccountTier.DEMO),
        ("before", now - 14 * DAY, AccountTier.DEMO),
        ("old", now - 800 * DAY, AccountTier.DEMO),
        ("colleague", now, AccountTier.STANDARD),
    ):
        email = f"{name}-{uuid.uuid4().hex[:8]}@example.org"
        await create_user(sessionmaker, email, tier=tier, created_at=made)
    since = datetime(2026, 12, 29, 16, tzinfo=UTC)
    async with sessionmaker() as db:
        db.add(InstanceSetting(name=VISITS_SINCE, value={"since": since.isoformat()}))
        await db.commit()
    found = (await superadmin.get(URL)).json()
    assert found["total"] == 4
    assert [week["accounts"] for week in found["weeks"]][-3:] == [1, 0, 2]
    assert sum(month["accounts"] for month in found["months"]) == 3
    assert datetime.fromisoformat(found["visitsSince"]) == since


async def test_a_visit_is_recorded_once_per_project_and_who_came_back_counted(
    superadmin: httpx2.AsyncClient,
    new_project: NewProject,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    ring = await demo_ring(new_project, sessionmaker)
    http, user_id, _ = await visitor(sign_in, sessionmaker)
    await visitor(sign_in, sessionmaker)  # Signed up, and opened nothing.
    # A member who opens the project is no visit.
    assert (await ring.admin.get(f"{ring.url}/visit")).status_code == 409
    for _ in range(2):
        assert (await http.get(f"{ring.url}/visit")).status_code == 200

    async def visits() -> ProjectVisit:
        async with sessionmaker() as db:
            [row] = await db.scalars(select(ProjectVisit))
            return row

    row = await visits()
    assert (row.project_id, row.user_id) == (ring.setup.id, user_id)
    assert row.first_at < row.last_at
    found = (await superadmin.get(URL)).json()
    assert (found["total"], found["visited"], found["returned"]) == (2, 1, 0)

    # First seen two days ago, then again today.
    async with sessionmaker() as db:
        await db.execute(update(ProjectVisit).values(first_at=ProjectVisit.first_at - 2 * DAY))
        await db.commit()
    assert (await superadmin.get(URL)).json()["returned"] == 1
    # A sign-in on a later day counts as well as a visit.
    async with sessionmaker() as db:
        await db.execute(update(ProjectVisit).values(last_at=ProjectVisit.first_at))
        await db.commit()
    assert (await superadmin.get(URL)).json()["returned"] == 1
    async with sessionmaker() as db:
        await db.execute(update(User).values(last_sign_in_at=None))
        await db.commit()
    assert (await superadmin.get(URL)).json()["returned"] == 0
