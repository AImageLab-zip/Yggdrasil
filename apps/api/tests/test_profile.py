"""The account profile and the research-use terms (spec §4, §9): given, kept and reported by
`GET /v1/me`; terms accepted by version, every version on record; the superadmin console shows
both; invitations tell new people what the first visit asks."""

import re
import uuid
from datetime import UTC, datetime
from pathlib import Path

import httpx2
import pytest
from conftest import NewProject, SignIn, create_user
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_projects import problem_type
from test_requests_users import mail_to

from ygg_api.auth.models import AccountTier, TermsAcceptance, User
from ygg_api.auth.users import TERMS_VERSION
from ygg_api.projects.models import Membership, MembershipState
from ygg_api.projects.notify import send_invitation_email

EARLIER = datetime(2020, 1, 15, tzinfo=UTC)
PROFILE = {
    "givenName": " Ada ",
    "familyName": "Lovelace",
    "affiliation": "research",
    "institution": "University of Modena and Reggio Emilia",
}


async def test_a_profile_and_the_terms_are_asked_once(sign_in: SignIn) -> None:
    email = f"profile-{uuid.uuid4().hex[:8]}@example.org"
    laptop, _ = await sign_in(email)
    tablet, _ = await sign_in(email)
    me = (await laptop.get("/v1/me")).json()
    assert (me["profile"], me["termsAcceptedAt"], me["termsVersion"]) == (
        None,
        None,
        TERMS_VERSION,
    )

    given = await laptop.put("/v1/me/profile", json=PROFILE)
    assert given.status_code == 200, given.text
    assert given.json()["givenName"] == "Ada"
    accepted = await laptop.post("/v1/me/terms", json={"version": TERMS_VERSION})
    assert accepted.status_code == 200, accepted.text
    again = await tablet.post("/v1/me/terms", json={"version": TERMS_VERSION})
    assert again.json() == accepted.json()  # The first acceptance's time stays.

    me = (await tablet.get("/v1/me")).json()
    assert me["profile"] == {**PROFILE, "givenName": "Ada"}
    assert me["termsAcceptedAt"] == accepted.json()["acceptedAt"]


@pytest.mark.parametrize(
    "change",
    [
        {"givenName": "  "},
        {"familyName": "x" * 101},
        {"affiliation": "hobby"},
        {"institution": ""},
    ],
)
async def test_a_profile_needs_every_field(sign_in: SignIn, change: dict[str, str]) -> None:
    http, _ = await sign_in()
    assert (await http.put("/v1/me/profile", json={**PROFILE, **change})).status_code == 422


async def test_other_terms_are_refused_and_a_new_version_asks_again(
    sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    http, body = await sign_in()
    user_id = uuid.UUID(body["user"]["id"])
    old = await http.post("/v1/me/terms", json={"version": "2020-01"})
    assert (old.status_code, problem_type(old)) == (409, "terms-outdated")

    # An account that accepted an earlier version is asked again.
    async with sessionmaker() as db:
        db.add(TermsAcceptance(user_id=user_id, version="2020-01", accepted_at=EARLIER))
        await db.execute(
            update(User)
            .where(User.id == user_id)
            .values(terms_version="2020-01", terms_accepted_at=EARLIER)
        )
        await db.commit()
    assert (await http.get("/v1/me")).json()["termsAcceptedAt"] is None
    assert (await http.post("/v1/me/terms", json={"version": TERMS_VERSION})).status_code == 200
    assert (await http.get("/v1/me")).json()["termsAcceptedAt"] is not None


async def test_the_console_shows_profile_and_terms(
    sign_in: SignIn, superadmin: httpx2.AsyncClient
) -> None:
    http, body = await sign_in()
    await http.put("/v1/me/profile", json=PROFILE)
    await http.post("/v1/me/terms", json={"version": TERMS_VERSION})
    detail = (await superadmin.get(f"/v1/admin/users/{body['user']['id']}")).json()
    assert detail["profile"]["familyName"] == "Lovelace"
    assert detail["termsVersion"] == TERMS_VERSION
    assert [a["version"] for a in detail["termsAcceptances"]] == [TERMS_VERSION]


async def test_an_invitation_tells_new_people_what_the_first_visit_asks(
    sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    newcomer = f"newcomer-{uuid.uuid4().hex[:8]}@example.org"
    await create_user(sessionmaker, newcomer)
    await send_invitation_email(newcomer, "Lung nodules", "annotator")
    [mail] = await mail_to(newcomer)
    assert "accept the research-use terms" in mail["Text"]

    known = f"known-{uuid.uuid4().hex[:8]}@example.org"
    http, _ = await sign_in(known)
    await http.put("/v1/me/profile", json=PROFILE)
    await http.post("/v1/me/terms", json={"version": TERMS_VERSION})
    await send_invitation_email(known, "Lung nodules", "annotator")
    [mail] = await mail_to(known)
    assert "research-use terms" not in mail["Text"]


def test_the_web_app_shows_the_terms_in_force() -> None:
    """The web app's text of the terms carries the version the API asks for."""
    source = Path(__file__).parents[3] / "apps/web/src/account/terms.ts"
    found = re.search(r'export const TERMS_VERSION = "([^"]+)"', source.read_text())
    assert found is not None and found[1] == TERMS_VERSION


async def test_the_kind_of_affiliation_is_not_asked_of_demo_accounts_until_a_project_invites_them(
    sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession], new_project: NewProject
) -> None:
    without = {**PROFILE, "affiliation": None}
    standard, _ = await sign_in()
    refused = await standard.put("/v1/me/profile", json=without)
    assert (refused.status_code, problem_type(refused)) == (422, "affiliation-required")
    assert (await standard.get("/v1/me")).json()["asksAffiliation"] is True

    http, body = await sign_in(tier=AccountTier.DEMO)
    assert (await http.put("/v1/me/profile", json=without)).status_code == 200
    me = (await http.get("/v1/me")).json()
    assert me["profile"]["affiliation"] is None and me["asksAffiliation"] is False

    project = await new_project()
    async with sessionmaker() as db:
        db.add(
            Membership(
                project_id=project.id,
                user_id=uuid.UUID(body["user"]["id"]),
                role="viewer",
                state=MembershipState.INVITED,
            )
        )
        await db.commit()
    assert (await http.get("/v1/me")).json()["asksAffiliation"] is True
    assert (await http.put("/v1/me/profile", json=without)).status_code == 422
    # The invitation says what the first visit still asks.
    await http.post("/v1/me/terms", json={"version": TERMS_VERSION})
    email = body["user"]["email"]
    await send_invitation_email(email, "Lung nodules", "viewer")
    assert "affiliation" in (await mail_to(email))[0]["Text"]
    assert (await http.put("/v1/me/profile", json=PROFILE)).status_code == 200
    await send_invitation_email(email, "Lung nodules", "viewer")
    assert "affiliation" not in (await mail_to(email))[0]["Text"]
