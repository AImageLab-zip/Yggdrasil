"""Alembic environment: runs migrations over an async psycopg engine."""

import asyncio

from alembic import context
from sqlalchemy import Connection
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

# Import every module that declares tables, so autogenerate sees them.
import ygg_api.annotations.assignments
import ygg_api.annotations.models
import ygg_api.audit
import ygg_api.auth.models
import ygg_api.covers.models
import ygg_api.data.models
import ygg_api.exports.models
import ygg_api.instance.models
import ygg_api.plugins.models
import ygg_api.processors.models
import ygg_api.projects.models
import ygg_api.snapshots.models  # noqa: F401
from ygg_api.db import Base
from ygg_api.settings import get_settings

# Procrastinate's schema comes from its own SQL (migration 0001), not from these models.
EXCLUDED_TABLE_PREFIXES = ("procrastinate_",)


def include_name(name: str | None, type_: str, _parent_names: object) -> bool:
    return not (type_ == "table" and name is not None and name.startswith(EXCLUDED_TABLE_PREFIXES))


def run_migrations(connection: Connection) -> None:
    context.configure(
        connection=connection,
        target_metadata=Base.metadata,
        include_name=include_name,
        transaction_per_migration=True,
    )
    with context.begin_transaction():
        context.run_migrations()


async def run_online() -> None:
    url = context.config.attributes.get("database_url") or get_settings().database_dsn
    engine = create_async_engine(
        make_url(url).set(drivername="postgresql+psycopg"), poolclass=NullPool
    )
    try:
        async with engine.connect() as connection:
            await connection.run_sync(run_migrations)
    finally:
        await engine.dispose()


if context.is_offline_mode():
    raise SystemExit("Offline (--sql) migrations are not supported.")
asyncio.run(run_online())
