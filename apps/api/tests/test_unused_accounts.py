"""Unused accounts (ygg_api.instance.unused_accounts): only listed by default, never without an
email 30 days before, never a superadmin's or a real project's member, and nameless where records
name them."""

import asyncio
import base64
import smtplib
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from conftest import CodeReader, NewProject, SignIn, create_user
from pydantic import ValidationError
from sqlalchemy import func, inspect, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401 (fixture)
from test_audit import check
from test_data import _bucket_configured, data  # noqa: F401 (fixtures)
from test_demo_projects import demo_ring
from test_members import Keyring, new_email
from test_requests_users import mail_to, run_mail_jobs
from test_server_admin import join_server
from test_sign_up import sign_up, sign_up_open  # noqa: F401 (fixture)

from ygg_api import admin, mail
from ygg_api.audit import AuditEvent
from ygg_api.auth.models import (
    AccountTier,
    KeySlot,
    KnownBrowser,
    Session,
    TermsAcceptance,
    User,
    UserStatus,
)
from ygg_api.db import Base
from ygg_api.errors import ProblemError
from ygg_api.i18n import format_date
from ygg_api.instance import retention, unused_accounts
from ygg_api.instance.models import Feedback
from ygg_api.projects.models import JoinRequest, Membership, MembershipState, Project
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import AnnotationSignature, BoundContext, verify_annotation

type Sessions = async_sessionmaker[AsyncSession]

DAYS = 365
TASK = "instance.send_deletion_warning"


def rule(settings: Settings, *, apply: bool = True, days: int | None = DAYS) -> Settings:
    """The test settings with only this period, so that nothing else is swept."""
    return settings.model_copy(
        update={
            "tombstone_retention_days": None,
            "project_request_retention_days": None,
            "demo_account_retention_days": None,
            "account_retention_days": days,
            "account_retention_apply": apply,
            "operator_email": "operator@example.org",
        }
    )


@pytest.fixture
def on(settings: Settings, monkeypatch: pytest.MonkeyPatch) -> Settings:
    """The rule on, for the email's job too."""
    changed = rule(settings)
    monkeypatch.setattr(unused_accounts, "get_settings", lambda: changed)
    return changed


async def idle(sessionmaker: Sessions, user_id: uuid.UUID, days: int, **fields: Any) -> None:
    """Move an account's creation and last use ``days`` back."""
    then = datetime.now(UTC) - timedelta(days=days)
    async with sessionmaker() as db:
        await db.execute(
            update(User)
            .where(User.id == user_id)
            .values(**{"created_at": then, "last_sign_in_at": then, "last_seen_at": then, **fields})
        )
        await db.execute(
            update(Session)
            .where(Session.user_id == user_id)
            .values(created_at=then, last_seen_at=then, expires_at=then + timedelta(days=14))
        )
        await db.commit()


async def account(
    sessionmaker: Sessions, days: int = 400, warned: int | None = None, **fields: Any
) -> User:
    """An account last used ``days`` ago and emailed ``warned`` days ago."""
    user = await create_user(sessionmaker, new_email(), **fields)
    await idle(sessionmaker, user.id, days)
    if warned is not None:
        await warn(sessionmaker, user.id, warned)
    return user


async def warn(sessionmaker: Sessions, user_id: uuid.UUID, days: float) -> None:
    async with sessionmaker() as db:
        await db.execute(
            update(User)
            .where(User.id == user_id)
            .values(deletion_warned_at=datetime.now(UTC) - timedelta(days=days))
        )
        await db.commit()


async def sweep(sessionmaker: Sessions, settings: Settings) -> retention.Purged:
    async with sessionmaker() as db:
        return await retention.apply_retention(db, settings)


async def row(sessionmaker: Sessions, user_id: uuid.UUID) -> User | None:
    async with sessionmaker() as db:
        return await db.get(User, user_id)


async def there(sessionmaker: Sessions, user_id: uuid.UUID) -> bool:
    user = await row(sessionmaker, user_id)
    return user is not None and user.deleted_at is None


async def warned_at(sessionmaker: Sessions, user_id: uuid.UUID) -> datetime | None:
    user = await row(sessionmaker, user_id)
    assert user is not None
    return user.deletion_warned_at


async def events(sessionmaker: Sessions, user_id: uuid.UUID) -> list[tuple[str, str | None]]:
    """The instance chain's events about an account by the sweep: action and note."""
    async with sessionmaker() as db:
        rows = await db.execute(
            select(AuditEvent.action, AuditEvent.note)
            .where(
                AuditEvent.object_id == user_id,
                AuditEvent.project_id.is_(None),
                AuditEvent.actor_id.is_(None),
                AuditEvent.action.like("user.purge%"),
            )
            .order_by(AuditEvent.seq)
        )
        return [(action, note) for action, note in rows]


async def deliver(sessionmaker: Sessions) -> None:
    async with sessionmaker() as db:
        await db.execute(text("UPDATE procrastinate_jobs SET scheduled_at = NULL"))
        await db.commit()
    await run_mail_jobs(sessionmaker, TASK)


async def queued(sessionmaker: Sessions) -> int:
    async with sessionmaker() as db:
        found = await db.scalar(
            text("SELECT count(*) FROM procrastinate_jobs WHERE task_name = :task"), {"task": TASK}
        )
        return int(found or 0)


async def enrol(
    sessionmaker: Sessions, project_id: uuid.UUID, user_id: uuid.UUID, state: MembershipState
) -> None:
    async with sessionmaker() as db:
        db.add(Membership(project_id=project_id, user_id=user_id, role="annotator", state=state))
        await db.commit()


# --- The setting ----------------------------------------------------------------------------------


def test_the_rule_is_off_by_default_and_well_above_the_warning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_settings import REQUIRED

    monkeypatch.delenv("YGG_ACCOUNT_RETENTION_DAYS", raising=False)
    monkeypatch.delenv("YGG_ACCOUNT_RETENTION_APPLY", raising=False)
    default = Settings(_env_file=None, **REQUIRED)
    assert (default.account_retention_days, default.account_retention_apply) == (None, False)
    for value, expected in (("", None), ("0", None), ("90", 90), ("365", 365)):
        monkeypatch.setenv("YGG_ACCOUNT_RETENTION_DAYS", value)
        monkeypatch.setenv("YGG_ACCOUNT_RETENTION_APPLY", "")
        read = Settings(_env_file=None, **REQUIRED)
        assert (read.account_retention_days, read.account_retention_apply) == (expected, False)
    monkeypatch.setenv("YGG_ACCOUNT_RETENTION_DAYS", "89")
    with pytest.raises(ValidationError, match="at least 90"):
        Settings(_env_file=None, **REQUIRED)


async def test_the_period_alone_touches_nothing(
    settings: Settings, sessionmaker: Sessions, caplog: pytest.LogCaptureFixture
) -> None:
    unwarned = await account(sessionmaker)
    warned = await account(sessionmaker, warned=40)
    void = await account(sessionmaker, days=1, warned=40)
    before = [await warned_at(sessionmaker, user.id) for user in (unwarned, warned, void)]

    with caplog.at_level("INFO", logger=unused_accounts.__name__):
        listing = rule(settings, apply=False)
        assert await sweep(sessionmaker, listing) == retention.Purged()
        # Without a period, the switch does nothing either.
        assert await sweep(sessionmaker, rule(settings, days=None)) == retention.Purged()

    assert before == [await warned_at(sessionmaker, user.id) for user in (unwarned, warned, void)]
    assert await queued(sessionmaker) == 0
    counted = [r for r in caplog.records if r.name == unused_accounts.__name__]
    assert [(r.__dict__["to_warn"], r.__dict__["to_delete"]) for r in counted] == [(1, 1)]
    for user in (unwarned, warned):
        assert await events(sessionmaker, user.id) == []
        assert user.email not in caplog.text


async def test_the_command_lists_and_changes_nothing(
    settings: Settings, sessionmaker: Sessions, capsys: pytest.CaptureFixture[str]
) -> None:
    now = datetime.now(UTC)
    due = await account(sessionmaker, warned=31)
    waiting = await account(sessionmaker, warned=10)
    next_up = await account(sessionmaker, days=340, tier=AccountTier.DEMO)
    used = await account(sessionmaker, days=300)
    async with sessionmaker() as db:
        found = await unused_accounts.listed(db, settings, DAYS, now)
    assert [a.id for a in found] == [due.id, waiting.id, next_up.id]

    listing = rule(settings, apply=False)
    lines = "\n".join(admin.unused_report(found, listing, DAYS, now))
    assert "List only: nobody is emailed and nothing is deleted." in lines
    assert "To delete now: 1" in lines and "Emailed already: 1" in lines
    assert f"{now + timedelta(days=20):%Y-%m-%d}" in lines
    # Warned today: 30 days, although its period ends in 25.
    assert "To email now: 1" in lines and f"{now + timedelta(days=30):%Y-%m-%d}" in lines
    assert next_up.email in lines and used.email not in lines
    assert "emails and deletes" in admin.unused_report([], rule(settings), DAYS, now)[1]

    args = admin.parser().parse_args(["unused-accounts", "--days", "200"])

    await asyncio.to_thread(args.run, listing, args)
    assert used.email in capsys.readouterr().out
    for user in (due, waiting, next_up, used):
        assert await there(sessionmaker, user.id)


# --- Who ------------------------------------------------------------------------------------------


async def test_who_is_never_touched(
    on: Settings, new_project: NewProject, sessionmaker: Sessions
) -> None:
    """Superadmins, suspended accounts, people in a real project in any state that has not ended,
    and invitees: neither emailed nor deleted, an old warning of theirs void."""
    real = (await new_project()).id
    demo = (await new_project()).id
    async with sessionmaker() as db:
        await db.execute(
            update(Project)
            .where(Project.id == demo)
            .values(demo=True, open=True, server_admin_at=func.now())
        )
        await db.commit()

    kept = {
        "superadmin": await account(sessionmaker, is_superadmin=True),
        "suspended": await account(sessionmaker, status=UserStatus.SUSPENDED),
        "just used": await account(sessionmaker, days=300),
    }
    for state in (MembershipState.ACTIVE, MembershipState.AWAITING_KEY, MembershipState.INVITED):
        kept[state] = await account(sessionmaker)
        await enrol(sessionmaker, real, kept[state].id, state)
    kept["invited to a demo"] = await account(sessionmaker)
    await enrol(sessionmaker, demo, kept["invited to a demo"].id, MembershipState.INVITED)
    both = kept["in both"] = await account(sessionmaker, tier=AccountTier.DEMO)
    await enrol(sessionmaker, demo, both.id, MembershipState.ACTIVE)
    await enrol(sessionmaker, real, both.id, MembershipState.ACTIVE)

    swept = await sweep(sessionmaker, on)
    assert (swept.accounts_warned, swept.accounts) == (0, 0)
    # Nor with a warning from another time, which is void.
    for user in kept.values():
        await warn(sessionmaker, user.id, 40)
    swept = await sweep(sessionmaker, on)
    assert (swept.accounts_warned, swept.accounts) == (0, 0)
    for name, user in kept.items():
        assert await there(sessionmaker, user.id), name
        assert await warned_at(sessionmaker, user.id) is None, name


async def test_a_session_in_use_keeps_the_account(
    on: Settings, sign_in: SignIn, sessionmaker: Sessions
) -> None:
    """Last signed in long ago, but the browser was used since: also when its session's row is
    gone, which it is a month after the session ended."""
    ids = []
    for _ in range(2):
        http, body = await sign_in()
        user_id = uuid.UUID(body["user"]["id"])
        ids.append(user_id)
        await idle(sessionmaker, user_id, 400)
        async with sessionmaker() as db:
            await db.execute(
                update(Session)
                .where(Session.user_id == user_id)
                .values(created_at=func.now(), expires_at=func.now() + timedelta(days=1))
            )
            await db.commit()
        await warn(sessionmaker, user_id, 40)
        assert (await http.post("/v1/auth/refresh")).status_code < 300
    async with sessionmaker() as db:
        await db.execute(text("DELETE FROM sessions WHERE user_id = :id"), {"id": ids[1]})
        await db.commit()
    for user_id in ids:
        assert await warned_at(sessionmaker, user_id) is None
    assert (await sweep(sessionmaker, on)).accounts == 0
    for user_id in ids:
        assert await there(sessionmaker, user_id)


# --- The warning ----------------------------------------------------------------------------------


async def test_the_email_goes_first_and_once(on: Settings, sessionmaker: Sessions) -> None:
    """Even to somebody idle for years when the rule is turned on, who stopped the emails about
    updates: nothing goes before 30 days have passed since the email went out."""
    user = await account(
        sessionmaker, days=2000, locale="it", updates_withdrawn_at=datetime.now(UTC)
    )
    other = await account(sessionmaker, days=DAYS - 29)
    early = await account(sessionmaker, days=DAYS - 31)
    swept = await sweep(sessionmaker, on)
    assert (swept.accounts_warned, swept.accounts) == (2, 0)
    # Queued is not sent: nothing is recorded yet.
    assert await warned_at(sessionmaker, user.id) is None
    await deliver(sessionmaker)

    [sent] = await mail_to(user.email)
    assert sent["Subject"] == "Il tuo account Yggdrasil sarà eliminato"
    day = (datetime.now(UTC) + timedelta(days=30)).date()
    assert format_date(day, "it") in sent["Text"]
    assert "/sign-in" in sent["Text"] and "operator@example.org" in sent["Text"]
    assert "firmato" not in sent["Text"]  # They were in no project.
    [sent] = await mail_to(other.email)
    assert sent["Subject"] == "Your Yggdrasil account will be deleted"
    assert await mail_to(early.email) == []
    assert await events(sessionmaker, user.id) == [("user.purge-warning", None)]

    # Neither again, nor deleted before 30 full days.
    for days in (0, 29.9):
        await warn(sessionmaker, user.id, days)
        swept = await sweep(sessionmaker, on)
        assert (swept.accounts_warned, swept.accounts) == (0, 0)
    await warn(sessionmaker, user.id, 30.01)
    # `other` was told too, but its period has to end as well.
    await idle(sessionmaker, other.id, DAYS - 5)
    await warn(sessionmaker, other.id, 40)
    assert (await sweep(sessionmaker, on)).accounts == 1
    assert await row(sessionmaker, user.id) is None
    assert await there(sessionmaker, other.id)
    assert await events(sessionmaker, user.id) == [
        ("user.purge-warning", None),
        ("user.purge", None),
    ]
    assert (await check(sessionmaker, None)).valid


async def test_an_email_that_does_not_go_out_does_not_count(
    on: Settings, sessionmaker: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = await account(sessionmaker)

    async def refuse(*_: object) -> None:
        raise OSError("mail server down")

    monkeypatch.setattr(mail, "send", refuse)
    await sweep(sessionmaker, on)
    await deliver(sessionmaker)
    assert await warned_at(sessionmaker, user.id) is None
    assert await events(sessionmaker, user.id) == []


async def test_a_refused_address_is_kept_and_listed_apart(
    on: Settings, sign_in: SignIn, sessionmaker: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = await account(sessionmaker)
    code = 450

    async def refuse(*_: object) -> None:
        raise smtplib.SMTPRecipientsRefused({user.email: (code, b"no such mailbox")})

    async def refused() -> datetime | None:
        found = await row(sessionmaker, user.id)
        assert found is not None and found.deletion_warned_at is None
        return found.deletion_warning_refused_at

    monkeypatch.setattr(mail, "send", refuse)
    assert (await sweep(sessionmaker, on)).accounts_warned == 1
    await deliver(sessionmaker)
    assert await refused() is None  # Only for now: tried again.
    code = 550
    assert (await sweep(sessionmaker, on)).accounts_warned == 1
    await deliver(sessionmaker)
    assert await refused() is not None
    assert (await sweep(sessionmaker, on)).accounts_warned == 0
    now = datetime.now(UTC)
    async with sessionmaker() as db:
        found = await unused_accounts.listed(db, on, DAYS, now)
    report = "\n".join(admin.unused_report(found, on, DAYS, now))
    assert "To email now: 0" in report and "Cannot be removed: 1" in report
    assert "cannot be removed: its mail server refused the email" in report
    await sign_in(user.email)
    assert await refused() is None


async def test_signing_in_clears_the_warning(
    on: Settings, sign_in: SignIn, sessionmaker: Sessions
) -> None:
    user = await account(sessionmaker, warned=40)
    late = await account(sessionmaker)
    await sweep(sessionmaker, rule(on, apply=False))
    await sign_in(user.email)
    assert await warned_at(sessionmaker, user.id) is None
    assert (await sweep(sessionmaker, on)).accounts == 0
    assert await there(sessionmaker, user.id)
    # Used between the sweep that queued the email and the email.
    assert await queued(sessionmaker) == 1
    await sign_in(late.email)
    await deliver(sessionmaker)
    assert await mail_to(late.email) == []


async def test_a_project_that_stops_counting_gives_no_shortcut(
    on: Settings, new_project: NewProject, sessionmaker: Sessions
) -> None:
    """Warned, then in a real project that later becomes a demo: the first warning is void, and the
    30 days begin again."""
    project = (await new_project()).id
    user = await account(sessionmaker, warned=40)
    await enrol(sessionmaker, project, user.id, MembershipState.ACTIVE)
    await sweep(sessionmaker, on)
    async with sessionmaker() as db:
        await db.execute(
            update(Project)
            .where(Project.id == project)
            .values(demo=True, open=True, server_admin_at=func.now())
        )
        await db.commit()
    swept = await sweep(sessionmaker, on)
    assert (swept.accounts_warned, swept.accounts) == (1, 0)
    assert await there(sessionmaker, user.id)


# --- Deletion -------------------------------------------------------------------------------------


async def test_the_conditions_are_looked_at_again(
    on: Settings, new_project: NewProject, sessionmaker: Sessions
) -> None:
    """An account listed for deletion that was used, or invited, before its turn."""
    project = (await new_project()).id
    used = await account(sessionmaker, warned=40)
    invited = await account(sessionmaker, warned=40)
    await idle(sessionmaker, used.id, 0)
    await enrol(sessionmaker, project, invited.id, MembershipState.INVITED)
    for user in (used, invited):
        async with sessionmaker() as db:
            left = await unused_accounts.delete_unused(db, on, user.id, DAYS, datetime.now(UTC))
        assert left is None
        assert await there(sessionmaker, user.id)


async def test_a_demo_member_goes_and_the_address_is_free(
    on: Settings,
    new_project: NewProject,
    sign_in: SignIn,
    sessionmaker: Sessions,
    client: Any,
    queued_code: CodeReader,
    sign_up_open: Settings,  # noqa: F811
) -> None:
    ring = await demo_ring(new_project, sessionmaker)
    member = await ring.join(sign_in, role="annotator")
    kept = await ring.join(sign_in, role="annotator")
    asking = await account(sessionmaker, tier=AccountTier.DEMO)
    async with sessionmaker() as db:
        db.add(JoinRequest(project_id=ring.setup.id, user_id=asking.id))
        await db.commit()
    for user_id in (member.id, asking.id):
        await idle(sessionmaker, user_id, 400)
        await warn(sessionmaker, user_id, 31)

    # The server is not an admin of the log yet, so it cannot take the member out.
    assert (await sweep(sessionmaker, on)).accounts == 1
    assert await row(sessionmaker, asking.id) is None
    assert await there(sessionmaker, member.id)
    assert str(member.id) in (await ring.state()).members
    async with sessionmaker() as db:
        [listed_one] = await unused_accounts.listed(db, on, DAYS, datetime.now(UTC))
    assert listed_one.id == member.id and "cannot sign its removal" in listed_one.kept[0]
    # Nor was their warning worth anything: they are told again once they can go.
    assert await warned_at(sessionmaker, member.id) is None

    await join_server(ring, signer=True)
    await warn(sessionmaker, member.id, 31)
    assert (await sweep(sessionmaker, on)).accounts == 1
    assert await row(sessionmaker, member.id) is None
    state = await ring.state()
    assert str(member.id) not in state.members and str(kept.id) in state.members
    listed = (await ring.admin.get(f"{ring.url}/members")).json()
    assert str(member.id) not in {m["userId"] for m in listed}
    for chain in (None, ring.setup.id):
        assert (await check(sessionmaker, chain)).valid

    # Their address signs up again, as a new person.
    response = await sign_up(client, member.email, queued_code)
    assert response.status_code == 200 and response.json()["created"] is True
    assert response.json()["user"]["id"] != str(member.id)


async def test_the_only_admin_of_a_demo_project_is_kept(
    on: Settings, new_project: NewProject, sign_in: SignIn, sessionmaker: Sessions
) -> None:
    ring = await demo_ring(new_project, sessionmaker)
    second = await ring.join(sign_in, role="admin")
    await join_server(ring, signer=True)
    first = ring.setup.admin_id
    for user_id in (first, second.id):
        await idle(sessionmaker, user_id, 400)
        await warn(sessionmaker, user_id, 31)

    # Both are due: once one is gone, the other is the last and stays.
    assert (await sweep(sessionmaker, on)).accounts == 1
    left = [user_id for user_id in (first, second.id) if await there(sessionmaker, user_id)]
    assert len(left) == 1
    swept = await sweep(sessionmaker, on)
    assert (swept.accounts_warned, swept.accounts) == (0, 0)
    assert await warned_at(sessionmaker, left[0]) is None
    async with sessionmaker() as db:
        [found] = await unused_accounts.listed(db, on, DAYS, datetime.now(UTC))
    assert found.id == left[0]
    assert "only admin of the demo project" in found.kept[0]


async def test_an_author_becomes_nameless_and_everything_verifies(
    on: Settings,
    lab: Lab,  # noqa: F811
    sign_in: SignIn,
    superadmin: Any,
    sessionmaker: Sessions,
) -> None:
    author = lab.annotator
    ring = lab.data.ring
    tree = await lab.tree()
    annotation = await lab.annotate(author.http, "finding", "series", tree.series[0])
    assert (
        await author.http.post("/v1/feedback", json={"kind": "idea", "text": "Hello"})
    ).is_success
    del ring.recipients[author.id]
    removed = await ring.admin.post(
        f"{ring.url}/removals",
        json={
            "record": ring.sign("removal", subjectId=str(author.id)),
            "rotation": ring.rotation(),
        },
    )
    assert removed.status_code == 200, removed.text
    async with sessionmaker() as db:
        db.add(TermsAcceptance(user_id=author.id, version="old", accepted_at=datetime.now(UTC)))
        await db.commit()
    await idle(
        sessionmaker,
        author.id,
        400,
        given_name="Ada",
        family_name="Lovelace",
        institution="A university",
        locale="it",
        guide_tours=["projects"],
        updates_consented_at=datetime.now(UTC),
        totp_secret=b"secret",
    )
    await warn(sessionmaker, author.id, 31)
    assert (await sweep(sessionmaker, on)).accounts == 1

    # The row is there, with nothing of the person on it, and nothing else of theirs.
    left = await row(sessionmaker, author.id)
    assert left is not None and left.deleted_at is not None
    assert left.status is UserStatus.SUSPENDED and left.email == f"deleted:{author.id}"
    expected = unused_accounts.blank(author.id)
    for name, value in expected.items():
        assert name == "deleted_at" or getattr(left, name) == value, name
    async with sessionmaker() as db:
        for model in (Session, KeySlot, KnownBrowser, TermsAcceptance, Membership):
            count = await db.scalar(
                select(func.count()).select_from(model).where(model.user_id == author.id)
            )
            assert count == 0, model
        feedback = (await db.scalars(select(Feedback))).one()
        assert feedback.user_id is None and "user" not in feedback.context
        dump = (await db.execute(select(func.to_jsonb(text("users")), User.id))).all()
        assert author.email not in str([d for d, i in dump if i == author.id])
    assert await events(sessionmaker, author.id) == [("user.purge", "nameless")]

    # The annotation keeps its author's ID and its signature verifies against the log alone.
    read = (await ring.admin.get(f"{lab.url}/annotations/{annotation['id']}")).json()
    assert read["provenance"]["actor"] == {"kind": "user", "id": str(author.id)}
    state = await ring.state()
    signature = AnnotationSignature(
        state.root,
        str(author.id),
        str(author.id),
        annotation["id"],
        1,
        annotation["payload"]["epoch"],
        BoundContext.annotation_payload(
            str(ring.setup.id), "series", tree.series[0], annotation["task"]
        ),
        None,
        (),
        base64.b64decode(read["payload"]["enc"]),
    )
    assert (
        verify_annotation(
            state, signature, base64.b64decode(read["payload"]["signedBy"]["signature"])
        )
        is False
    )  # Under a key the log retired.
    for chain in (None, ring.setup.id):
        assert (await check(sessionmaker, chain)).valid

    # No page lists them, and nobody acts on the row.
    members = (await ring.admin.get(f"{ring.url}/members")).json()
    assert str(author.id) not in {m["userId"] for m in members}
    users = (await superadmin.get("/v1/admin/users", params={"limit": 500})).json()
    assert str(author.id) not in {u["id"] for u in users}
    assert (await superadmin.get(f"/v1/admin/users/{author.id}")).status_code == 404
    reinstated = await superadmin.post(
        f"/v1/admin/users/{author.id}/status", json={"status": "active"}
    )
    assert reinstated.status_code == 404
    # The next sweep leaves it alone.
    swept = await sweep(sessionmaker, on)
    assert (swept.accounts_warned, swept.accounts) == (0, 0)

    # The address is free: a new account, which can be invited to the same project.
    _, body = await sign_in(author.email)
    assert body["user"]["id"] != str(author.id) and body["user"]["profile"] is None
    again, _ = await ring.invite(author.email)
    assert again.status_code == 201 and again.json()["userId"] == body["user"]["id"]


# --- On request -----------------------------------------------------------------------------------


async def request(
    sessionmaker: Sessions, settings: Settings, email: str, *, apply: bool
) -> list[str]:
    async with sessionmaker() as db:
        done = await unused_accounts.delete_requested(db, settings, email, apply=apply)
    return admin.deletion_report(email, done, applied=apply)


async def deletions(sessionmaker: Sessions, user_id: uuid.UUID) -> list[tuple[Any, str | None]]:
    async with sessionmaker() as db:
        rows = await db.execute(
            select(AuditEvent.actor_id, AuditEvent.note).where(
                AuditEvent.object_id == user_id,
                AuditEvent.action == "user.delete",
                AuditEvent.project_id.is_(None),
            )
        )
        return [(actor, note) for actor, note in rows]


async def test_a_person_who_asks_is_deleted(
    settings: Settings, new_project: NewProject, sign_in: SignIn, sessionmaker: Sessions
) -> None:
    """A member of a real, server-encrypted project, who used it today and another who only waits:
    first only told, then done, without an email and with automatic deletion off."""
    ring = await demo_ring(new_project, sessionmaker)
    member = await ring.join(sign_in, role="annotator")
    ended = await ring.admin.put(f"{ring.url}/demo", json={"demo": False})
    assert ended.status_code == 200, ended.text

    async def refused(email: str) -> str:
        with pytest.raises(ProblemError) as problem:
            await request(sessionmaker, settings, email, apply=True)
        assert problem.value.slug == "account-kept"
        return str(problem.value.detail)

    slug = (await ring.project())["slug"]
    assert f"cannot sign its removal from the project {slug}" in await refused(member.email)
    await join_server(ring, signer=True)
    invited, _ = await ring.invite(waiting := new_email(), "viewer")
    assert invited.status_code == 201, invited.text
    waiting_id = uuid.UUID(invited.json()["userId"])
    before = await ring.state()

    shown = "\n".join(await request(sessionmaker, settings, member.email, apply=False))
    assert shown.startswith(f"Would delete: {member.email} (standard), last used ")
    assert f"leaves {slug} (Glioma follow-up): annotator, active" in shown
    assert "the row goes" in shown and "Nothing was changed. Add --yes" in shown
    assert await there(sessionmaker, member.id) and await deletions(sessionmaker, member.id) == []
    assert (await ring.state()).head_seq == before.head_seq
    assert (await member.http.get(ring.url)).status_code == 200

    jobs = await queued_jobs(sessionmaker)
    for email, user_id in ((member.email, member.id), (waiting, waiting_id)):
        done = await request(sessionmaker, settings, email, apply=True)
        assert done[0].startswith("Deleted: ") and done[-1].startswith("No email was sent")
        assert await row(sessionmaker, user_id) is None
        assert await deletions(sessionmaker, user_id) == [(None, None)]
    assert await queued_jobs(sessionmaker) == jobs
    assert (await member.http.get("/v1/me")).status_code == 401
    state = await ring.state()
    assert str(member.id) not in state.members
    assert all(i.status != "pending" for i in state.invitations.values() if i.email == waiting)
    for chain in (None, ring.setup.id):
        assert (await check(sessionmaker, chain)).valid


async def queued_jobs(sessionmaker: Sessions) -> int:
    async with sessionmaker() as db:
        return int(await db.scalar(text("SELECT count(*) FROM procrastinate_jobs")) or 0)


async def test_who_is_not_deleted_on_request(
    settings: Settings,
    new_project: NewProject,
    sign_in: SignIn,
    superadmin: Any,
    sessionmaker: Sessions,
) -> None:
    async def refused(email: str) -> tuple[str, str]:
        with pytest.raises(ProblemError) as problem:
            await request(sessionmaker, settings, email, apply=True)
        return problem.value.slug, str(problem.value.detail)

    assert (await refused(new_email()))[0] == "not-found"
    boss = (await superadmin.get("/v1/me")).json()["email"]
    slug, detail = await refused(boss)
    assert slug == "superadmin" and "take that role away first" in detail

    # Members of an end-to-end encrypted project, and the only admin of a demo one.
    ring = Keyring(await new_project())
    await ring.rotate()
    second = await ring.join(sign_in, role="admin")
    reader = await ring.join(sign_in, role="annotator")
    e2e = (await ring.project())["slug"]
    alone = await demo_ring(new_project, sessionmaker)
    await join_server(alone, signer=True)
    sole = (await alone.project())["slug"]
    admin_email = (await alone.admin.get("/v1/me")).json()["email"]
    slug, detail = await refused(admin_email)
    assert slug == "account-kept" and f"only admin of the demo project {sole}" in detail
    assert "appoint another first" in detail
    for person in (second, reader):
        slug, detail = await refused(person.email)
        assert slug == "account-kept"
        assert f"the project {e2e}, which is end-to-end encrypted: an admin of it has to" in detail
        assert await there(sessionmaker, person.id)


async def test_an_author_who_asks_becomes_nameless(
    settings: Settings,
    lab: Lab,  # noqa: F811
    sessionmaker: Sessions,
) -> None:
    author, ring = lab.annotator, lab.data.ring
    tree = await lab.tree()
    await lab.annotate(author.http, "finding", "series", tree.series[0])
    del ring.recipients[author.id]
    removal = {
        "record": ring.sign("removal", subjectId=str(author.id)),
        "rotation": ring.rotation(),
    }
    removed = await ring.admin.post(f"{ring.url}/removals", json=removal)
    assert removed.status_code == 200, removed.text

    for apply in (False, True):
        report = "\n".join(await request(sessionmaker, settings, author.email, apply=apply))
        assert "the row stays, emptied and nameless: records name it (" in report
        assert "1 in annotations" in report and "memberships" not in report
        assert "the address they were invited with" in report
    left = await row(sessionmaker, author.id)
    assert left is not None and left.deleted_at is not None
    assert await deletions(sessionmaker, author.id) == [(None, "nameless")]


async def test_the_command_does_nothing_without_yes(
    settings: Settings, sessionmaker: Sessions, capsys: pytest.CaptureFixture[str]
) -> None:
    user = await account(sessionmaker, days=1)
    for flags in ([], ["--yes"]):
        args = admin.parser().parse_args(["delete-account", user.email, *flags])
        await asyncio.to_thread(args.run, settings, args)
        assert (await row(sessionmaker, user.id) is None) is bool(flags)
    out = capsys.readouterr().out
    assert "Would delete" in out and "No email was sent" in out
    args = admin.parser().parse_args(["delete-account", user.email, "--yes"])
    with pytest.raises(SystemExit, match="not-found"):
        await asyncio.to_thread(args.run, settings, args)


async def test_the_demo_period_still_applies_by_itself(
    settings: Settings, sessionmaker: Sessions
) -> None:
    demo = await account(sessionmaker, tier=AccountTier.DEMO)
    standard = await account(sessionmaker)
    both = rule(settings, apply=False).model_copy(update={"demo_account_retention_days": 60})
    swept = await sweep(sessionmaker, both)
    assert (swept.demo_accounts, swept.accounts) == (1, 0)
    assert await row(sessionmaker, demo.id) is None
    assert await there(sessionmaker, standard.id)


async def test_erasing_knows_every_reference_to_an_account(settings: Settings, app: Any) -> None:
    """`_erase` follows the models: the database has no other foreign key to `users`, nor another
    rule for one."""
    from sqlalchemy import create_engine
    from sqlalchemy.engine import make_url

    engine = create_engine(make_url(settings.database_url).set(drivername="postgresql+psycopg"))
    stored = {
        (table, key["constrained_columns"][0], (key["options"].get("ondelete") or "").upper())
        for (_, table), keys in inspect(engine).get_multi_foreign_keys().items()
        for key in keys
        if key["referred_table"] == "users"
    }
    engine.dispose()
    models = {
        (table.name, key.parent.name, key.ondelete or "")
        for table in Base.metadata.sorted_tables
        for key in table.foreign_keys
        if key.column.table is User.__table__
    }
    assert stored == models
    assert unused_accounts.blank(uuid.uuid7())["given_name"] is None
