import importlib
import uuid
from datetime import UTC, datetime

from alembic import command
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, delete, insert, inspect, text
from sqlalchemy.engine import make_url

from ygg_api import migrations
from ygg_api.auth.models import User
from ygg_api.settings import Settings


def test_history_has_exactly_one_head() -> None:
    script = ScriptDirectory.from_config(migrations.config())
    assert len(script.get_heads()) == 1


def test_models_match_the_migrated_schema(settings: Settings) -> None:
    # `settings` points at a database that `alembic upgrade head` built from nothing.
    command.check(migrations.config(settings.database_url))


def test_0015_reports_stored_addresses_the_grammar_refuses(settings: Settings) -> None:
    """Review finding L13: the upgrade lists rows whose address is not plain local@domain."""
    module = importlib.import_module(
        "ygg_api.migrations.versions.0015_otp_guards_and_address_check"
    )
    engine = create_engine(make_url(settings.database_url).set(drivername="postgresql+psycopg"))
    good, bad = uuid.uuid7(), uuid.uuid7()
    try:
        with engine.begin() as connection:
            for user_id, email in ((good, "ok@example.org"), (bad, '"x"<a@evil.co>')):
                connection.execute(insert(User).values(id=user_id, email=email))
            assert module.check_addresses(connection) == {"users": [str(bad)]}
            connection.execute(delete(User).where(User.id.in_([good, bad])))
    finally:
        engine.dispose()


def test_0096_goes_down_and_up_again(settings: Settings) -> None:
    """What the release before needs to run on is left as it was, accounts included."""
    base = make_url(settings.database_url).set(drivername="postgresql+psycopg")
    name = f"ygg_test_{uuid.uuid4().hex[:12]}"
    server = create_engine(base, isolation_level="AUTOCOMMIT")
    engine = create_engine(base.set(database=name))
    url = make_url(settings.database_url).set(database=name).render_as_string(hide_password=False)
    added = {"updates_consented_at", "updates_withdrawn_at"}

    def state() -> tuple[set[str], set[str], list[str]]:
        found = inspect(engine)
        with engine.connect() as connection:
            emails = list(connection.scalars(text("SELECT email FROM users")))
        columns = {column["name"] for column in found.get_columns("users")}
        return (
            columns & added,
            {"project_visits", "update_emails"} & set(found.get_table_names()),
            emails,
        )

    try:
        with server.connect() as connection:
            connection.execute(text(f'CREATE DATABASE "{name}"'))
        migrations.upgrade(url)
        with engine.begin() as connection:
            connection.execute(insert(User).values(id=uuid.uuid7(), email="ok@example.org"))
            since = connection.scalar(
                text("SELECT value->>'since' FROM instance_settings WHERE name = 'demo-visits'")
            )
        assert datetime.fromisoformat(str(since)).tzinfo is not None
        assert state() == (added, {"project_visits", "update_emails"}, ["ok@example.org"])
        command.downgrade(migrations.config(url), "0095")
        assert state() == (set(), set(), ["ok@example.org"])
        migrations.upgrade(url)
        assert state() == (added, {"project_visits", "update_emails"}, ["ok@example.org"])
    finally:
        engine.dispose()
        with server.connect() as connection:
            connection.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        server.dispose()


def test_0097_goes_down_and_up_again(settings: Settings) -> None:
    """Who stopped the emails is still told from who never asked; one text sent twice goes down."""
    base = make_url(settings.database_url).set(drivername="postgresql+psycopg")
    name = f"ygg_test_{uuid.uuid4().hex[:12]}"
    server = create_engine(base, isolation_level="AUTOCOMMIT")
    engine = create_engine(base.set(database=name))
    url = make_url(settings.database_url).set(database=name).render_as_string(hide_password=False)

    def said() -> list[tuple[bool, bool]]:
        with engine.connect() as connection:
            rows = connection.execute(
                text(
                    "SELECT updates_consented_at IS NOT NULL, updates_withdrawn_at IS NOT NULL"
                    " FROM users ORDER BY email"
                )
            )
            return [(row[0], row[1]) for row in rows]

    people = [(False, False), (True, False), (True, True)]
    try:
        with server.connect() as connection:
            connection.execute(text(f'CREATE DATABASE "{name}"'))
        migrations.upgrade(url)
        now = datetime.now(UTC)
        with engine.begin() as connection:
            for place, (asked, stopped) in enumerate(people):
                connection.execute(
                    insert(User).values(
                        id=uuid.uuid7(),
                        email=f"{place}@example.org",
                        updates_consented_at=now if asked else None,
                        updates_withdrawn_at=now if stopped else None,
                    )
                )
            for _ in range(2):
                connection.execute(
                    text(
                        "INSERT INTO update_emails (id, subject, text, sent_at)"
                        " VALUES (gen_random_uuid(), 'News', 'Hello', now())"
                    )
                )
            connection.execute(
                text(
                    "INSERT INTO update_email_recipients (email_id, user_id)"
                    " SELECT e.id, u.id FROM update_emails e, users u"
                )
            )
        command.downgrade(migrations.config(url), "0096")
        assert not inspect(engine).has_table("update_email_recipients")
        with engine.connect() as connection:
            digests = connection.scalar(text("SELECT count(DISTINCT digest) FROM update_emails"))
        assert (digests, said()) == (2, people)
        migrations.upgrade(url)
        assert said() == people
        assert "digest" not in {c["name"] for c in inspect(engine).get_columns("update_emails")}
    finally:
        engine.dispose()
        with server.connect() as connection:
            connection.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        server.dispose()
