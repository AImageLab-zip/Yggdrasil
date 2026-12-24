"""The upgrade that ends passkeys (migration 0091): nobody is locked out, and no keys are lost."""

import importlib
import os
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from conftest import ClientFactory, CodeReader, NewProject, SignIn
from sqlalchemy import Connection, create_engine, delete, func, insert, select, text, update
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError
from test_auth_keys import problem_type
from test_second_step import Sessions, account, emailed, problem, set_up, totp

from ygg_api.auth.models import (
    KeySlot,
    Passkey,
    RecoveryCode,
    SecondStepChallenge,
    SignInMethod,
    SlotKind,
    User,
)
from ygg_api.auth.models import Session as SessionRow
from ygg_api.settings import Settings

module: Any = importlib.import_module("ygg_api.migrations.versions.0091_passkeys_end")


@pytest.fixture
def before(settings: Settings, monkeypatch: pytest.MonkeyPatch) -> Iterator[Any]:
    """The schema of the release before, and the upgrade from it."""
    url = make_url(settings.database_url).set(drivername="postgresql+psycopg")
    engine = create_engine(url)

    def run(step: Any) -> None:
        def migrate(connection: Connection) -> None:
            monkeypatch.setattr(module, "op", Operations(MigrationContext.configure(connection)))
            step()

        with engine.begin() as connection:
            migrate(connection)

    run(module.downgrade)
    state = {"done": False}

    def upgrade() -> None:
        run(module.upgrade)
        state["done"] = True

    try:
        yield upgrade
    finally:
        if not state["done"]:
            with engine.begin() as connection:
                connection.execute(text("UPDATE users SET second_step_at = NULL"))
                connection.execute(text("DELETE FROM key_slots"))
            run(module.upgrade)
        engine.dispose()


def slot_of(user_id: str, kind: SlotKind, credential_id: bytes | None = None) -> KeySlot:
    return KeySlot(
        user_id=uuid.UUID(user_id),
        id=uuid.uuid7(),
        kind=kind,
        wrapped=os.urandom(72),
        credential_id=credential_id,
    )


async def give_passkey(
    sessionmaker: Sessions, user_id: str, *, second_step: bool, slot: bool = False
) -> None:
    """A passkey, as the release before stored it: maybe as the second step, maybe with a slot of
    the keys. The account's sessions were opened with it."""
    owner = uuid.UUID(user_id)
    credential = os.urandom(16)
    async with sessionmaker() as db:
        passkey = await db.scalar(
            insert(Passkey)
            .values(
                user_id=owner,
                credential_id=credential,
                public_key=b"k",
                sign_count=0,
                transports=[],
                aaguid=str(uuid.UUID(int=0)),
                backed_up=True,
                prf=slot,
            )
            .returning(Passkey.id)
        )
        await db.execute(
            update(SessionRow)
            .where(SessionRow.user_id == owner)
            .values(method=SignInMethod.PASSKEY, passkey_id=passkey)
        )
        if second_step:
            await db.execute(
                update(User)
                .where(User.id == owner)
                .values(second_step_at=datetime.now(UTC) - timedelta(days=2))
            )
            db.add(RecoveryCode(user_id=owner, code_hash=os.urandom(32)))
            db.add(
                SecondStepChallenge(
                    user_id=owner,
                    token_hash=os.urandom(32),
                    remember=True,
                    expires_at=datetime.now(UTC) + timedelta(minutes=5),
                )
            )
        if slot:
            db.add(slot_of(user_id, SlotKind.PASSKEY_PRF, credential))
        await db.commit()


async def test_an_admin_with_only_passkeys_signs_in_and_sets_up_the_app_first(
    before: Any,
    sign_in: SignIn,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: Sessions,
) -> None:
    http, body = await sign_in(is_superadmin=True)
    email = body["user"]["email"]
    await give_passkey(sessionmaker, body["user"]["id"], second_step=True)
    before()

    # The browser they were signed in on is told why it no longer is.
    assert (await http.get("/v1/me")).status_code == 401
    ended = await http.post("/v1/auth/refresh")
    assert (ended.status_code, problem_type(ended)) == (401, "session-ended-passkey")

    async with sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(Passkey)) == 0
        assert await db.scalar(select(func.count()).select_from(RecoveryCode)) == 0
        assert await db.scalar(select(func.count()).select_from(SecondStepChallenge)) == 0
    async with make_client() as fresh:
        opened = (await emailed(fresh, email, queued_code)).json()
        assert opened["purpose"] == "sign-in"
        step = opened["user"]["secondStep"]
        assert (step["on"], step["required"], step["replacesPasskey"]) == (False, True, True)
        assert problem(await fresh.get("/v1/admin/users")) == "second-step-setup"
        secret, codes = await set_up(fresh)
        assert len(codes) == 8
        assert (await fresh.get("/v1/admin/users")).status_code == 200
    async with make_client() as again:
        needed = (await emailed(again, email, queued_code)).json()
        passed = await again.post(
            "/v1/auth/second-step", json={"token": needed["token"], "code": totp(secret)}
        )
        assert passed.status_code == 200, passed.text


async def test_others_just_sign_in_and_an_app_already_set_up_stays(
    before: Any,
    sign_in: SignIn,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: Sessions,
) -> None:
    _, reader = await sign_in()
    # On from when they were an admin.
    _, former = await sign_in()
    app, admin = await sign_in(is_superadmin=True)
    secret, codes = await set_up(app)
    _, waiting = await sign_in(is_superadmin=True)
    due = (await account(sessionmaker, waiting["user"]["email"])).second_step_due
    await give_passkey(sessionmaker, reader["user"]["id"], second_step=False)
    await give_passkey(sessionmaker, former["user"]["id"], second_step=True)
    await give_passkey(sessionmaker, admin["user"]["id"], second_step=False)
    await give_passkey(sessionmaker, waiting["user"]["id"], second_step=False)
    before()

    for each in (reader, former):
        async with make_client() as fresh:
            opened = (await emailed(fresh, each["user"]["email"], queued_code)).json()
            assert opened["user"]["secondStep"] == {
                "on": False,
                "due": None,
                "required": False,
                "replacesPasskey": False,
            }
            assert (await fresh.get("/v1/projects")).status_code == 200
    # An admin who had not turned it on keeps their 30 days.
    assert (await account(sessionmaker, waiting["user"]["email"])).second_step_due == due
    for code in (totp(secret), codes[0]):
        async with make_client() as fresh:
            needed = (await emailed(fresh, admin["user"]["email"], queued_code)).json()
            passed = await fresh.post(
                "/v1/auth/second-step", json={"token": needed["token"], "code": code}
            )
            assert passed.status_code == 200, passed.text


async def test_the_upgrade_stops_while_only_a_passkey_opens_somebodys_keys(
    before: Any, new_project: NewProject, sign_in: SignIn, sessionmaker: Sessions
) -> None:
    setup = await new_project()
    owner = (await setup.admin.get("/v1/me")).json()["id"]
    _, stranger = await sign_in()
    outsider = stranger["user"]["id"]
    async with sessionmaker() as db:
        await db.execute(delete(KeySlot))
        db.add(slot_of(owner, SlotKind.DEVICE))
        await db.commit()
    for user_id in (owner, outsider):
        await give_passkey(sessionmaker, user_id, second_step=False, slot=True)
    async with sessionmaker() as db:
        await db.execute(text("UPDATE memberships SET state = 'active'"))
        await db.commit()

    with pytest.raises(RuntimeError, match=r"nothing changed: 1 account") as refused:
        before()
    # Whoever is in no project has nothing to lose and stops nobody.
    assert owner in str(refused.value)
    assert outsider not in str(refused.value)
    async with sessionmaker() as db:
        passkeys = select(func.count()).where(KeySlot.kind == SlotKind.PASSKEY_PRF)
        assert await db.scalar(passkeys) == 2
        assert await db.scalar(select(func.count()).where(SessionRow.revoked_at.is_not(None))) == 0
        # They set a data password.
        db.add(slot_of(owner, SlotKind.PASSWORD))
        await db.commit()
    before()
    async with sessionmaker() as db:
        left = await db.execute(select(KeySlot.user_id, KeySlot.kind).order_by(KeySlot.kind))
        assert sorted((str(user), kind.value) for user, kind in left) == sorted(
            [
                (owner, "device"),
                (owner, "password"),
                (outsider, "passkey-prf"),
            ]
        )
        # A page that read the keys before reads them again.
        user = await db.get_one(User, uuid.UUID(owner))
        assert user.keys_updated_at is not None
        assert datetime.now(UTC) - user.keys_updated_at < timedelta(minutes=1)


async def test_the_release_before_cannot_turn_a_step_on_without_an_app_meanwhile(
    sign_in: SignIn, sessionmaker: Sessions
) -> None:
    """It still runs for a moment: its owner would be asked for a code they have no app for."""
    _, body = await sign_in(is_superadmin=True)
    async with sessionmaker() as db:
        with pytest.raises(IntegrityError, match="second_step_has_app"):
            await db.execute(
                update(User)
                .where(User.id == uuid.UUID(body["user"]["id"]))
                .values(second_step_at=datetime.now(UTC))
            )
