import argparse
import asyncio
import subprocess
import sys
import uuid
from datetime import timedelta

import pytest
from botocore.exceptions import ClientError
from conftest import create_user
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ygg_api import admin
from ygg_api.admin import create_account, create_project, stored_objects, worker_alive
from ygg_api.audit import AuditEvent
from ygg_api.auth.models import AccountTier, User
from ygg_api.errors import ProblemError
from ygg_api.projects.models import Encryption, Membership, MembershipState, Project, ProjectStatus
from ygg_api.projects.routes import CreateProject
from ygg_api.settings import Settings
from ygg_api.storage import Storage


async def test_create_account_creates_or_promotes(
    settings: Settings, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    await create_user(sessionmaker, "member@example.org")

    await create_account(settings, " Root@Example.org ", superadmin=True)
    await create_account(settings, "root@example.org", superadmin=True)  # idempotent
    await create_account(settings, "member@example.org", superadmin=True)
    await create_account(settings, "plain@example.org")
    await create_account(settings, "root@example.org")  # never demotes

    async with sessionmaker() as db:
        users = {u.email: u.is_superadmin for u in await db.scalars(select(User))}
    assert users == {
        "root@example.org": True,
        "member@example.org": True,
        "plain@example.org": False,
    }


async def test_create_account_makes_demo_accounts_but_never_demotes(
    settings: Settings, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    await create_user(sessionmaker, "member@example.org")

    await create_account(settings, "visitor@example.org", demo=True)
    await create_account(settings, "visitor@example.org", demo=True)  # idempotent
    await create_account(settings, "visitor@example.org")  # keeps the tier
    with pytest.raises(ProblemError) as refused:
        await create_account(settings, "member@example.org", demo=True)
    assert refused.value.slug == "not-a-demo-account"

    async with sessionmaker() as db:
        tiers = {u.email: u.tier for u in await db.scalars(select(User))}
    assert tiers == {
        "member@example.org": AccountTier.STANDARD,
        "visitor@example.org": AccountTier.DEMO,
    }


async def test_create_project_makes_a_shell_for_its_first_admin(
    settings: Settings, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    body = CreateProject(
        slug="demo", title="Demo", admin_email="first@example.org", encryption=Encryption.E2E
    )
    project_id = await create_project(settings, body)

    async with sessionmaker() as db:
        project = await db.get_one(Project, uuid.UUID(project_id))
        admin = await db.scalar(select(User).where(User.email == "first@example.org"))
        assert admin is not None
        membership = await db.get_one(Membership, (project.id, admin.id))
        events = list(await db.scalars(select(AuditEvent).order_by(AuditEvent.seq)))
    assert (project.status, project.creator_id) == (ProjectStatus.SHELL, admin.id)
    assert (membership.role, membership.state) == ("admin", MembershipState.ACTIVE)
    assert {(e.project_id, e.action, e.actor_id) for e in events} == {
        (project.id, "project.create", None),
        (None, "project.create", None),
    }

    with pytest.raises(ProblemError) as taken:
        await create_project(settings, body)
    assert taken.value.slug == "slug-taken"


async def test_worker_alive_needs_a_recent_heartbeat(
    settings: Settings, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    assert not await worker_alive(settings)
    async with sessionmaker() as db:
        await db.execute(
            text("INSERT INTO procrastinate_workers (last_heartbeat) VALUES (now() - :age)"),
            {"age": timedelta(minutes=5)},
        )
        await db.commit()
    assert not await worker_alive(settings)
    async with sessionmaker() as db:
        await db.execute(text("INSERT INTO procrastinate_workers DEFAULT VALUES"))
        await db.commit()
    assert await worker_alive(settings)


def test_empty_settings_count_as_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    # The production compose file passes optional settings through even when they are empty.
    monkeypatch.setenv("YGG_METRICS_TOKEN", "")
    monkeypatch.setenv("YGG_SMTP_USERNAME", "")
    monkeypatch.setenv("YGG_S3_PUBLIC_ENDPOINT_URL", "")
    configured = Settings()
    assert configured.metrics_token is None
    assert configured.smtp_username is None
    assert configured.presign_endpoint_url == configured.s3_endpoint_url


def test_admin_loads_every_model() -> None:
    """`ygg-admin sweep-exports` updates exports, whose rows reference processors; in a
    process of its own (not the app's), every model must be loaded, or the write fails."""
    probe = (
        "import ygg_api.admin\n"
        "from ygg_api.db import Base\n"
        "tables = {table.name for table in Base.metadata.sorted_tables}\n"
        "assert {'exports', 'processors', 'assets', 'annotations'} <= tables, tables\n"
    )
    subprocess.run([sys.executable, "-c", probe], check=True)  # noqa: S603 (our own code)


def test_storage_bootstrap_refuses_a_new_bucket_next_to_stored_objects(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Owner decision of 22 Oct 2026 (architecture §8): RustFS replaced Garage as the bundled
    store, so an instance upgraded without deploy/compose.garage.yml would meet an empty RustFS.
    A missing bucket while the database lists stored objects stops `migrate`; `--new-bucket`
    creates it anyway, and a database without objects (a new instance) creates it as usual."""
    assert asyncio.run(stored_objects(settings)) == 0
    bucket = f"ygg-test-{uuid.uuid4().hex[:12]}"
    fresh = settings.model_copy(update={"s3_bucket": bucket})
    storage = Storage.from_settings(fresh)

    async def three(_: Settings) -> int:
        return 3

    monkeypatch.setattr(admin, "stored_objects", three)
    with pytest.raises(SystemExit, match="lists 3 stored objects"):
        admin._storage_bootstrap(fresh, argparse.Namespace(new_bucket=False))
    assert not asyncio.run(storage.bucket_exists())

    try:
        admin._storage_bootstrap(fresh, argparse.Namespace(new_bucket=True))
    except ClientError as exc:
        # Garage and SeaweedFS keys (make test-garage, make test-s3) may not create buckets:
        # their buckets are made beforehand, as an operator of such a store does.
        if exc.response.get("Error", {}).get("Code") in {"AccessDenied", "403"}:
            pytest.skip("this store's key may not create buckets")
        raise
    try:
        assert asyncio.run(storage.bucket_exists())
        rules = storage.client.get_bucket_lifecycle_configuration(Bucket=bucket)["Rules"]
        assert {rule["ID"] for rule in rules} >= {"expire-export-archives"}
        # Idempotent: the bucket exists now, so the stored objects no longer matter.
        admin._storage_bootstrap(fresh, argparse.Namespace(new_bucket=False))
    finally:
        storage.client.delete_bucket(Bucket=bucket)
