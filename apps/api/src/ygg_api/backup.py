"""``ygg-admin backup`` and ``ygg-admin restore``: an instance's data in one directory.

A backup is a directory (owner decision, 22 October 2026; architecture §17):

- ``database.dump``: ``pg_dump --format=custom`` of the API's database;
- ``objects/``: the bucket's objects, one file per key (``objects/p/{project}/a/{asset}``), **never
  the prefix ``exports/``** (plaintext export archives, architecture §18: no option includes it);
- ``objects.json``: the size and ETag of every object file, so the next backup downloads only
  what changed;
- ``manifest.json``: written last, when everything above is complete: the time, the release, the
  database's migration revision, the object count and bytes, and the dump's SHA-256.

The database is dumped first and the objects copied after it: an object the dump does not
mention is harmless, a row whose object is missing is not. Backing up into the same directory
again is incremental: objects already there with the same size and ETag are skipped, and files
whose objects the bucket no longer holds stay unless ``prune``. Until the new manifest is written,
the directory still holds the previous complete backup (the new dump replaces the old one only
once every object is copied; pruning comes after that).

With ``prune`` and a retention period (``YGG_BACKUP_RETENTION_DAYS``) the directory also holds the
past: each run moves the dump and manifest it replaces to ``history/{time}/``, and a file whose
object is gone from the bucket stays, marked in ``objects.json`` with the time a backup first missed
it. Both are deleted once older than the period, so a deleted patient leaves the backups with the
last dump that names them. ``restore --at {time}`` goes back to one of those states.

``restore`` puts a backup back into the instance the settings name: it checks the manifest, the
dump's checksum and the object files' sizes, refuses while anything else is connected to the
database (stop ``api``, ``worker`` and ``export-worker`` first), replaces the database's ``public``
schema with the dump, migrates it to this release, uploads the objects storage lacks and runs the
export sweep, which ends the exports that were ready when the backup was taken (their archives
are not in it).

The PostgreSQL client programs (``pg_dump``, ``pg_restore``) are found on ``PATH``; the API image
carries version 17's, the bundled server's major version. Passwords reach them in the environment,
never on a command line, and nothing here prints a secret.
"""

import asyncio
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path, PurePosixPath
from typing import IO, Any

import psycopg
from alembic.script import ScriptDirectory
from alembic.util import CommandError
from boto3.s3.transfer import TransferConfig
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from ygg_api import __version__, db, migrations
from ygg_api.exports import sweep as export_sweep
from ygg_api.settings import Settings
from ygg_api.storage import EXPORT_PREFIX, OBJECT_CONTENT_TYPE, Storage

FORMAT = "yggdrasil-backup"
FORMAT_VERSION = 1
MANIFEST = "manifest.json"
DUMP = "database.dump"
OBJECTS = "objects"
INDEX = "objects.json"
HISTORY = "history"
"""Past dumps with their manifests, one directory each, named by `HISTORY_NAME`."""
HISTORY_NAME = "%Y%m%dT%H%M%SZ"
EXCLUDED = (EXPORT_PREFIX,)
"""Key prefixes a backup never holds."""
TRANSFERS = 8
"""Objects copied at a time."""
PART_THREADS = 2
"""Connections one object's transfer uses; with `TRANSFERS`, within `storage.POOL_CONNECTIONS`."""
HASH_BLOCK = 1024 * 1024

type Report = Callable[[str], None]


class BackupError(Exception):
    """A backup or restore that cannot go on; the message says why, without secrets."""


def stderr(line: str) -> None:
    print(line, file=sys.stderr, flush=True)


@dataclass(frozen=True)
class Remote:
    key: str
    size: int
    etag: str


@dataclass(frozen=True)
class ObjectCounts:
    total: int
    bytes: int
    copied: int
    skipped: int
    removed: int
    kept: int
    """Files whose objects the bucket no longer holds, left in place: no ``prune``, or not gone
    for the retention period yet."""


# --- Paths and files ------------------------------------------------------------------------


def _relative(key: str, root: str) -> str:
    return key[len(root) :]


def _excluded(relative: str) -> bool:
    return relative.startswith(EXCLUDED)


def _safe_path(relative: str) -> PurePosixPath:
    """The file path of an object key under ``objects/``; refuses keys that would leave it."""
    path = PurePosixPath(relative)
    if (
        not relative
        or relative.startswith("/")
        or relative.endswith("/")
        or "\x00" in relative
        or any(part in {"", ".", ".."} for part in relative.split("/"))
    ):
        raise BackupError(f"refusing object key {relative!r}: not a plain relative path")
    return path


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        while block := file.read(HASH_BLOCK):
            digest.update(block)
    return digest.hexdigest()


def _md5(path: Path) -> str:
    digest = hashlib.md5(usedforsecurity=False)
    with path.open("rb") as file:
        while block := file.read(HASH_BLOCK):
            digest.update(block)
    return digest.hexdigest()


def _write_json(path: Path, value: object) -> None:
    """Write JSON atomically: a reader sees the old file or the new one, never half of one."""
    with tempfile.NamedTemporaryFile(
        "w", dir=path.parent, prefix=f".{path.name}.", delete=False, encoding="utf-8"
    ) as file:
        json.dump(value, file, indent=2, sort_keys=True)
        file.write("\n")
        file.flush()
        os.fsync(file.fileno())
    os.replace(file.name, path)


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        raise BackupError(f"cannot read {path.name}: {exc}") from exc


def _files_bytes(objects: Path) -> int:
    return sum((objects / key).stat().st_size for key in _local_files(objects))


def _local_files(objects: Path) -> Iterable[str]:
    """The object keys (relative to the root) of every file under ``objects/``."""
    if not objects.is_dir():
        return
    for path in sorted(objects.rglob("*")):
        if path.is_file() and not path.name.startswith(".ygg-partial-"):
            yield path.relative_to(objects).as_posix()


# --- PostgreSQL client programs ------------------------------------------------------------


def _program(name: str) -> str:
    found = shutil.which(name)
    if found is None:
        raise BackupError(
            f"{name} not found on PATH (the API image carries PostgreSQL 17's client programs)"
        )
    return found


def _connection(settings: Settings) -> tuple[str, dict[str, str]]:
    """``--dbname`` without the password, and the environment that carries it."""
    params = conninfo_to_dict(settings.database_dsn)
    password = params.pop("password", None)
    env = {**os.environ}
    if password is not None:
        env["PGPASSWORD"] = str(password)
    return make_conninfo(**{k: str(v) for k, v in params.items()}), env


def _run(
    argv: list[str],
    env: dict[str, str],
    *,
    stdin: IO[bytes] | None = None,
    stdout: IO[bytes] | None = None,
) -> None:
    completed = subprocess.run(  # noqa: S603 - pg_dump and pg_restore found on PATH, fixed arguments
        argv, env=env, stdin=stdin, stdout=stdout, stderr=subprocess.PIPE, check=False
    )
    if completed.returncode != 0:
        # pg_dump and pg_restore name hosts and objects, never the password (it is not on the
        # command line, and libpq does not echo it).
        message = completed.stderr.decode(errors="replace").strip()
        raise BackupError(f"{Path(argv[0]).name} failed ({completed.returncode}): {message}")


def _database_revision(settings: Settings) -> str | None:
    with psycopg.connect(settings.database_dsn) as conn:
        if conn.execute("SELECT to_regclass('alembic_version')").fetchone() == (None,):
            return None
        row = conn.execute("SELECT version_num FROM alembic_version").fetchone()
        return None if row is None else str(row[0])


def _server_version(settings: Settings) -> str:
    with psycopg.connect(settings.database_dsn) as conn:
        row = conn.execute("SHOW server_version").fetchone()
        return "" if row is None else str(row[0])


def dump_database(settings: Settings, target: Path) -> None:
    """``pg_dump --format=custom`` of the database into ``target`` (its stdout, so the program
    may run anywhere that reaches the database)."""
    dbname, env = _connection(settings)
    with target.open("wb") as file:
        _run([_program("pg_dump"), "--format=custom", f"--dbname={dbname}"], env, stdout=file)
        file.flush()
        os.fsync(file.fileno())


def restore_database(settings: Settings, dump: Path) -> None:
    """Replace the database's ``public`` schema with the dump.

    Dropping the schema first (rather than ``pg_restore --clean``, which drops only what the dump
    names) also removes tables a newer release created on the fresh stack the backup goes into,
    so the migration after the restore starts from the backup's own schema.
    """
    with psycopg.connect(settings.database_dsn, autocommit=True) as conn:
        conn.execute("DROP SCHEMA IF EXISTS public CASCADE")
        conn.execute("CREATE SCHEMA public")
    dbname, env = _connection(settings)
    with dump.open("rb") as file:
        _run(
            [
                _program("pg_restore"),
                "--no-owner",
                "--no-privileges",
                "--single-transaction",
                "--exit-on-error",
                f"--dbname={dbname}",
            ],
            env,
            stdin=file,
        )


def other_connections(settings: Settings) -> list[str]:
    """What else is connected to the database: the application names of other client sessions
    (``pg_isready``'s probes excluded)."""
    with psycopg.connect(settings.database_dsn) as conn:
        rows = conn.execute(
            "SELECT coalesce(nullif(application_name, ''), 'unnamed') FROM pg_stat_activity "
            "WHERE datname = current_database() AND pid <> pg_backend_pid() "
            "AND backend_type = 'client backend' AND application_name <> 'pg_isready'"
        ).fetchall()
    return sorted(str(name) for (name,) in rows)


# --- Objects ---------------------------------------------------------------------------------


def _list_bucket(storage: Storage, root: str) -> list[Remote]:
    found: list[Remote] = []
    paginator = storage.client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=storage.bucket, Prefix=root):
        for item in page.get("Contents", []):
            relative = _relative(item["Key"], root)
            if _excluded(relative):
                continue
            found.append(Remote(relative, item["Size"], item["ETag"].strip('"')))
    return found


def _transfer_config() -> TransferConfig:
    return TransferConfig(max_concurrency=PART_THREADS, use_threads=True)


def _copy_down(storage: Storage, root: str, remote: Remote, objects: Path) -> None:
    path = objects / _safe_path(remote.key)
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f".ygg-partial-{path.name}")
    storage.client.download_file(
        storage.bucket, root + remote.key, str(partial), Config=_transfer_config()
    )
    if partial.stat().st_size != remote.size:
        partial.unlink(missing_ok=True)
        raise BackupError(f"{remote.key}: storage sent a different size than it lists")
    os.replace(partial, path)


def _copy_up(storage: Storage, root: str, key: str, path: Path) -> None:
    storage.client.upload_file(
        str(path),
        storage.bucket,
        root + key,
        ExtraArgs={"ContentType": OBJECT_CONTENT_TYPE},
        Config=_transfer_config(),
    )


def _parallel(jobs: list[Callable[[], None]], report: Report, verb: str) -> None:
    if not jobs:
        return
    done = 0
    step = max(1, len(jobs) // 20)
    with ThreadPoolExecutor(TRANSFERS) as pool:
        futures = [pool.submit(job) for job in jobs]
        try:
            for future in futures:
                future.result()
                done += 1
                if done % step == 0 or done == len(jobs):
                    report(f"  {verb} {done}/{len(jobs)}")
        except BaseException:
            for future in futures:
                future.cancel()
            raise


def backup_objects(
    storage: Storage, directory: Path, *, report: Report, root: str = ""
) -> ObjectCounts:
    """Mirror the bucket (under ``root``, without ``exports/``) into ``directory/objects``."""
    objects = directory / OBJECTS
    objects.mkdir(exist_ok=True)
    index_path = directory / INDEX
    index: dict[str, dict[str, Any]] = _read_json(index_path) or {}
    remotes = _list_bucket(storage, root)
    report(f"objects: {len(remotes)} in the bucket (exports/ left out)")
    wanted = {remote.key for remote in remotes}

    to_copy: list[Remote] = []
    for remote in remotes:
        path = objects / _safe_path(remote.key)
        known = index.get(remote.key)
        if known is not None:
            known.pop("gone", None)
        if (
            known is not None
            and known.get("etag") == remote.etag
            and known.get("size") == remote.size
            and path.is_file()
            and path.stat().st_size == remote.size
        ):
            continue
        to_copy.append(remote)

    def copy(remote: Remote) -> Callable[[], None]:
        return lambda: _copy_down(storage, root, remote, objects)

    try:
        _parallel([copy(remote) for remote in to_copy], report, "downloaded")
    finally:
        # What was copied is recorded even if a later object failed, so a retry skips it.
        for remote in to_copy:
            path = objects / remote.key
            if path.is_file() and path.stat().st_size == remote.size:
                index[remote.key] = {"size": remote.size, "etag": remote.etag}
        for key in [key for key in index if not (objects / key).is_file()]:
            del index[key]
        _write_json(index_path, index)

    kept = sum(1 for key in _local_files(objects) if key not in wanted)
    return ObjectCounts(
        total=len(remotes) + kept,
        bytes=_files_bytes(objects),
        copied=len(to_copy),
        skipped=len(remotes) - len(to_copy),
        removed=0,
        kept=kept,
    )


def prune_objects(
    directory: Path, wanted: set[str], *, now: datetime, keep: timedelta | None = None
) -> tuple[int, int]:
    """Delete the object files whose keys are not ``wanted``, or with ``keep`` only those first
    missed longer ago than that, marking the others; returns how many it (deleted, kept)."""
    objects = directory / OBJECTS
    index_path = directory / INDEX
    index: dict[str, dict[str, Any]] = _read_json(index_path) or {}
    removed = kept = 0
    for key in list(_local_files(objects)):
        if key in wanted:
            continue
        if keep is not None:
            entry = index.setdefault(key, {"size": (objects / key).stat().st_size})
            if datetime.fromisoformat(entry.setdefault("gone", now.isoformat())) >= now - keep:
                kept += 1
                continue
        (objects / key).unlink()
        index.pop(key, None)
        removed += 1
    for path in sorted(objects.rglob("*"), reverse=True):
        if path.is_dir() and not any(path.iterdir()):
            path.rmdir()
    _write_json(index_path, index)
    return removed, kept


# --- History ---------------------------------------------------------------------------------


def history(directory: Path) -> list[str]:
    """The past states the directory holds, oldest first (`restore --at`)."""
    return sorted(path.parent.name for path in (directory / HISTORY).glob(f"*/{MANIFEST}"))


def _taken_at(name: str) -> datetime:
    return datetime.strptime(name, HISTORY_NAME).replace(tzinfo=UTC)


def _shelve(directory: Path) -> None:
    """Move the directory's complete backup (its dump and manifest) into the history."""
    manifest = _read_json(directory / MANIFEST)
    if manifest is None or not (directory / DUMP).is_file():
        return
    taken = datetime.fromisoformat(manifest["created_at"]).astimezone(UTC)
    past = directory / HISTORY / taken.strftime(HISTORY_NAME)
    if past.exists():  # The dump beside this manifest is a later run's that did not finish.
        return
    past.mkdir(parents=True)
    os.replace(directory / DUMP, past / DUMP)
    _write_json(past / MANIFEST, manifest)


def _prune_history(directory: Path, cutoff: datetime) -> int:
    """Delete the past dumps taken before ``cutoff``; returns how many."""
    old = [p for p in (directory / HISTORY).glob("[0-9]*Z") if _taken_at(p.name) < cutoff]
    for path in old:
        shutil.rmtree(path)
    return len(old)


# --- Backup ----------------------------------------------------------------------------------


@dataclass(frozen=True)
class BackupResult:
    manifest: dict[str, Any]
    objects: ObjectCounts


def backup(
    settings: Settings,
    directory: Path,
    *,
    prune: bool = False,
    report: Report = stderr,
    root: str = "",
) -> BackupResult:
    """Back the instance up into ``directory`` (created if missing). ``root`` limits the objects
    to the keys under a prefix (tests; ``exports/`` is excluded below it)."""
    days = settings.backup_retention_days
    keep = timedelta(days=days) if prune and days is not None else None
    directory.mkdir(parents=True, exist_ok=True)
    if not os.access(directory, os.W_OK):
        raise BackupError(f"cannot write to {directory}")
    storage = Storage.from_settings(settings)

    started = datetime.now(UTC)
    revision = _database_revision(settings)
    server = _server_version(settings)
    report(f"database: dumping (PostgreSQL {server}, revision {revision})")
    partial = directory / f".{DUMP}.partial"
    dump_database(settings, partial)
    dump_sha256 = _sha256(partial)
    dump_bytes = partial.stat().st_size
    report(f"database: {dump_bytes} bytes")

    counts = backup_objects(storage, directory, report=report, root=root)
    if keep is not None:
        _shelve(directory)
    os.replace(partial, directory / DUMP)
    if prune:
        # Only now: until the new dump is in place, the files are the previous backup's too.
        wanted = {remote.key for remote in _list_bucket(storage, root)}
        removed, kept = prune_objects(directory, wanted, now=started, keep=keep)
        report(f"objects: removed {removed} files whose objects the bucket no longer holds")
        # Without a period nothing past stays: the files its dumps name are gone.
        dropped = _prune_history(directory, started - (keep or timedelta()))
        if keep is not None:
            report(
                f"history: {len(history(directory))} past dumps and {kept} files of deleted "
                f"objects kept for {days} days; removed {dropped} older dumps"
            )
        counts = replace(
            counts,
            removed=removed,
            kept=kept,
            total=counts.total - counts.kept + kept,
            bytes=_files_bytes(directory / OBJECTS),
        )

    manifest: dict[str, Any] = {
        "format": FORMAT,
        "format_version": FORMAT_VERSION,
        "created_at": started.isoformat(),
        "finished_at": datetime.now(UTC).isoformat(),
        "yggdrasil_version": __version__,
        "commit": os.environ.get("YGG_COMMIT") or None,
        "database": {
            "file": DUMP,
            "revision": revision,
            "server_version": server,
            "bytes": dump_bytes,
            "sha256": dump_sha256,
        },
        "objects": {
            "directory": OBJECTS,
            "bucket": storage.bucket,
            "count": counts.total,
            "bytes": counts.bytes,
            "excluded_prefixes": list(EXCLUDED),
        },
    }
    _write_json(directory / MANIFEST, manifest)
    return BackupResult(manifest, counts)


# --- Restore ---------------------------------------------------------------------------------


@dataclass(frozen=True)
class RestoreResult:
    revision: str | None
    uploaded: int
    skipped: int
    sweep: dict[str, int]


def read_manifest(directory: Path) -> dict[str, Any]:
    manifest = _read_json(directory / MANIFEST)
    if not isinstance(manifest, dict) or manifest.get("format") != FORMAT:
        raise BackupError(
            f"{directory} holds no complete backup ({MANIFEST} is missing or not a backup's: "
            "`ygg-admin backup` writes it last)"
        )
    if manifest.get("format_version") != FORMAT_VERSION:
        raise BackupError(
            f"backup format {manifest.get('format_version')} is not {FORMAT_VERSION}: restore it "
            "with the release that wrote it"
        )
    return manifest


def verify(directory: Path, manifest: dict[str, Any], dump: Path) -> list[str]:
    """Check the dump's checksum and the object files against the backup's record; returns the
    object keys to restore: those the bucket held when the dump was taken."""
    database = manifest["database"]
    taken = datetime.fromisoformat(manifest["created_at"])
    if not dump.is_file():
        raise BackupError(f"{DUMP} is missing")
    if _sha256(dump) != database["sha256"]:
        raise BackupError(f"{DUMP} does not match the SHA-256 in {MANIFEST}: the backup is damaged")
    revision = database.get("revision")
    if revision is not None:
        try:
            known = ScriptDirectory.from_config(migrations.config()).get_revision(revision)
        except CommandError:
            known = None
        if known is None:
            raise BackupError(
                f"the backup's database is at revision {revision}, which this release does not "
                "know: restore it with the release that wrote it, or a newer one"
            )
    objects = directory / OBJECTS
    index: dict[str, dict[str, Any]] = _read_json(directory / INDEX) or {}
    keys = []
    for key in _local_files(objects):
        _safe_path(key)
        if _excluded(key):
            raise BackupError(f"objects/{key}: a backup never holds {EXPORT_PREFIX}")
        gone = index.get(key, {}).get("gone")
        if gone is not None and datetime.fromisoformat(gone) <= taken:
            continue
        known_size = index.get(key, {}).get("size")
        if known_size is not None and (objects / key).stat().st_size != known_size:
            raise BackupError(f"objects/{key} is not the size the backup recorded")
        keys.append(key)
    return keys


def restore_objects(
    storage: Storage, directory: Path, keys: list[str], *, report: Report, root: str = ""
) -> tuple[int, int]:
    """Upload the object files storage does not already hold; returns (uploaded, skipped)."""
    objects = directory / OBJECTS
    present = {remote.key: remote for remote in _list_bucket(storage, root)}
    index: dict[str, dict[str, Any]] = _read_json(directory / INDEX) or {}

    def identical(key: str) -> bool:
        remote = present.get(key)
        path = objects / key
        if remote is None or remote.size != path.stat().st_size:
            return False
        if index.get(key, {}).get("etag") == remote.etag:
            return True
        return "-" not in remote.etag and _md5(path) == remote.etag

    to_upload = [key for key in keys if not identical(key)]
    report(f"objects: {len(keys)} in the backup, {len(keys) - len(to_upload)} already stored")

    def upload(key: str) -> Callable[[], None]:
        return lambda: _copy_up(storage, root, key, objects / key)

    _parallel([upload(key) for key in to_upload], report, "uploaded")
    return len(to_upload), len(keys) - len(to_upload)


async def _sweep(settings: Settings) -> dict[str, int]:
    async with db.open_database(settings) as pool:
        engine = db.create_engine(pool)
        try:
            async with db.create_sessionmaker(engine)() as session:
                return await export_sweep.sweep(session, Storage.from_settings(settings), settings)
        finally:
            await engine.dispose()


def restore(
    settings: Settings,
    directory: Path,
    *,
    at: str | None = None,
    report: Report = stderr,
    root: str = "",
) -> RestoreResult:
    """Restore a backup into the database and bucket the settings name (see the module); ``at``
    names a past state of the directory's `history`."""
    if at is not None and at not in (held := history(directory)):
        raise BackupError(f"no past state {at!r}; the directory holds: {', '.join(held) or 'none'}")
    source = directory if at is None else directory / HISTORY / at
    manifest = read_manifest(source)
    report(
        f"backup of {manifest['created_at']} (Yggdrasil {manifest['yggdrasil_version']}, "
        f"revision {manifest['database'].get('revision')})"
    )
    keys = verify(directory, manifest, source / DUMP)
    report(f"verified: {DUMP} checksum, {len(keys)} object files")
    storage = Storage.from_settings(settings)
    if not asyncio.run(storage.bucket_exists()):
        raise BackupError(
            f"the bucket {storage.bucket!r} does not exist: start the stack once "
            "(`docker compose … up -d --wait`, whose migrate service creates it on an empty "
            "database), stop api, worker and export-worker, then restore"
        )
    others = other_connections(settings)
    if others:
        raise BackupError(
            f"{len(others)} other sessions are connected to the database ({', '.join(others)}): "
            "stop api, worker and export-worker first "
            "(`docker compose … stop api worker export-worker`)"
        )

    report("database: restoring")
    restore_database(settings, source / DUMP)
    migrations.upgrade(settings.database_dsn)
    revision = _database_revision(settings)
    report(f"database: restored, at revision {revision}")
    uploaded, skipped = restore_objects(storage, directory, keys, report=report, root=root)
    report("exports: ending those whose archives the backup leaves out")
    swept = asyncio.run(_sweep(settings))
    return RestoreResult(revision, uploaded, skipped, swept)
