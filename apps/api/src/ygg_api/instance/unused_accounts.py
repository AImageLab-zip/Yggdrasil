"""Unused accounts: warned by email, then deleted (architecture §4.11, spec §9).

An account of any tier is deleted once nobody used it for ``account_retention_days``. Its person is
emailed ``ACCOUNT_WARNING_DAYS`` before; signing in keeps it. Off by default, and in two steps: with
the period alone the daily sweep only counts, and ``ygg-admin unused-accounts`` lists who it would
be; ``account_retention_apply`` makes it act.

**Never touched:** a superadmin's account, a suspended one (deleting it would free its address to
sign up again), one with an invitation waiting, and one that belongs to a project, in any state but
`removed`. A demo project does not count: whoever is only in those is taken out of them, by a record
the server signs, as the account goes.

**Kept, though unused** (``kept_because``; the command lists them apart): the only admin of a demo
project, which would be left with nobody in charge; a member of a demo project whose log this
server cannot sign (none of its admins has opened it since the server became one of them, or this
process holds no key); and whoever's mail server refuses the email. The first two get no email
either, since nothing would follow it.

**Used** means a sign-in or a session opened or refreshed, whichever came last
(``users.last_seen_at``, `auth.sessions.record_activity`); for an account never used, its creation.

**No deletion without its email.** ``users.deletion_warned_at`` is written once the mail server
took the email, not when it was queued, and an account goes only when that is
``ACCOUNT_WARNING_DAYS`` old and later than its last use. So a period set or shortened late, a
worker that was down, or a project that stops protecting its members (deleted, or made a demo)
never deletes anybody unwarned. The next use clears it, and so does the sweep when the account is
no longer unused or belongs to a project again.

**What deletion does.** The row goes, with all that cascades from it. When records still name the
account (an annotation's author, a log record's signer, a project's creator), it cannot: then
everything that would have gone with it goes, everything personal on the row is erased, and the row
stays, nameless and closed (``users.deleted_at``). Signatures keep verifying, since their keys are
in the signed logs, and so do the audit chains, which hold IDs only. A project's signed log keeps
the address an invitation was sent to: no record of it can change without breaking it for every
member.

**On request** (``delete_requested``, ``ygg-admin delete-account``) the operator deletes the account
of a person who asked, however lately used and whatever projects they are in: their memberships end
as above. Refused for a superadmin, the only admin of a project, and a member of a project the
server cannot sign for, such as an end-to-end encrypted one, whose admin removes them first (their
browser makes the project's next key).

Each account is locked and looked at again before it goes, in a transaction of its own, and the
conditions are in the statement that deletes it: a sign-in or an invitation that came first keeps
it. Warnings and deletions are in the instance audit chain, by ID.
"""

import logging
import smtplib
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from typing import Any

import procrastinate
from sqlalchemy import (
    ColumnElement,
    and_,
    delete,
    exists,
    false,
    func,
    not_,
    or_,
    select,
    update,
)
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

# Every table that refers to an account, so that `_erase` empties them all.
import ygg_api.annotations.assignments
import ygg_api.annotations.models
import ygg_api.covers.models
import ygg_api.data.models
import ygg_api.exports.models
import ygg_api.plugins.models
import ygg_api.processors.models
import ygg_api.snapshots.models  # noqa: F401
from ygg_api import audit, jobs, mail
from ygg_api.auth.models import Session, User, UserStatus
from ygg_api.auth.users import find_user
from ygg_api.db import Base
from ygg_api.errors import ProblemError
from ygg_api.i18n import catalog, format_date, pick
from ygg_api.instance.models import Feedback
from ygg_api.projects import log, policy, server
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.settings import ACCOUNT_WARNING_DAYS, Settings, get_settings

logger = logging.getLogger(__name__)

BATCH = 500
"""Accounts one sweep emails, and deletes, at most; the next day's sweep continues."""
PACE_SECONDS = 2
WARNING = timedelta(days=ACCOUNT_WARNING_DAYS)
NAMELESS = "nameless"
"""The audit note of a deletion that left the account's nameless row."""
KEPT_COLUMNS = frozenset({"id", "created_at", "updated_at", "tier", "status", "email"})
"""What `_erase` does not reset on the row; it sets the last two itself."""

TEXTS = catalog(
    "unused-account",
    {
        "en": {
            "subject": "Your Yggdrasil account will be deleted",
            "body": "You have not used your account since {since}, and it is in no project (demo "
            "projects do not count). After {date} we delete it.",
            "records": "Your annotations stay in the projects you worked in, without your name. "
            "Each project's signed list of members keeps the address you were invited with.",
            "keep": "To keep your account, sign in by then.",
            "button": "Sign in",
            "sooner": "To have it deleted sooner, write to {email}.",
        },
        "it": {
            "subject": "Il tuo account Yggdrasil sarà eliminato",
            "body": "Non usi il tuo account dal {since} e non fa parte di alcun progetto (i "
            "progetti demo non contano). Dopo il {date} lo eliminiamo.",
            "records": "Le tue annotazioni restano nei progetti in cui hai lavorato, senza il tuo "
            "nome. L'elenco firmato dei membri di ogni progetto conserva l'indirizzo a cui sei "
            "stato invitato.",
            "keep": "Per conservare il tuo account, accedi entro quella data.",
            "button": "Accedi",
            "sooner": "Per farlo eliminare prima, scrivi a {email}.",
        },
    },
)


# --- Which accounts -------------------------------------------------------------------------------


def last_used() -> ColumnElement[Any]:
    """When a ``users`` row was last used (PostgreSQL's ``greatest`` passes over nulls)."""
    seen = (
        select(func.max(Session.last_seen_at))
        .where(Session.user_id == User.id)
        .correlate(User)
        .scalar_subquery()
    )
    return func.greatest(User.created_at, User.last_sign_in_at, User.last_seen_at, seen)


def _unprotected() -> ColumnElement[bool]:
    return and_(
        User.deleted_at.is_(None),
        User.is_superadmin.is_(false()),
        User.status == UserStatus.ACTIVE,
        ~exists().where(
            Membership.user_id == User.id,
            Membership.project_id == Project.id,
            Membership.state != MembershipState.REMOVED,
            or_(Project.demo.is_(false()), Membership.state == MembershipState.INVITED),
        ),
    )


def _left_without_admin(member: type[Membership]) -> ColumnElement[bool]:
    """Whether ``member`` is the only admin of its project."""
    other = aliased(Membership)
    account = aliased(User)
    return and_(
        member.role == Role.ADMIN,
        ~exists().where(
            other.project_id == member.project_id,
            other.user_id != member.user_id,
            other.role == Role.ADMIN,
            other.state == MembershipState.ACTIVE,
            account.id == other.user_id,
            account.status == UserStatus.ACTIVE,
        ),
    )


def _removable() -> ColumnElement[bool]:
    """In no demo project it could not be taken out of (`kept_because`)."""
    return ~exists().where(
        Membership.user_id == User.id,
        Membership.project_id == Project.id,
        Membership.state != MembershipState.REMOVED,
        or_(Project.server_admin_at.is_(None), _left_without_admin(Membership)),
    )


def _near(days: int, moment: datetime) -> ColumnElement[bool]:
    """Unused for so long that the email is due, or was."""
    return and_(_unprotected(), last_used() < moment - timedelta(days=days) + WARNING)


def to_warn(days: int, moment: datetime) -> ColumnElement[bool]:
    """The email is due. One that was refused is tried again after as long as it announces."""
    return and_(
        _near(days, moment),
        _removable(),
        User.deletion_warned_at.is_(None),
        or_(
            User.deletion_warning_refused_at.is_(None),
            User.deletion_warning_refused_at < moment - WARNING,
        ),
    )


def to_delete(days: int, moment: datetime) -> ColumnElement[bool]:
    return and_(
        _unprotected(),
        _removable(),
        last_used() < moment - timedelta(days=days),
        User.deletion_warned_at <= moment - WARNING,
        User.deletion_warned_at > last_used(),
    )


def _void(days: int, moment: datetime) -> ColumnElement[bool]:
    """Warned, but no longer to be deleted."""
    return and_(
        User.deletion_warned_at.is_not(None),
        or_(
            not_(_near(days, moment)),
            not_(_removable()),
            User.deletion_warned_at <= last_used(),
        ),
    )


def deletion_date(used: datetime, warned: datetime, days: int) -> datetime:
    """From when an account last used at ``used`` and warned at ``warned`` may go."""
    return max(used + timedelta(days=days), warned + WARNING)


@dataclass(frozen=True)
class Unused:
    """An account that is to be warned, or was."""

    id: uuid.UUID
    email: str
    tier: str
    last_used: datetime
    warned_at: datetime | None
    delete_from: datetime
    """The first day it may go; were it warned now, if it was not."""
    kept: tuple[str, ...] = ()
    """Why it cannot be removed, for the operator; empty when it can."""


async def kept_because(db: AsyncSession, settings: Settings, user_id: uuid.UUID) -> list[str]:
    """Why an account's projects keep it. Reads only."""
    reasons = []
    for project, sole in await db.execute(
        select(Project, _left_without_admin(Membership))
        .join(Membership, Membership.project_id == Project.id)
        .where(Membership.user_id == user_id, Membership.state != MembershipState.REMOVED)
        .order_by(Project.slug)
    ):
        state = await log.log_state(db, project.id)
        name = f"the {'demo ' if project.demo else ''}project {project.slug}"
        if sole:
            reasons.append(f"only admin of {name}: appoint another first")
        elif not policy.is_open(project):
            reasons.append(
                f"the server cannot sign for {name}, which is end-to-end encrypted: an admin of it "
                "has to remove them first"
            )
        elif project.server_admin_at is None or not (state and server.is_admin(settings, state)):
            reasons.append(
                f"the server cannot sign its removal from {name}: one of the project's admins has "
                "to open it once, or remove them"
            )
    return reasons


async def listed(db: AsyncSession, settings: Settings, days: int, moment: datetime) -> list[Unused]:
    """Every account the sweep would warn or delete, or has warned, the first to go first. Reads
    only."""
    used = last_used()
    rows = await db.execute(
        select(
            User.id,
            User.email,
            User.tier,
            used,
            User.deletion_warned_at,
            User.deletion_warning_refused_at,
        ).where(_near(days, moment))
    )
    accounts = []
    for user_id, email, tier, used_at, warned_at, refused_at in rows.all():
        kept = await kept_because(db, settings, user_id)
        if refused_at is not None and refused_at > used_at:
            kept.append(f"its mail server refused the email on {refused_at:%Y-%m-%d}")
        warned = warned_at if warned_at is not None and warned_at > used_at else None
        accounts.append(
            Unused(
                user_id,
                email,
                tier.value,
                used_at,
                warned,
                deletion_date(used_at, warned or moment, days),
                tuple(kept),
            )
        )
    return sorted(accounts, key=lambda account: (account.delete_from, account.email))


# --- The daily sweep ------------------------------------------------------------------------------


@dataclass(frozen=True)
class Swept:
    warned: int = 0
    """Accounts whose email was queued."""
    deleted: int = 0
    nameless: int = 0
    """Of the deleted ones, those whose nameless row stays."""


async def sweep(db: AsyncSession, settings: Settings, moment: datetime) -> Swept:
    """Queue the emails that are due and delete the accounts whose time has come, or only count
    them while ``account_retention_apply`` is off. Commits, each account by itself."""
    days = settings.account_retention_days
    if days is None:
        return Swept()
    if not settings.account_retention_apply:
        warn, gone = [
            await db.scalar(select(func.count()).select_from(User).where(condition))
            for condition in (to_warn(days, moment), to_delete(days, moment))
        ]
        await db.rollback()
        logger.info(
            "Unused accounts: nobody emailed, nothing deleted (YGG_ACCOUNT_RETENTION_APPLY is off)",
            extra={"to_warn": warn, "to_delete": gone},
        )
        return Swept()
    await db.execute(
        update(User)
        .where(_void(days, moment))
        .values(deletion_warned_at=None)
        .execution_options(synchronize_session=False)
    )
    await db.commit()
    due = await _batch(db, to_delete(days, moment))
    await db.rollback()
    deleted = nameless = 0
    for user_id in due:
        left = await delete_unused(db, settings, user_id, days, moment)
        deleted += left is not None
        nameless += left is True
    if kept := len(due) - deleted:
        logger.warning("Unused accounts kept", extra={"kept": kept})
    warn_now = await _batch(db, to_warn(days, moment))
    for place, user_id in enumerate(warn_now):
        await jobs.defer(
            db, send_deletion_warning, delay_seconds=place * PACE_SECONDS, user_id=str(user_id)
        )
    await db.commit()
    return Swept(len(warn_now), deleted, nameless)


async def _batch(db: AsyncSession, condition: ColumnElement[bool]) -> Sequence[uuid.UUID]:
    return (await db.scalars(select(User.id).where(condition).order_by(User.id).limit(BATCH))).all()


# --- Deletion -------------------------------------------------------------------------------------


async def delete_unused(
    db: AsyncSession, settings: Settings, user_id: uuid.UUID, days: int, moment: datetime
) -> bool | None:
    """Delete one account if it is still to be deleted, and commit. True when its nameless row
    stays, None when the account was kept."""
    try:
        left = await _delete(
            db, settings, user_id, to_delete(days, moment), moment, audit.AuditAction.USER_PURGE
        )
    except Exception:
        # One account must not hold up the others: it stays as it was, for the next sweep.
        await db.rollback()
        logger.exception("Unused account kept: its deletion failed", extra={"user_id": user_id})
        return None
    if left is None:
        await db.rollback()
    else:
        await db.commit()
    return left


@dataclass(frozen=True)
class Requested:
    """What deleting an account a person asked to have deleted does, or did."""

    tier: str
    last_used: datetime
    projects: tuple[str, ...]
    """Each project they leave: its slug, title, their role and state."""
    nameless: bool
    named_by: dict[str, int]
    """The records that keep the nameless row: how many in each table."""


async def delete_requested(
    db: AsyncSession, settings: Settings, email: str, *, apply: bool
) -> Requested:
    """Delete the account of ``email``, whose person asked for it, and commit; or, without
    ``apply``, do the same and take it all back, to say exactly what would happen. Nobody is
    emailed. 404 `not-found`; 409 `superadmin`, or `account-kept` with every reason."""
    user = await find_user(db, email)
    if user is None:
        raise ProblemError(404, "not-found", f"No account {email}.")
    if user.is_superadmin:
        raise ProblemError(
            409, "superadmin", "This account is a superadmin's: take that role away first."
        )
    if kept := await kept_because(db, settings, user.id):
        raise ProblemError(409, "account-kept", "Cannot be deleted: " + "; ".join(kept) + ".")
    user_id, tier = user.id, user.tier.value
    used = (await db.execute(select(last_used()).where(User.id == user_id))).scalar_one()
    projects = tuple(
        f"{project.slug} ({project.title}): {membership.role}, {membership.state.value}"
        for project, membership in await db.execute(
            select(Project, Membership)
            .join(Membership, Membership.project_id == Project.id)
            .where(Membership.user_id == user_id, Membership.state != MembershipState.REMOVED)
            .order_by(Project.slug)
        )
    )
    allowed = and_(
        User.deleted_at.is_(None),
        User.is_superadmin.is_(false()),
        ~exists().where(
            Membership.user_id == User.id,
            Membership.state != MembershipState.REMOVED,
            _left_without_admin(Membership),
        ),
    )
    try:
        nameless = await _delete(
            db, settings, user_id, allowed, datetime.now(UTC), audit.AuditAction.USER_DELETE
        )
        if nameless is None:
            raise ProblemError(409, "account-kept", "Its projects changed meanwhile: try again.")
        named_by = await _named_by(db, user_id) if nameless else {}
        if apply:
            await db.commit()
    finally:
        await db.rollback()
    return Requested(tier, used, projects, nameless, named_by)


async def _named_by(db: AsyncSession, user_id: uuid.UUID) -> dict[str, int]:
    counts: dict[str, int] = {}
    for table in Base.metadata.sorted_tables:
        keys = [key.parent for key in table.foreign_keys if key.column.table is User.__table__]
        if keys and (
            count := await db.scalar(
                select(func.count())
                .select_from(table)
                .where(or_(*(column == user_id for column in keys)))
            )
        ):
            counts[table.name] = count
    return counts


async def _delete(
    db: AsyncSession,
    settings: Settings,
    user_id: uuid.UUID,
    allowed: ColumnElement[bool],
    moment: datetime,
    action: audit.AuditAction,
) -> bool | None:
    """Delete an account that is ``allowed`` to go, recorded as ``action``; the caller commits, or
    takes it back. As ``delete_unused``."""
    # Projects before the account and by ID, then their chains before the instance's: the order
    # every other path takes them in.
    projects = {
        project.id: project
        for project in await db.scalars(
            select(Project)
            .join(Membership, Membership.project_id == Project.id)
            .where(Membership.user_id == user_id, Membership.state != MembershipState.REMOVED)
            .order_by(Project.id)
            .with_for_update(of=Project)
            .execution_options(populate_existing=True)
        )
    }
    # From here nobody signs in to it or invites it.
    await db.execute(select(User.id).where(User.id == user_id).with_for_update())
    due = and_(User.id == user_id, allowed)
    if await db.scalar(select(User.id).where(due)) is None:
        return None
    memberships = await db.scalars(
        select(Membership)
        .where(Membership.user_id == user_id, Membership.state != MembershipState.REMOVED)
        .order_by(Membership.project_id)
        .execution_options(populate_existing=True)
    )
    for membership in memberships.all():
        project = projects.get(membership.project_id)
        if project is None:
            return None  # Let in to another project meanwhile.
        state = await log.log_state(db, project.id)
        if state is None or not server.is_admin(settings, state):
            logger.warning(
                "Account kept: the server cannot take it out of a project",
                extra={"user_id": user_id, "project_id": project.id},
            )
            return None
        member = str(user_id) in state.members
        await server.remove(db, settings, project, state, membership)
        await audit.append(
            db,
            audit.AuditAction.MEMBER_REMOVE if member else audit.AuditAction.INVITATION_REVOKE,
            actor_id=None,
            object_id=user_id,
            project_id=project.id,
        )
    await db.flush()
    # The memberships that ended: each project's log has them.
    await db.execute(delete(Membership).where(Membership.user_id == user_id))
    await db.execute(
        update(Feedback)
        .where(Feedback.user_id == user_id)
        .values(context=Feedback.context.op("-")("user"))
        .execution_options(synchronize_session=False)
    )
    nameless = False
    try:
        async with db.begin_nested():
            gone = await db.scalar(delete(User).where(due).returning(User.id))
    except IntegrityError:
        nameless = True
        gone = await _erase(db, user_id, due, moment)
    if gone is None:
        return None
    await audit.append(
        db,
        action,
        actor_id=None,
        object_id=user_id,
        instance=True,
        note=NAMELESS if nameless else None,
    )
    return nameless


def blank(user_id: uuid.UUID) -> dict[str, Any]:
    """A deleted account's row: every column but ``KEPT_COLUMNS`` as in a new one, so that a column
    added later is erased too unless it is listed there."""
    values: dict[str, Any] = {
        # No address (it has no "@"), so nothing signs in with it or writes to it.
        "email": f"deleted:{user_id}",
        "status": UserStatus.SUSPENDED,
    }
    for column in User.__table__.columns:
        if column.name in KEPT_COLUMNS:
            continue
        default: Any = column.default
        if column.nullable:
            values[column.name] = None
        elif default is None:  # pragma: no cover - a test asks every column for one
            raise RuntimeError(f"users.{column.name} has no value for a deleted account")
        else:
            values[column.name] = default.arg(None) if default.is_callable else default.arg
    return values


async def _erase(
    db: AsyncSession, user_id: uuid.UUID, due: ColumnElement[bool], moment: datetime
) -> uuid.UUID | None:
    """Do what deleting the row would have done to the rows that let it go, and empty the row."""
    gone = await db.scalar(
        update(User)
        .where(due)
        .values({**blank(user_id), "deleted_at": moment})
        .returning(User.id)
        .execution_options(synchronize_session=False)
    )
    if gone is None:
        return None
    for table in Base.metadata.sorted_tables:
        for key in table.foreign_keys:
            if key.column.table is not User.__table__:
                continue
            if key.ondelete == "CASCADE":
                await db.execute(table.delete().where(key.parent == user_id))
            elif key.ondelete == "SET NULL":
                await db.execute(
                    table.update().where(key.parent == user_id).values({key.parent.name: None})
                )
    return gone


# --- The email ------------------------------------------------------------------------------------


def compose(
    settings: Settings, user: User, *, used: datetime, delete_from: datetime, records: bool
) -> EmailMessage:
    """``records``: the person worked in a project, whose records stay."""
    locale = pick(user.locale, settings.default_locale)
    texts = TEXTS[locale]
    body = texts["body"].format(
        since=format_date(used.astimezone(UTC).date(), locale),
        date=format_date(delete_from.astimezone(UTC).date(), locale),
    )
    paragraphs = [body, *([texts["records"]] if records else []), texts["keep"]]
    url = f"{settings.web_origins[0]}/sign-in"
    text = "\n\n".join(paragraphs) + f" {url}\n"
    page = "".join(mail.p(paragraph) for paragraph in paragraphs) + mail.button(
        url, texts["button"]
    )
    if settings.operator_email:
        sooner = texts["sooner"].format(email=settings.operator_email)
        text += f"\n{sooner}\n"
        page += mail.p(sooner)
    return mail.message(
        settings,
        to=user.email,
        subject=texts["subject"],
        headline=texts["subject"],
        text=text,
        html=page + mail.small(mail.link(url)),
        locale=locale,
    )


@jobs.app.task(
    name="instance.send_deletion_warning",
    queue=jobs.BULK_QUEUE,
    retry=procrastinate.RetryStrategy(max_attempts=4, exponential_wait=5),
)
async def send_deletion_warning(user_id: str) -> None:
    """Email one person that their account will be deleted, unless it was used meanwhile or they
    were told already, and record it. It is about the account itself: who stopped the emails about
    updates gets it too. An email that does not go out is not recorded as sent, so the account
    stays: the next sweep tries again, or one a month later when the mail server refused the
    address."""
    settings = get_settings()
    days = settings.account_retention_days
    if days is None or not settings.account_retention_apply:
        logger.info("Deletion warning dropped: turned off meanwhile")
        return
    moment = datetime.now(UTC)
    async with jobs.session() as db:
        # Held until it is recorded, so that no other job sends it again.
        user = await db.scalar(
            select(User)
            .where(User.id == uuid.UUID(user_id), to_warn(days, moment))
            .with_for_update()
        )
        if user is None:
            logger.info("Deletion warning dropped: used, warned or gone")
            return
        used = (await db.execute(select(last_used()).where(User.id == user.id))).scalar_one()
        records = await db.scalar(select(exists().where(Membership.user_id == user.id)))
        delete_from = deletion_date(used, moment, days)
        try:
            await mail.send(
                settings,
                compose(settings, user, used=used, delete_from=delete_from, records=bool(records)),
            )
        except smtplib.SMTPRecipientsRefused as refused:
            if all(code < 500 for code, _ in refused.recipients.values()):
                raise  # Not now, says the server.
            user.deletion_warning_refused_at = datetime.now(UTC)
            await db.commit()
            logger.warning("Deletion warning refused by the mail server: the account is kept")
            return
        user.deletion_warned_at = datetime.now(UTC)
        user.deletion_warning_refused_at = None
        await audit.append(
            db,
            audit.AuditAction.USER_PURGE_WARNING,
            actor_id=None,
            object_id=user.id,
            instance=True,
        )
        await db.commit()
    logger.info("Deletion warning sent")
