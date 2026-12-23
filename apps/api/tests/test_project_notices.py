"""Plain notices about a project (`projects/notices.py`): a member let in or removed, a project
suspended or archived with its reason (kept in both audit chains), and new settings."""

import json

import httpx2
from conftest import SignIn, give_identity
from sqlalchemy import func, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_data import SEED, Data, data  # noqa: F401 (a fixture)
from test_manifests import publication
from test_requests_users import mail_to, run_mail_jobs

from ygg_api import audit
from ygg_api.projects import notices
from ygg_api.projects.models import Membership


async def test_a_suspension_and_an_archive_tell_the_admins_why(
    data: Data,  # noqa: F811
    superadmin: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    project_id = data.ring.setup.id
    admin = (await data.admin.get("/v1/me")).json()["email"]
    await mail_to(admin)
    url = f"/v1/admin/projects/{project_id}/status"
    too_long = await superadmin.post(url, json={"status": "archived", "reason": "x" * 501})
    assert too_long.status_code == 422
    archived = await superadmin.post(
        url, json={"status": "archived", "reason": "  Ethics approval\nexpired. "}
    )
    assert archived.status_code == 200, archived.text
    await run_mail_jobs(sessionmaker, notices.TASK)
    [email] = await mail_to(admin)
    assert email["Subject"].endswith("is archived")
    assert "Reason: Ethics approval expired." in email["Text"]

    # Members are shown the date and the reason with the project (audit CON-12).
    [listed] = [
        p for p in (await data.admin.get("/v1/projects")).json() if p["id"] == str(project_id)
    ]
    assert listed["statusChange"]["note"] == "Ethics approval expired."
    shown = (await data.admin.get(data.url)).json()["statusChange"]
    assert shown == listed["statusChange"]

    # Read-only tells nobody; the reason is still kept.
    assert (await superadmin.post(url, json={"status": "read-only"})).status_code == 200
    await run_mail_jobs(sessionmaker, notices.TASK)
    assert await mail_to(admin) == []

    chain = (await superadmin.get(f"/v1/admin/projects/{project_id}/audit")).json()
    noted = [(e["action"], e["note"]) for e in chain if e["action"] == "project.archived"]
    assert noted == [("project.archived", "Ethics approval expired.")]
    instance = (await superadmin.get("/v1/admin/audit", params={"limit": 1000})).json()
    assert any(e["note"] == "Ethics approval expired." for e in instance)
    members_view = (await data.admin.get(f"{data.url}/audit", params={"limit": 1000})).json()
    assert any(e["note"] == "Ethics approval expired." for e in members_view)
    # Notes are hashed (encoding version 2); both chains still verify.
    suspended = await superadmin.post(url, json={"status": "suspended", "reason": "Quota."})
    assert suspended.status_code == 200, suspended.text
    [listed] = [
        p for p in (await data.admin.get("/v1/projects")).json() if p["id"] == str(project_id)
    ]
    assert (listed["status"], listed["statusChange"]["note"]) == ("suspended", "Quota.")
    async with sessionmaker() as db:
        assert (await audit.verify_chain(db, project_id)).valid
        assert (await audit.verify_chain(db, None)).valid


async def test_members_hear_when_let_in_removed_or_the_settings_change(
    data: Data,  # noqa: F811
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    ring = data.ring
    # Let in at once: the invitation's email is the only one.
    viewer = await ring.join(sign_in, "viewer")
    await run_mail_jobs(sessionmaker, notices.TASK)
    assert await mail_to(viewer.email) == []
    # Let in after a wait: they hear of it.
    async with sessionmaker() as db:
        await db.execute(
            update(Membership)
            .where(Membership.user_id == viewer.id)
            .values(state="awaiting_key", updated_at=func.now() - notices.WAITED)
        )
        await db.commit()
    viewer.identity = await give_identity(sessionmaker, viewer.id)
    assert (await ring.admit(viewer, invitation=False)).status_code == 200
    await run_mail_jobs(sessionmaker, notices.TASK)
    [granted] = await mail_to(viewer.email)
    assert granted["Subject"].startswith("You can now open ")

    document = json.loads(SEED)
    document["manifestVersion"] = 2
    text = json.dumps(document)
    published = await ring.admin.post(
        f"{ring.url}/manifests", json={**publication(ring.setup, text), "note": "New labels."}
    )
    assert published.status_code == 201, published.text
    await run_mail_jobs(sessionmaker, notices.TASK)
    [settings] = await mail_to(viewer.email)
    assert settings["Subject"].startswith("New settings for ")
    assert "version 2" in settings["Text"] and "Note: New labels." in settings["Text"]
    # The admin who published it is not told.
    admin = (await ring.admin.get("/v1/me")).json()["email"]
    assert await mail_to(admin) == []

    removal = ring.sign("removal", subjectId=str(viewer.id))
    del ring.recipients[viewer.id]
    removed = await ring.admin.post(
        f"{ring.url}/removals", json={"record": removal, "rotation": ring.rotation()}
    )
    assert removed.status_code == 200, removed.text
    await run_mail_jobs(sessionmaker, notices.TASK)
    [gone] = await mail_to(viewer.email)
    assert gone["Subject"].startswith("You were removed from ")
