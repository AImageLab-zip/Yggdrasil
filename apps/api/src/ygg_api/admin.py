"""``ygg-admin``: operator commands."""

import argparse
import asyncio
import logging
import sys
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path

from pydantic import ValidationError
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

# Every model, so the commands' writes resolve their foreign keys (sweep-exports writes exports,
# whose rows reference processors) as they do in the app and the worker.
import ygg_api.annotations.models
import ygg_api.data.models
import ygg_api.instance.models
import ygg_api.processors.models  # noqa: F401
from ygg_api import audit, backup, db, jobs, migrations
from ygg_api.auth import second_step
from ygg_api.auth.keys import reset_identity, restore_keys
from ygg_api.auth.models import AccountTier, User
from ygg_api.auth.users import get_or_create_user, normalize_email
from ygg_api.errors import ProblemError
from ygg_api.exports import sweep as export_sweep
from ygg_api.garage import GarageAdmin
from ygg_api.instance import actions, maintenance, unused_accounts
from ygg_api.logs import configure_logging
from ygg_api.projects import policy
from ygg_api.projects.models import Encryption, Project
from ygg_api.projects.routes import CreateProject, create_shell
from ygg_api.settings import (
    ACCOUNT_RETENTION_MIN,
    ACCOUNT_WARNING_DAYS,
    Settings,
    get_settings,
)
from ygg_api.storage import Storage

logger = logging.getLogger("ygg_api.admin")


def _migrate(settings: Settings, _: argparse.Namespace) -> None:
    migrations.upgrade(settings.database_dsn)
    logger.info("Database at the latest migration")


async def stored_objects(settings: Settings) -> int:
    """How many assets the database lists as stored (complete, not purged); 0 before the first
    migration."""

    async def run(session: AsyncSession) -> int:
        if await session.scalar(text("SELECT to_regclass('assets')")) is None:
            return 0
        count = await session.scalar(
            text("SELECT count(*) FROM assets WHERE state = 'complete' AND purged_at IS NULL")
        )
        return int(count or 0)

    return await _in_session(settings, run)


def _storage_bootstrap(settings: Settings, args: argparse.Namespace) -> None:
    if settings.garage_admin_url is not None and settings.garage_admin_token is not None:
        GarageAdmin(
            settings.garage_admin_url, settings.garage_admin_token.get_secret_value()
        ).provision(
            access_key_id=settings.s3_access_key_id,
            secret_access_key=settings.s3_secret_access_key.get_secret_value(),
            bucket=settings.s3_bucket,
        )
        logger.info(
            "Garage key and bucket provisioned",
            extra={"bucket": settings.s3_bucket, "access_key_id": settings.s3_access_key_id},
        )
    storage = Storage.from_settings(settings)
    if not asyncio.run(storage.bucket_exists()):
        # A missing bucket next to a database that lists stored objects is the wrong storage,
        # not a new instance: most likely an instance that ran on Garage upgraded without
        # deploy/compose.garage.yml, now on an empty RustFS (architecture §8). Creating the
        # bucket would start it with every image missing.
        stored = asyncio.run(stored_objects(settings))
        if stored and not args.new_bucket:
            sys.exit(
                f"ygg-admin: storage-bootstrap: the bucket {settings.s3_bucket!r} does not exist "
                f"at {settings.s3_endpoint_url}, but the database lists {stored} stored "
                "objects. Is this the right storage? An instance that ran on Garage keeps it "
                "with deploy/compose.garage.yml (install guide, Upgrades). To start an empty "
                "bucket anyway (those objects are lost), run `ygg-admin storage-bootstrap "
                "--new-bucket`."
            )
        asyncio.run(storage.create_bucket())
        logger.info("Bucket created", extra={"bucket": settings.s3_bucket})
    asyncio.run(storage.bootstrap(settings.web_origins, settings.export_build_timeout_hours))
    logger.info(
        "Bucket configured",
        extra={"bucket": settings.s3_bucket, "web_origins": settings.web_origins},
    )


def _sweep_exports(settings: Settings, _: argparse.Namespace) -> None:
    async def run(session: AsyncSession) -> dict[str, int]:
        return await export_sweep.sweep(session, Storage.from_settings(settings), settings)

    counts = asyncio.run(_in_session(settings, run))
    logger.info("Export sweep", extra=counts)
    print(" ".join(f"{name}={count}" for name, count in counts.items()))


async def record_backup(settings: Settings) -> None:
    """Records a completed backup in the instance chain, for the console's health page."""

    async def run(session: AsyncSession) -> None:
        await audit.append(session, audit.AuditAction.INSTANCE_BACKUP, actor_id=None, instance=True)
        await session.commit()

    await _in_session(settings, run)


def _backup(settings: Settings, args: argparse.Namespace) -> None:
    try:
        result = backup.backup(settings, args.directory, prune=args.prune)
    except (backup.BackupError, OSError) as exc:
        sys.exit(f"ygg-admin: backup: {exc}")
    try:
        asyncio.run(record_backup(settings))
    except Exception:  # The backup is complete; only the console's "last backup" misses it.
        logger.warning("Could not record the backup in the instance chain", exc_info=True)
    database, objects = result.manifest["database"], result.objects
    lines = [
        f"backup complete in {args.directory}",
        f"  database  {database['bytes']} bytes, revision {database['revision']}",
        f"  objects   {objects.total} ({objects.bytes} bytes): {objects.copied} copied, "
        f"{objects.skipped} unchanged"
        + (f", {objects.removed} removed" if args.prune else "")
        + (
            f", {objects.kept} kept that the bucket no longer holds"
            + ("" if args.prune else " (--prune removes them)")
            if objects.kept
            else ""
        ),
        "  left out  exports/ (export archives); copy deploy/.env and deploy/secrets/ yourself",
    ]
    print("\n".join(lines))


def _restore(settings: Settings, args: argparse.Namespace) -> None:
    if not args.yes:
        sys.exit(
            "ygg-admin: restore replaces this instance's database and adds the backup's objects "
            "to its bucket. Stop api, worker and export-worker, then run it again with --yes."
        )
    try:
        result = backup.restore(settings, args.directory, at=args.at)
    except (backup.BackupError, OSError) as exc:
        sys.exit(f"ygg-admin: restore: {exc}")
    print(
        "\n".join(
            [
                f"restore complete from {args.directory}",
                f"  database  at revision {result.revision}",
                f"  objects   {result.uploaded} uploaded, {result.skipped} already stored",
                "  exports   " + " ".join(f"{k}={v}" for k, v in result.sweep.items()),
                "Start the stack again (docker compose … up -d --wait).",
            ]
        )
    )


def worker_alive(settings: Settings) -> bool:
    """Whether this container's job worker had its heartbeats in the database within the last
    minute: it touches the file while it finds them there (``jobs.Watchdog``)."""
    file = settings.worker_alive_file
    if file is None:
        raise SystemExit("ygg-admin: check-worker: YGG_WORKER_ALIVE_FILE is not set")
    try:
        return time.time() - file.stat().st_mtime < jobs.GRACE_SECONDS
    except FileNotFoundError:
        return False


def _check_worker(settings: Settings, _: argparse.Namespace) -> None:
    if not worker_alive(settings):
        sys.exit("ygg-admin: the job worker had no heartbeat in the last minute")


async def _in_session[T](settings: Settings, run: Callable[[AsyncSession], Awaitable[T]]) -> T:
    async with db.open_database(settings) as pool:
        engine = db.create_engine(pool)
        try:
            async with db.create_sessionmaker(engine)() as session:
                return await run(session)
        finally:
            await engine.dispose()


def _unused_accounts(settings: Settings, args: argparse.Namespace) -> None:
    days = args.days or settings.account_retention_days
    if days is None:
        sys.exit("ygg-admin: set YGG_ACCOUNT_RETENTION_DAYS, or give --days")
    if days < ACCOUNT_RETENTION_MIN:
        sys.exit(f"ygg-admin: at least {ACCOUNT_RETENTION_MIN} days")
    now = datetime.now(UTC)

    async def run(session: AsyncSession) -> list[unused_accounts.Unused]:
        await session.execute(text("SET TRANSACTION READ ONLY"))
        return await unused_accounts.listed(session, settings, days, now)

    for line in unused_report(asyncio.run(_in_session(settings, run)), settings, days, now):
        print(line)


def unused_report(
    accounts: list[unused_accounts.Unused], settings: Settings, days: int, now: datetime
) -> list[str]:
    """What `ygg-admin unused-accounts` prints."""
    applied = settings.account_retention_apply and settings.account_retention_days == days
    lines = [
        f"Unused accounts after {days} days, emailed {ACCOUNT_WARNING_DAYS} days before.",
        "The daily sweep emails and deletes them."
        if applied
        else "List only: nobody is emailed and nothing is deleted.",
    ]
    due = [a for a in accounts if not a.kept]
    groups = (
        ("To delete now", [a for a in due if a.warned_at and a.delete_from <= now]),
        ("Emailed already", [a for a in due if a.warned_at and a.delete_from > now]),
        ("To email now", [a for a in due if a.warned_at is None]),
        ("Cannot be removed", [a for a in accounts if a.kept]),
    )
    for title, group in groups:
        lines += ["", f"{title}: {len(group)}"]
        lines += [
            f"  {a.email}  {a.tier}  last used {a.last_used:%Y-%m-%d}"
            + (f"  emailed {a.warned_at:%Y-%m-%d}" if a.warned_at else "")
            + (
                f"  cannot be removed: {'; '.join(a.kept)}"
                if a.kept
                else ""
                if a.delete_from <= now
                else f"  deleted after {a.delete_from:%Y-%m-%d}"
            )
            for a in group
        ]
    return lines


def _delete_account(settings: Settings, args: argparse.Namespace) -> None:
    async def run(session: AsyncSession) -> unused_accounts.Requested:
        return await unused_accounts.delete_requested(session, settings, args.email, apply=args.yes)

    try:
        done = asyncio.run(_in_session(settings, run))
    except ProblemError as exc:
        sys.exit(f"ygg-admin: {exc.slug}: {exc.detail}")
    print("\n".join(deletion_report(args.email, done, applied=args.yes)))


def deletion_report(email: str, done: unused_accounts.Requested, *, applied: bool) -> list[str]:
    """What `ygg-admin delete-account` prints."""
    records = ", ".join(f"{count} in {table}" for table, count in done.named_by.items())
    return [
        f"{'Deleted' if applied else 'Would delete'}: {email} ({done.tier}), "
        f"last used {done.last_used:%Y-%m-%d}",
        *(f"  leaves {project}" for project in done.projects),
        f"  the row stays, emptied and nameless: records name it ({records})"
        if done.nameless
        else "  the row goes: no record names it",
        "  what remains: annotations and history without the name and, in the signed member list "
        "of each project they were in, the address they were invited with",
        "No email was sent: answer the person yourself."
        if applied
        else "Nothing was changed. Add --yes to delete it; no email is sent, so answer the person "
        "yourself.",
    ]


async def create_account(
    settings: Settings, email: str, *, superadmin: bool = False, demo: bool = False
) -> None:
    """Create the account if needed and, with ``superadmin``, promote it (idempotent).

    It never demotes: ``create-user`` on an existing superadmin leaves it one. With ``demo``, a
    new account is a demo account (``users.tier = demo``, as the public sign-up makes them, for
    trying demo projects in development); an existing account keeps its tier, and one that is
    not a demo account is refused (409 `not-a-demo-account`) rather than demoted.
    """

    async def run(session: AsyncSession) -> str:
        if demo:
            existing = await session.scalar(
                select(User).where(User.email == normalize_email(email))
            )
            if existing is not None and (
                existing.tier != AccountTier.DEMO or existing.is_superadmin
            ):
                raise ProblemError(
                    409, "not-a-demo-account", f"{email} exists and is not a demo account."
                )
        user = await get_or_create_user(session, email)
        if demo:
            user.tier = AccountTier.DEMO
        user.is_superadmin = user.is_superadmin or superadmin
        await session.commit()
        return str(user.id)

    user_id = await _in_session(settings, run)
    logger.info("Superadmin ready" if superadmin else "User ready", extra={"user_id": user_id})


async def create_project(settings: Settings, body: CreateProject) -> str:
    """Create a project for its first admin, as a superadmin would in the console."""

    async def run(session: AsyncSession) -> str:
        project = await create_shell(session, settings, body, actor_id=None)
        await session.commit()
        return str(project.id)

    project_id = await _in_session(settings, run)
    logger.info("Project created", extra={"project_id": project_id})
    return project_id


async def set_encryption(settings: Settings, slug: str, encryption: Encryption) -> None:
    """Change the encryption chosen for a project that has no key yet: one created before the
    choice was a superadmin's, which became server-encrypted, or a wrong choice. Its first admin's
    app then sets it up that way."""

    async def run(session: AsyncSession) -> str:
        project = await session.scalar(
            select(Project).where(Project.slug == slug).with_for_update()
        )
        if project is None:
            raise ProblemError(404, "not-found", f"No project {slug}.")
        if project.epoch > 0 or policy.is_open(project):
            raise ProblemError(
                409, "project-keyed", "The project has its key: its encryption never changes."
            )
        project.encryption = encryption
        await audit.append(
            session,
            audit.AuditAction.PROJECT_ENCRYPTION,
            actor_id=None,
            object_id=project.id,
            project_id=project.id,
            instance=True,
            note=encryption.value,
        )
        await session.commit()
        return str(project.id)

    project_id = await _in_session(settings, run)
    logger.info("Encryption chosen", extra={"project_id": project_id})


async def confirm_admin(settings: Settings, slug: str, email: str) -> None:
    """Let back in an admin of a server-encrypted project who started over, after making sure it
    was them: what a superadmin does in the console, for a superadmin no other can confirm."""

    async def run(session: AsyncSession) -> str:
        project = await session.scalar(
            select(Project).where(Project.slug == slug).with_for_update()
        )
        user = await session.scalar(
            select(User).where(User.email == normalize_email(email)).with_for_update()
        )
        if project is None or user is None:
            raise ProblemError(404, "not-found", f"No project {slug} or no account {email}.")
        await actions.confirm_member(
            session, settings, project, user, key_generation=None, actor_id=None
        )
        await session.commit()
        return str(user.id)

    user_id = await _in_session(settings, run)
    logger.info("Admin let back in", extra={"user_id": user_id})


async def reset_account_identity(settings: Settings, email: str, *, force: bool = False) -> None:
    """Clear an account's identity keys (``reset_identity``), as a superadmin does after
    verifying the person out of band; with ``force``, even from the only admin of a project,
    which is then left without one."""

    async def run(session: AsyncSession) -> str:
        user = await session.scalar(select(User).where(User.email == normalize_email(email)))
        if user is None:
            raise ProblemError(404, "not-found", f"No account {email}.")
        await reset_identity(session, user, actor_id=None, force=force)
        await session.commit()
        return str(user.id)

    user_id = await _in_session(settings, run)
    logger.info("Identity reset", extra={"user_id": user_id})


async def reset_account_second_step(settings: Settings, email: str) -> None:
    """Take an account's second sign-in step away (``second_step.reset``): for a superadmin who
    lost their authenticator app and recovery codes, whom nobody in the Console can help.
    Audited and emailed."""

    async def run(session: AsyncSession) -> str:
        user = await session.scalar(
            select(User).where(User.email == normalize_email(email)).with_for_update()
        )
        if user is None:
            raise ProblemError(404, "not-found", f"No account {email}.")
        await second_step.reset(session, user, actor_id=None)
        await session.commit()
        return str(user.id)

    user_id = await _in_session(settings, run)
    logger.info("Second sign-in step reset", extra={"user_id": user_id})


async def restore_account_keys(settings: Settings, email: str) -> None:
    """Put back the keys an account's last change replaced (``restore_keys``), for a person who
    removed a way to unlock by mistake (a device). Audited."""

    async def run(session: AsyncSession) -> str:
        user = await session.scalar(
            select(User).where(User.email == normalize_email(email)).with_for_update()
        )
        if user is None:
            raise ProblemError(404, "not-found", f"No account {email}.")
        await restore_keys(session, user, actor_id=None)
        await session.commit()
        return str(user.id)

    user_id = await _in_session(settings, run)
    logger.info("Keys restored", extra={"user_id": user_id})


def _create_user(settings: Settings, args: argparse.Namespace) -> None:
    try:
        asyncio.run(create_account(settings, args.email, demo=args.demo))
    except ProblemError as exc:
        sys.exit(f"ygg-admin: {exc.slug}: {exc.detail}")


def _create_superadmin(settings: Settings, args: argparse.Namespace) -> None:
    asyncio.run(create_account(settings, args.email, superadmin=True))


def _create_project(settings: Settings, args: argparse.Namespace) -> None:
    try:
        body = CreateProject(
            slug=args.slug,
            title=args.title,
            admin_email=args.admin_email,
            encryption=args.encryption,
        )
        print(asyncio.run(create_project(settings, body)))
    except ValidationError as exc:
        sys.exit(f"ygg-admin: {exc}")
    except ProblemError as exc:
        sys.exit(f"ygg-admin: {exc.slug}: {exc.detail}")


def _set_encryption(settings: Settings, args: argparse.Namespace) -> None:
    try:
        asyncio.run(set_encryption(settings, args.slug, Encryption(args.encryption)))
    except ProblemError as exc:
        sys.exit(f"ygg-admin: {exc.slug}: {exc.detail}")


def _confirm_admin(settings: Settings, args: argparse.Namespace) -> None:
    try:
        asyncio.run(confirm_admin(settings, args.slug, args.email))
    except ProblemError as exc:
        sys.exit(f"ygg-admin: {exc.slug}: {exc.detail}")


def _reset_identity(settings: Settings, args: argparse.Namespace) -> None:
    try:
        asyncio.run(reset_account_identity(settings, args.email, force=args.force))
    except ProblemError as exc:
        sys.exit(f"ygg-admin: {exc.slug}: {exc.detail}")


def _reset_second_step(settings: Settings, args: argparse.Namespace) -> None:
    try:
        asyncio.run(reset_account_second_step(settings, args.email))
    except ProblemError as exc:
        sys.exit(f"ygg-admin: {exc.slug}: {exc.detail}")


def _restore_keys(settings: Settings, args: argparse.Namespace) -> None:
    try:
        asyncio.run(restore_account_keys(settings, args.email))
    except ProblemError as exc:
        sys.exit(f"ygg-admin: {exc.slug}: {exc.detail}")


async def maintenance_command(
    settings: Settings, args: argparse.Namespace
) -> maintenance.MaintenanceRecord:
    """Run one `ygg-admin maintenance …` subcommand and return the window it acted on.

    Schedule and cancel are audited without an actor (the deploy, not a person); begin and
    finish are not audited (`instance.maintenance.begin`)."""

    async def run(session: AsyncSession) -> maintenance.MaintenanceRecord:
        match args.action:
            case "schedule":
                starts_at = args.at or datetime.now(UTC) + timedelta(minutes=args.lead)
                window = await maintenance.schedule(
                    session,
                    starts_at=starts_at,
                    duration_minutes=args.duration,
                    reason=args.reason,
                    note=args.note,
                    actor_id=None,
                    replace=args.replace,
                )
            case "show":
                window = await maintenance.get(session, args.id)
            case "begin":
                window = await maintenance.begin(session, args.id)
            case "finish":
                window = await maintenance.finish(session, args.id, failed=args.failed)
            case "cancel":
                window = await maintenance.cancel(session, args.id, actor_id=None)
            case _:
                raise ValueError(f"Unknown maintenance action {args.action}")
        record = maintenance.MaintenanceRecord.of(window)
        await session.commit()
        return record

    return await _in_session(settings, run)


def _maintenance(settings: Settings, args: argparse.Namespace) -> None:
    try:
        record = asyncio.run(maintenance_command(settings, args))
    except ProblemError as exc:
        sys.exit(f"ygg-admin: maintenance {args.action}: {exc.slug}: {exc.detail}")
    print(record.model_dump_json())


def _instant(value: str) -> datetime:
    try:
        moment = datetime.fromisoformat(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"not an ISO 8601 time: {value!r}") from exc
    if moment.tzinfo is None:
        raise argparse.ArgumentTypeError(f"{value!r} needs a time zone offset (Z, +01:00, …)")
    return moment


def _email(value: str) -> str:
    try:
        return normalize_email(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc


def _add_maintenance(commands: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    command = commands.add_parser(
        "maintenance",
        help="Schedule and report maintenance windows (a deploy), which the web app announces "
        "to every user. Each subcommand prints the window as one JSON object.",
    )
    command.set_defaults(run=_maintenance)
    actions = command.add_subparsers(dest="action", required=True, metavar="ACTION")
    schedule = actions.add_parser(
        "schedule",
        help="Schedule a window (refused while one is scheduled or in progress, unless --replace).",
    )
    when = schedule.add_mutually_exclusive_group()
    when.add_argument(
        "--in",
        dest="lead",
        type=int,
        default=maintenance.DEFAULT_LEAD_MINUTES,
        metavar="MINUTES",
        help=f"Start this many minutes from now (default {maintenance.DEFAULT_LEAD_MINUTES}).",
    )
    when.add_argument(
        "--at", type=_instant, metavar="ISO8601", help="Start at this time (with an offset)."
    )
    schedule.add_argument(
        "--duration",
        type=int,
        default=maintenance.DEFAULT_DURATION_MINUTES,
        metavar="MINUTES",
        help=f"Expected length, 1 to 240 minutes (default {maintenance.DEFAULT_DURATION_MINUTES}).",
    )
    schedule.add_argument(
        "--reason",
        default="",
        help=f"For operators (never shown to users), up to {maintenance.MAX_REASON} chars.",
    )
    schedule.add_argument(
        "--note",
        default="",
        help=f"Shown to every user in the banner, up to {maintenance.MAX_NOTE} chars "
        "(as in the Console).",
    )
    schedule.add_argument(
        "--replace",
        action="store_true",
        help="Cancel the open window first, if it is still scheduled (never one in progress).",
    )
    for name, help_text in (
        ("show", "Print a window."),
        ("begin", "Mark a scheduled window in progress (the deploy is taking the site down)."),
        ("finish", "Mark an open window done (or failed)."),
        ("cancel", "Cancel a scheduled window."),
    ):
        action = actions.add_parser(name, help=help_text)
        action.add_argument("id", type=uuid.UUID)
        if name == "finish":
            action.add_argument("--failed", action="store_true", help="The maintenance failed.")


def parser() -> argparse.ArgumentParser:
    """The command line's parser."""
    parser = argparse.ArgumentParser(prog="ygg-admin", description="Yggdrasil operator commands.")
    commands = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")
    commands.add_parser(
        "migrate", help="Upgrade the database schema to the latest migration."
    ).set_defaults(run=_migrate)
    bootstrap = commands.add_parser(
        "storage-bootstrap",
        help="Create the bucket if it is missing (S3 CreateBucket; with YGG_GARAGE_ADMIN_URL, "
        "first create it and import the S3 key on that Garage server through its admin API), "
        "then set its CORS rules (from the web-origins setting) and lifecycle rules (abort "
        "incomplete multipart uploads; for the exports/ prefix also expire archives). Refuses "
        "to create a bucket while the database lists stored objects.",
    )
    bootstrap.add_argument(
        "--new-bucket",
        action="store_true",
        help="Create the missing bucket even though the database lists stored objects (they "
        "are lost).",
    )
    bootstrap.set_defaults(run=_storage_bootstrap)
    commands.add_parser(
        "check-worker",
        help="Exit with an error unless this container's job worker had a heartbeat in the last "
        "minute (its health check).",
    ).set_defaults(run=_check_worker)

    commands.add_parser(
        "sweep-exports",
        help="Run the export sweep now, as the worker does every 15 minutes: expire, fail and "
        "purge exports, and after a restore from a backup (which leaves exports/ out) end the "
        "ready exports whose archives storage no longer holds. Prints what it did.",
    ).set_defaults(run=_sweep_exports)

    unused = commands.add_parser(
        "unused-accounts",
        help="List the accounts that the daily sweep would email or delete for not being used "
        "(YGG_ACCOUNT_RETENTION_DAYS), and when. Changes nothing.",
    )
    unused.add_argument(
        "--days", type=int, help="Another period than the setting's, to see who it would concern."
    )
    unused.set_defaults(run=_unused_accounts)

    deletion = commands.add_parser(
        "delete-account",
        help="Delete the account of a person who asked for it, also a used one and a member of "
        "projects: the row goes, or stays nameless when records name it. Refused for a "
        "superadmin, a project's only admin, and a member of an end-to-end encrypted project, "
        "whose admin removes them first. Audited; nobody is emailed.",
    )
    deletion.add_argument("email", type=_email)
    deletion.add_argument(
        "--yes", action="store_true", help="Do it; without this, only print what would happen."
    )
    deletion.set_defaults(run=_delete_account)

    backup_command = commands.add_parser(
        "backup",
        help="Back the instance up into a directory: the database (pg_dump), then the bucket's "
        "objects except exports/ (export archives, never backed up), and a manifest. Again "
        "into the same directory, it copies only what changed. deploy/.env and deploy/secrets/ "
        "are not in it: copy them yourself.",
    )
    backup_command.add_argument("directory", type=Path)
    backup_command.add_argument(
        "--prune",
        action="store_true",
        help="Delete the files of objects the bucket no longer holds (kept by default). With "
        "YGG_BACKUP_RETENTION_DAYS set, they and the dumps of earlier runs are kept that many "
        "days first.",
    )
    backup_command.set_defaults(run=_backup)

    restore_command = commands.add_parser(
        "restore",
        help="Restore a backup made by `ygg-admin backup`: checks it, replaces the database "
        "with its dump and migrates it, uploads the objects the bucket lacks, then runs the "
        "export sweep. Stop api, worker and export-worker first; it refuses while anything "
        "else is connected to the database.",
    )
    restore_command.add_argument("directory", type=Path)
    restore_command.add_argument(
        "--at",
        metavar="TIME",
        help="Go back to a past state, by its name under history/ (for example 20270115T213000Z), "
        "instead of the last backup.",
    )
    restore_command.add_argument(
        "--yes",
        action="store_true",
        help="Confirm that this instance's database is to be replaced.",
    )
    restore_command.set_defaults(run=_restore)

    user = commands.add_parser(
        "create-user",
        help="Create an account that signs in with an email code (for development and tests; "
        "invitations create accounts in normal use).",
    )
    user.add_argument("email", type=_email)
    user.add_argument(
        "--demo",
        action="store_true",
        help="Make a new account a demo account, as the public sign-up does (it visits demo "
        "projects only); an existing account that is not one is refused.",
    )
    user.set_defaults(run=_create_user)

    superadmin = commands.add_parser(
        "create-superadmin",
        help="Create an account (or take an existing one) and make it a superadmin. It signs "
        "in with an email code, and sets up an authenticator app once signed in.",
    )
    superadmin.add_argument("email", type=_email)
    superadmin.set_defaults(run=_create_superadmin)

    project = commands.add_parser(
        "create-project",
        help="Create a project and make an account its first admin, who sets it up in the web "
        "app (as a superadmin does in the console). Prints the project ID.",
    )
    project.add_argument("--slug", required=True)
    project.add_argument("--title", required=True)
    project.add_argument("--admin-email", required=True, type=_email)
    project.add_argument(
        "--encryption",
        choices=[each.value for each in Encryption],
        default=Encryption.SERVER.value,
        help="Who holds the project's key, for good: this server, so that nobody in the project "
        "ever waits for another person and its operator can read the data (server, the default), "
        "or only its members' devices (e2e).",
    )
    project.set_defaults(run=_create_project)

    encryption = commands.add_parser(
        "set-encryption",
        help="Change the encryption chosen for a project that has no key yet.",
    )
    encryption.add_argument("slug")
    encryption.add_argument("encryption", choices=[each.value for each in Encryption])
    encryption.set_defaults(run=_set_encryption)

    confirm = commands.add_parser(
        "confirm-admin",
        help="Let an admin of a server-encrypted project who started over back in, once you made "
        "sure it was them (what a superadmin does in the console, project, Members).",
    )
    confirm.add_argument("slug")
    confirm.add_argument("email", type=_email)
    confirm.set_defaults(run=_confirm_admin)

    reset = commands.add_parser(
        "reset-identity",
        help="Clear an account's identity keys after verifying the person out of band. Their "
        "server-encrypted projects open again as they sign in; end-to-end encrypted ones wait "
        "until an admin compares safety codes with them and shares the key again. Every project "
        "is a first contact again for them.",
    )
    reset.add_argument("email", type=_email)
    reset.add_argument(
        "--force",
        action="store_true",
        help="Reset even the only admin of a project, whose keys are truly lost: the project is "
        "then left without an admin for good (refused otherwise).",
    )
    reset.set_defaults(run=_reset_identity)

    second = commands.add_parser(
        "reset-second-step",
        help="Take an account's second sign-in step away: for a superadmin who lost their "
        "authenticator app and recovery codes (the Console does it for everybody else). "
        "They sign in with an emailed code and set it up again. Audited and emailed.",
    )
    second.add_argument("email", type=_email)
    second.set_defaults(run=_reset_second_step)

    restore = commands.add_parser(
        "restore-keys",
        help="Put back the keys an account's last change replaced (a way to unlock removed by "
        "mistake), from the last few kept. Running it again undoes it. "
        "The identity stays the same, so projects need nothing. Updates the user signed from the "
        "restored keys verify again (YGG1 §11.5).",
    )
    restore.add_argument("email", type=_email)
    restore.set_defaults(run=_restore_keys)

    _add_maintenance(commands)
    return parser


def main(argv: list[str] | None = None) -> None:
    args = parser().parse_args(argv)
    settings = get_settings()
    configure_logging(settings.log_level)
    args.run(settings, args)
