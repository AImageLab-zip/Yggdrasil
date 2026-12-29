"""``ygg-admin backup`` and ``restore`` (``ygg_api.backup``) on the compose services.

The PostgreSQL client programs are the dev server's own (``docker exec`` into the compose
``postgres`` service, version 17 like the API image's) unless 17's are on PATH. Objects stay under
the test's ``s3_prefix`` (the shared bucket's ``root``), and the restore goes into a scratch
database and another prefix, so nothing touches the shared development data.
"""

import asyncio
import hashlib
import json
import os
import shutil
import subprocess
import uuid
from collections.abc import Iterator
from datetime import datetime, timedelta
from pathlib import Path

import psycopg
import pytest
from psycopg import sql
from sqlalchemy.engine import make_url

from ygg_api import admin, backup, migrations
from ygg_api.settings import Settings
from ygg_api.storage import Storage

ROOT = Path(__file__).resolve().parents[3]


def _pg17_on_path() -> bool:
    found = shutil.which("pg_dump")
    if found is None:
        return False
    version = subprocess.run([found, "--version"], capture_output=True, text=True, check=False)  # noqa: S603
    return " 17." in version.stdout


@pytest.fixture(scope="session")
def pg_client_dir(tmp_path_factory: pytest.TempPathFactory) -> Path | None:
    """A directory of ``pg_dump``/``pg_restore`` that run in the compose ``postgres`` service,
    or None when PostgreSQL 17's client programs are on PATH already."""
    if _pg17_on_path():
        return None
    container = subprocess.run(  # noqa: S603
        ["docker", "compose", "-f", str(ROOT / "deploy/compose.dev.yml"), "ps", "-q", "postgres"],  # noqa: S607
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    assert container, "the compose postgres service is not running (make dev-up)"
    directory = tmp_path_factory.mktemp("pg-client")
    for name in ("pg_dump", "pg_restore"):
        script = directory / name
        script.write_text(f'#!/bin/sh\nexec docker exec -i -e PGPASSWORD {container} {name} "$@"\n')
        script.chmod(0o755)
    return directory


@pytest.fixture
def pg_client(pg_client_dir: Path | None, monkeypatch: pytest.MonkeyPatch) -> None:
    if pg_client_dir is not None:
        monkeypatch.setenv("PATH", f"{pg_client_dir}{os.pathsep}{os.environ['PATH']}")


@pytest.fixture
def scratch_settings(settings: Settings) -> Iterator[Settings]:
    """Settings on another, freshly migrated database (the restore's target)."""
    name = f"ygg_restore_{uuid.uuid4().hex[:12]}"
    url = make_url(settings.database_url).set(database=name).render_as_string(hide_password=False)
    with psycopg.connect(settings.database_url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    try:
        migrations.upgrade(url)
        yield settings.model_copy(update={"database_url": url})
    finally:
        with psycopg.connect(settings.database_url, autocommit=True) as conn:
            conn.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


def _put(storage: Storage, key: str, body: bytes) -> None:
    storage.client.put_object(Bucket=storage.bucket, Key=key, Body=body)


def _get(storage: Storage, key: str) -> bytes:
    return storage.client.get_object(Bucket=storage.bucket, Key=key)["Body"].read()


def _files(directory: Path) -> set[str]:
    return {p.relative_to(directory).as_posix() for p in directory.rglob("*") if p.is_file()}


async def _add_marker(settings: Settings, email: str) -> None:
    await admin.create_account(settings, email)


def _has_marker(settings: Settings, email: str) -> bool:
    with psycopg.connect(settings.database_url) as conn:
        row = conn.execute("SELECT count(*) FROM users WHERE email = %s", (email,)).fetchone()
    return row == (1,)


@pytest.mark.usefixtures("pg_client")
async def test_backup_leaves_exports_out_and_copies_only_what_changed(
    settings: Settings, storage: Storage, s3_prefix: str, tmp_path: Path
) -> None:
    _put(storage, f"{s3_prefix}p/one/a/1", b"first")
    _put(storage, f"{s3_prefix}p/one/a/2", b"second")
    _put(storage, f"{s3_prefix}exports/x/y/part-0001.zip", b"plaintext archive")
    lines: list[str] = []

    first = await asyncio.to_thread(
        backup.backup, settings, tmp_path, report=lines.append, root=s3_prefix
    )

    assert _files(tmp_path / "objects") == {"p/one/a/1", "p/one/a/2"}
    assert (tmp_path / "objects/p/one/a/1").read_bytes() == b"first"
    manifest = json.loads((tmp_path / "manifest.json").read_text())
    dump = (tmp_path / "database.dump").read_bytes()
    assert dump.startswith(b"PGDMP")
    assert manifest["database"]["sha256"] == hashlib.sha256(dump).hexdigest()
    assert manifest["database"]["revision"] == backup._database_revision(settings)
    assert manifest["objects"] | {"bucket": None} == {
        "directory": "objects",
        "bucket": None,
        "count": 2,
        "bytes": len(b"first") + len(b"second"),
        "excluded_prefixes": ["exports/"],
    }
    assert (first.objects.copied, first.objects.skipped) == (2, 0)
    assert not any("PGPASSWORD" in line or "password" in line.lower() for line in lines)

    # Again: nothing to copy but the changed object; a deleted one stays without --prune.
    _put(storage, f"{s3_prefix}p/one/a/2", b"second, rewritten")
    await storage.delete(f"{s3_prefix}p/one/a/1")
    again = await asyncio.to_thread(
        backup.backup, settings, tmp_path, report=lines.append, root=s3_prefix
    )
    assert (again.objects.copied, again.objects.skipped, again.objects.kept) == (1, 0, 1)
    assert (tmp_path / "objects/p/one/a/2").read_bytes() == b"second, rewritten"
    assert (tmp_path / "objects/p/one/a/1").exists()

    pruned = await asyncio.to_thread(
        backup.backup, settings, tmp_path, prune=True, report=lines.append, root=s3_prefix
    )
    assert (pruned.objects.copied, pruned.objects.skipped, pruned.objects.removed) == (0, 1, 1)
    assert _files(tmp_path / "objects") == {"p/one/a/2"}
    assert json.loads((tmp_path / "manifest.json").read_text())["objects"]["count"] == 1


@pytest.mark.usefixtures("pg_client")
async def test_retention_keeps_the_past_and_then_drops_it(
    settings: Settings,
    scratch_settings: Settings,
    storage: Storage,
    s3_prefix: str,
    tmp_path: Path,
) -> None:
    keeping = settings.model_copy(update={"backup_retention_days": 30})
    lines: list[str] = []

    async def run(with_settings: Settings = keeping) -> backup.BackupResult:
        return await asyncio.to_thread(
            backup.backup,
            with_settings,
            tmp_path,
            prune=True,
            report=lines.append,
            root=s3_prefix,
        )

    def age(days: int) -> None:
        """Make everything the directory holds ``days`` older."""
        for path in [*sorted(tmp_path.glob("history/*/manifest.json")), tmp_path / "manifest.json"]:
            manifest = json.loads(path.read_text())
            taken = datetime.fromisoformat(manifest["created_at"]) - timedelta(days=days)
            path.write_text(json.dumps(manifest | {"created_at": taken.isoformat()}))
            if path.parent != tmp_path:
                path.parent.rename(path.parent.with_name(taken.strftime(backup.HISTORY_NAME)))
        index = json.loads((tmp_path / "objects.json").read_text())
        for entry in index.values():
            if "gone" in entry:
                gone = datetime.fromisoformat(entry["gone"]) - timedelta(days=days)
                entry["gone"] = gone.isoformat()
        (tmp_path / "objects.json").write_text(json.dumps(index))

    async def restored(at: str | None) -> set[str]:
        # Under exports/, which the backups of this prefix leave out.
        target = f"{s3_prefix}exports/{uuid.uuid4().hex}/"
        await asyncio.to_thread(
            backup.restore, scratch_settings, tmp_path, at=at, report=print, root=target
        )
        return {remote.key for remote in backup._list_bucket(storage, target)}

    _put(storage, f"{s3_prefix}p/a/1", b"deleted later")
    _put(storage, f"{s3_prefix}p/a/2", b"kept")
    await _add_marker(settings, "past@example.org")
    await run()
    assert backup.history(tmp_path) == []
    age(1)

    # The object goes: its file stays for the dump that names it, which moves to the history.
    await storage.delete(f"{s3_prefix}p/a/1")
    with psycopg.connect(settings.database_url) as conn:
        conn.execute("DELETE FROM users WHERE email = 'past@example.org'")
    second = await run()
    assert (second.objects.total, second.objects.removed, second.objects.kept) == (2, 0, 1)
    [past] = backup.history(tmp_path)
    assert await restored(None) == {"p/a/2"}
    assert not _has_marker(scratch_settings, "past@example.org")
    assert await restored(past) == {"p/a/1", "p/a/2"}
    assert _has_marker(scratch_settings, "past@example.org")
    with pytest.raises(backup.BackupError, match=past):
        await restored("20200101T000000Z")

    # An object that comes back is no longer counted as gone.
    _put(storage, f"{s3_prefix}p/a/1", b"deleted later")
    await run()
    assert "gone" not in json.loads((tmp_path / "objects.json").read_text())["p/a/1"]
    await storage.delete(f"{s3_prefix}p/a/1")
    age(1)
    await run()

    # Past the period, the file and every dump from before go.
    age(29)
    await run()
    assert (tmp_path / "objects/p/a/1").exists()
    age(2)
    last = await run()
    assert (last.objects.removed, last.objects.kept) == (1, 0)
    assert _files(tmp_path / "objects") == {"p/a/2"}
    assert past not in (left := backup.history(tmp_path))
    assert len(left) == 1

    # Without a period, only the last state is left.
    await run(settings)
    assert backup.history(tmp_path) == []


@pytest.mark.usefixtures("pg_client")
async def test_restore_puts_rows_and_objects_back(
    settings: Settings,
    scratch_settings: Settings,
    storage: Storage,
    s3_prefix: str,
    tmp_path: Path,
) -> None:
    await _add_marker(settings, "restored@example.org")
    _put(storage, f"{s3_prefix}p/two/a/1", b"ciphertext")
    await asyncio.to_thread(backup.backup, settings, tmp_path, report=print, root=s3_prefix)

    target = f"{s3_prefix}restored/"
    # An object storage already holds with the same bytes is skipped.
    _put(storage, f"{target}p/two/a/1", b"ciphertext")
    result = await asyncio.to_thread(
        backup.restore, scratch_settings, tmp_path, report=print, root=target
    )

    assert _has_marker(scratch_settings, "restored@example.org")
    assert (result.uploaded, result.skipped) == (0, 1)
    assert result.revision == backup._database_revision(settings)
    assert _get(storage, f"{target}p/two/a/1") == b"ciphertext"

    await storage.delete(f"{target}p/two/a/1")
    result = await asyncio.to_thread(
        backup.restore, scratch_settings, tmp_path, report=print, root=target
    )
    assert (result.uploaded, result.skipped) == (1, 0)
    assert _get(storage, f"{target}p/two/a/1") == b"ciphertext"
    assert _has_marker(scratch_settings, "restored@example.org")


@pytest.mark.usefixtures("pg_client")
async def test_restore_refuses_a_damaged_backup_or_a_busy_database(
    settings: Settings, scratch_settings: Settings, s3_prefix: str, tmp_path: Path
) -> None:
    with pytest.raises(backup.BackupError, match="no complete backup"):
        await asyncio.to_thread(backup.restore, scratch_settings, tmp_path, root=s3_prefix)

    await asyncio.to_thread(backup.backup, settings, tmp_path, report=print, root=s3_prefix)
    await _add_marker(scratch_settings, "kept@example.org")

    with psycopg.connect(scratch_settings.database_url) as busy:
        busy.execute("SET application_name = 'ygg-api'")
        with pytest.raises(backup.BackupError, match="ygg-api"):
            await asyncio.to_thread(backup.restore, scratch_settings, tmp_path, root=s3_prefix)

    dump = tmp_path / "database.dump"
    dump.write_bytes(dump.read_bytes() + b"tampered")
    with pytest.raises(backup.BackupError, match="SHA-256"):
        await asyncio.to_thread(backup.restore, scratch_settings, tmp_path, root=s3_prefix)

    (tmp_path / "objects/exports").mkdir(parents=True)
    (tmp_path / "objects/exports/archive.zip").write_bytes(b"x")
    manifest = json.loads((tmp_path / "manifest.json").read_text())
    manifest["database"]["sha256"] = hashlib.sha256(dump.read_bytes()).hexdigest()
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    with pytest.raises(backup.BackupError, match="never holds exports/"):
        await asyncio.to_thread(backup.restore, scratch_settings, tmp_path, root=s3_prefix)

    # Nothing was restored: the target database is as it was.
    assert _has_marker(scratch_settings, "kept@example.org")


def test_restore_command_needs_yes(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit, match="--yes"):
        admin.main(["restore", str(tmp_path)])


def test_object_keys_never_leave_the_directory() -> None:
    for key in ("../etc/passwd", "/abs", "p//a", "p/./a", "p/a/", ""):
        with pytest.raises(backup.BackupError):
            backup._safe_path(key)
    assert str(backup._safe_path("p/x/a/y")) == "p/x/a/y"


def test_transfers_fit_the_connection_pool() -> None:
    """Every connection a backup or restore opens at once fits the client's pool, so urllib3
    neither discards connections nor warns about it."""
    from ygg_api import backup, storage

    assert backup.TRANSFERS * backup.PART_THREADS < storage.POOL_CONNECTIONS
