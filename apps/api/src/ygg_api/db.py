"""PostgreSQL access: one psycopg 3 pool shared by SQLAlchemy and Procrastinate.

SQLAlchemy borrows connections from the pool (``NullPool`` + ``async_creator``) and hands them
back on close (``close_returns=True``), so a request's session and the jobs it enqueues can use
the same connection and transaction (see ``ygg_api.jobs.defer``).
"""

import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Any

import psycopg
from fastapi import Depends, Request
from psycopg_pool import AsyncConnectionPool
from sqlalchemy import CheckConstraint, DateTime, Enum, MetaData, func, select
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.pool import NullPool

from ygg_api import telemetry
from ygg_api.settings import Settings

# Deterministic constraint names, so Alembic can address them in later migrations.
NAMING_CONVENTION = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}


class Base(DeclarativeBase):
    metadata = MetaData(naming_convention=NAMING_CONVENTION)


class IdMixin:
    """UUIDv7 primary key. Rows of client-encrypted objects pass the client's ID instead."""

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid7)


class TimestampMixin:
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


def enum_column[E: StrEnum](cls: type[E]) -> Enum:
    """A text column holding the enum's values; pair it with ``one_of``.

    ``sa.Enum(create_constraint=True)`` would make autogenerate emit duplicate constraints.
    """
    return Enum(
        cls,
        native_enum=False,
        create_constraint=False,
        length=max(len(m.value) for m in cls),
        values_callable=lambda members: [m.value for m in members],
    )


def one_of(column: str, cls: type[StrEnum]) -> CheckConstraint:
    """A named check constraint limiting ``column`` to the enum's values."""
    values = ", ".join(f"'{m.value}'" for m in cls)
    return CheckConstraint(f"{column} IN ({values})", name=column)


async def locked_now(db: AsyncSession) -> datetime:
    """The current time, not the transaction's start (`now()`).

    Take deletion times with it after the project lock: a deletion that waited on the lock
    behind a slot request must be stamped after the upload URLs that request issued, or the
    purge could delete the object while one of them still accepts a PUT (review finding L21).
    """
    now = func.clock_timestamp(type_=DateTime(timezone=True))
    moment: datetime = (await db.execute(select(now))).scalar_one()
    return moment


# A server that vanishes without closing its connections (a container removed, a host cut off)
# leaves a query waiting for an answer that never comes, for as long as Linux's defaults take to
# give up (hours). With these a dead connection fails within a minute.
CONNECTION_OPTIONS: dict[str, Any] = {
    "connect_timeout": 10,
    "keepalives_idle": 20,
    "keepalives_interval": 10,
    "keepalives_count": 3,
    "tcp_user_timeout": 30_000,
}


def create_pool(settings: Settings) -> AsyncConnectionPool:
    """A closed pool; open it with ``await pool.open()``."""
    return AsyncConnectionPool(
        settings.database_dsn,
        kwargs=CONNECTION_OPTIONS,
        min_size=settings.database_pool_min_size,
        max_size=settings.database_pool_max_size,
        open=False,
        close_returns=True,
        check=AsyncConnectionPool.check_connection,
        # Then the next request starts over: by default the pauses between attempts grow to
        # minutes, and the API would stay down that long after the database is back.
        reconnect_timeout=15,
        name="ygg",
    )


def create_engine(pool: AsyncConnectionPool) -> AsyncEngine:
    engine = create_async_engine(
        "postgresql+psycopg://", poolclass=NullPool, async_creator=pool.getconn
    )
    telemetry.instrument_engine(engine)
    return engine


def create_sessionmaker(engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(engine, expire_on_commit=False)


@asynccontextmanager
async def open_database(settings: Settings) -> AsyncIterator[AsyncConnectionPool]:
    """Open the pool for the lifetime of the block.

    It does not wait for the database: the process starts while PostgreSQL is down, and
    readiness reports it.
    """
    pool = create_pool(settings)
    await pool.open(wait=False)
    try:
        yield pool
    finally:
        await pool.close()


async def get_session(request: Request) -> AsyncIterator[AsyncSession]:
    """A session per request. Commit explicitly; anything uncommitted is rolled back."""
    sessionmaker: async_sessionmaker[AsyncSession] = request.app.state.sessionmaker
    async with sessionmaker() as session:
        yield session


Session = Annotated[AsyncSession, Depends(get_session)]


async def driver_connection(session: AsyncSession) -> psycopg.AsyncConnection[object]:
    """The psycopg connection under the session's current transaction."""
    connection = await session.connection()
    raw = await connection.get_raw_connection()
    driver = raw.driver_connection
    if not isinstance(driver, psycopg.AsyncConnection):
        raise TypeError(f"Expected a psycopg connection, got {type(driver).__name__}")
    return driver
