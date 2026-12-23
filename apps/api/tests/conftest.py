"""Test harness for the API, on the compose services (`make dev-up`).

- ``settings``: the developer settings, pointed at a fresh database created and migrated once
  per test session and dropped afterwards.
- Every test starts from empty tables: the ones it wrote are truncated after it.
- ``app`` (session): the application with its lifespan running; ``client``: an async HTTP
  client calling it in-process over "https" (so Secure cookies flow) from the web origin;
  ``make_client`` builds more, from other client IPs or origins.
- ``sign_in``: an account and a signed-in client for it, through the real OTP endpoints.
- ``superadmin``: a signed-in superadmin client whose session was opened with a passkey.
- ``new_project``: a project shell created by a superadmin, with its first admin signed in,
  holding identity keys and (by default) the project's genesis record posted.
- ``s3_prefix``: a key prefix unique to the test; objects under it are deleted afterwards.
"""

import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import AbstractAsyncContextManager, AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
from typing import Any

import httpx2
import psycopg
import pytest
from fastapi import FastAPI
from psycopg import sql
from signing import Identity, Log, register
from sqlalchemy import text, update
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ygg_api import migrations
from ygg_api.app import create_app
from ygg_api.auth import otp
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.models import SignInMethod, User
from ygg_api.auth.users import get_or_create_user
from ygg_api.settings import Settings, get_settings
from ygg_api.storage import Storage

# Tables filled by migrations would lose their rows to truncation; list them here.
KEEP_TABLES = frozenset({"alembic_version"})

WEB_ORIGIN = "http://localhost:5173"
# Auth settings the tests rely on, whatever the developer's environment says.
FIXED_SETTINGS = {
    "web_origins": [WEB_ORIGIN],
    "webauthn_rp_id": "localhost",
    "otp_ttl_seconds": 600,
    "otp_max_attempts": 5,
    "rate_limit_window_seconds": 3600,
    "otp_requests_per_email": 3,
    "otp_requests_per_email_total": 8,
    "otp_failures_per_day": 10,
    "otp_failure_max_delay_seconds": 3600,
    "auth_requests_per_ip": 20,
    "access_token_ttl_seconds": 600,
    "session_idle_ttl_seconds": 86400,
    "refresh_grace_seconds": 30,
}


@pytest.fixture(scope="session")
def settings() -> Iterator[Settings]:
    base = get_settings()
    name = f"ygg_test_{uuid.uuid4().hex[:12]}"
    url = make_url(base.database_url).set(database=name).render_as_string(hide_password=False)
    with psycopg.connect(base.database_url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    try:
        migrations.upgrade(url)
        yield base.model_copy(update={"database_url": url, **FIXED_SETTINGS})
    finally:
        with psycopg.connect(base.database_url, autocommit=True) as conn:
            conn.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


@pytest.fixture(autouse=True)
async def _empty_tables(settings: Settings) -> AsyncIterator[None]:
    yield
    async with await psycopg.AsyncConnection.connect(settings.database_url) as conn:
        rows = await conn.execute("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")
        tables = [name for (name,) in await rows.fetchall() if name not in KEEP_TABLES]
        if tables:
            await conn.execute(
                sql.SQL("TRUNCATE {} RESTART IDENTITY CASCADE").format(
                    sql.SQL(", ").join(map(sql.Identifier, tables))
                )
            )


@pytest.fixture(scope="session")
async def app(settings: Settings) -> AsyncIterator[FastAPI]:
    application = create_app(settings)
    async with application.router.lifespan_context(application):
        yield application


type ClientFactory = Callable[..., AbstractAsyncContextManager[httpx2.AsyncClient]]


@pytest.fixture
def make_client(app: FastAPI) -> ClientFactory:
    @asynccontextmanager
    async def build(
        ip: str = "127.0.0.1", origin: str | None = WEB_ORIGIN
    ) -> AsyncIterator[httpx2.AsyncClient]:
        # Unhandled errors come back as 500 responses, as in production.
        transport = httpx2.ASGITransport(app=app, raise_app_exceptions=False, client=(ip, 50000))
        headers = {"Origin": origin} if origin else {}
        async with httpx2.AsyncClient(
            transport=transport, base_url="https://test", headers=headers
        ) as http:
            yield http

    return build


@pytest.fixture
async def client(make_client: ClientFactory) -> AsyncIterator[httpx2.AsyncClient]:
    async with make_client() as http:
        yield http


@pytest.fixture(scope="session")
def storage(settings: Settings) -> Storage:
    return Storage.from_settings(settings)


@pytest.fixture
async def s3_prefix(storage: Storage) -> AsyncIterator[str]:
    prefix = f"test/{uuid.uuid7()}/"
    yield prefix
    listing = storage.client.get_paginator("list_objects_v2")
    for page in listing.paginate(Bucket=storage.bucket, Prefix=prefix):
        for item in page.get("Contents", []):
            await storage.delete(item["Key"])


@pytest.fixture
def sessionmaker(app: FastAPI) -> async_sessionmaker[AsyncSession]:
    maker: async_sessionmaker[AsyncSession] = app.state.sessionmaker
    return maker


type CodeReader = Callable[[str], Awaitable[str]]


@pytest.fixture
def queued_code(settings: Settings, sessionmaker: async_sessionmaker[AsyncSession]) -> CodeReader:
    """The code in the newest queued email job for an address, opened as the worker would."""

    async def read(email: str) -> str:
        async with sessionmaker() as db:
            args = await db.scalar(
                text(
                    "SELECT args FROM procrastinate_jobs WHERE task_name = 'auth.send_otp_email' "
                    "AND args->>'to' = :to ORDER BY id DESC LIMIT 1"
                ),
                {"to": email},
            )
        assert args is not None, f"no code queued for {email}"
        return otp.open_code(settings, args["to"], args["purpose"], args["sealed_code"])

    return read


async def create_user(
    sessionmaker: async_sessionmaker[AsyncSession], email: str, **fields: object
) -> User:
    async with sessionmaker() as db:
        user = await get_or_create_user(db, email)
        for name, value in fields.items():
            setattr(user, name, value)
        await db.commit()
        return user


type SignIn = Callable[..., Awaitable[tuple[httpx2.AsyncClient, dict[str, Any]]]]


@pytest.fixture
async def sign_in(
    make_client: ClientFactory,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> AsyncIterator[SignIn]:
    """Create an account (unless it exists) and sign a new client in with an email code.

    Returns the client and the sign-in response body.
    """
    async with AsyncExitStack() as stack:

        async def run(
            email: str | None = None, **fields: object
        ) -> tuple[httpx2.AsyncClient, dict[str, Any]]:
            email = email or f"user-{uuid.uuid4().hex[:8]}@example.org"
            await create_user(sessionmaker, email, **fields)
            http = await stack.enter_async_context(make_client())
            requested = await http.post("/v1/auth/otp", json={"email": email, "purpose": "sign-in"})
            assert requested.status_code == 202, requested.text
            verified = await http.post(
                "/v1/auth/otp/verify",
                json={"email": email, "purpose": "sign-in", "code": await queued_code(email)},
            )
            assert verified.status_code == 200, verified.text
            body: dict[str, Any] = verified.json()
            return http, body

        yield run


@pytest.fixture
async def superadmin(
    sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> httpx2.AsyncClient:
    """A superadmin whose session counts as a passkey sign-in (for step-ups and deleting
    passkeys)."""
    http, body = await sign_in()
    user_id = uuid.UUID(body["user"]["id"])
    async with sessionmaker() as db:
        await db.execute(update(User).where(User.id == user_id).values(is_superadmin=True))
        await db.execute(
            update(SessionRow)
            .where(SessionRow.user_id == user_id)
            .values(method=SignInMethod.PASSKEY)
        )
        await db.commit()
    return http


async def give_identity(
    sessionmaker: async_sessionmaker[AsyncSession], user_id: uuid.UUID
) -> Identity:
    """Identity keys for an account, set directly (the bundle is a stand-in)."""
    identity = Identity()
    async with sessionmaker() as db:
        await db.execute(
            update(User)
            .where(User.id == user_id)
            .values(
                x25519_public=identity.x25519,
                ed25519_public=identity.ed25519,
                key_bundle=b"bundle",
                key_generation=1,
            )
        )
        await db.commit()
    return identity


@dataclass
class ProjectSetup:
    id: uuid.UUID
    admin: httpx2.AsyncClient
    """The first admin (the creator), signed in."""
    admin_id: uuid.UUID
    identity: Identity
    log: Log
    """The creator's view of the signed log."""
    body: dict[str, Any]
    """The creation response."""
    settings: Settings

    @property
    def url(self) -> str:
        return f"/v1/projects/{self.id}"


type NewProject = Callable[..., Awaitable[ProjectSetup]]


@pytest.fixture
async def new_project(
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
    settings: Settings,
) -> NewProject:
    async def run(*, genesis: bool = True, site: bool = True, **fields: Any) -> ProjectSetup:
        """A project with its genesis record and, unless `site` is false, a site named "Main"
        (publishing the first manifest needs one)."""
        admin, signed_in = await sign_in()
        admin_id = uuid.UUID(signed_in["user"]["id"])
        body = {
            "slug": f"p-{uuid.uuid4().hex[:10]}",
            "title": "Glioma follow-up",
            "adminEmail": signed_in["user"]["email"],
            "encryption": "e2e",
            **fields,
        }
        created = await superadmin.post("/v1/admin/projects", json=body)
        assert created.status_code == 201, created.text
        project_id = uuid.UUID(created.json()["id"])
        setup = ProjectSetup(
            id=project_id,
            admin=admin,
            admin_id=admin_id,
            identity=await give_identity(sessionmaker, admin_id),
            log=Log(project_id),
            body=created.json(),
            settings=settings,
        )
        register(admin, admin_id, setup.identity)
        if genesis:
            record = setup.log.sign(
                setup.identity,
                admin_id,
                "genesis",
                x25519=setup.identity.x25519,
                ed25519=setup.identity.ed25519,
            )
            posted = await admin.post(f"{setup.url}/genesis", json=record)
            assert posted.status_code == 201, posted.text
        if site:
            added = await admin.post(f"{setup.url}/sites", json={"name": "Main"})
            assert added.status_code == 201, added.text
        return setup

    return run
