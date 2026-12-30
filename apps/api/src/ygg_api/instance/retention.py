"""Retention: how long deleted rows, handled project requests and unused accounts are kept.

The periods are instance settings; `0` or an empty value keeps everything (the behaviour before
retention existed). The daily sweep (`retention_sweep`) applies those that are set:

- **Tombstones** (`tombstone_retention_days`): deleting a patient, study, series, asset or
  annotation only tombstones its row, so clients syncing with `updatedSince` learn of it
  (architecture §5). Once the deletion is older than the period, the row goes for good, with its
  encrypted metadata, children first (annotations with their revisions, then purged assets,
  series, studies, patients) and only when nothing still refers to it. Lists then refuse an
  `updatedSince` older than the sync horizon (`data.rows.sync_horizon`, one day inside the
  period) with 410 `sync-expired`, and clients list everything again. Audit events keep the
  deleted objects' IDs; job inputs and outputs keep theirs too.
- **Project requests** (`project_request_retention_days`): approved and declined requests hold
  the requester's name, institution and email (spec §4), which the decision no longer needs.
  They are deleted once decided longer ago than the period, each recorded in the instance
  chain (`project-request.purge`, no actor).
- **Idle demo accounts** (`demo_account_retention_days`, off by default): accounts that signed
  up on their own (`users.tier = demo`) and were never more than visitors are deleted once
  neither a sign-in nor a session was seen for the period. Only such accounts: never a
  `standard` one, a superadmin, a suspended account (deleting it would free the address to sign
  up again), one with any membership in any state (an invitation included, so a demo account
  invited to a project is kept like its other members), a join request awaiting an answer, or a
  session still open. Anything else that refers to the account (a signed log record, a project
  it created) makes the delete fail, and the account is kept. Its sessions, key slots
  and earlier bundles, device approvals and terms acceptances go with it (foreign key cascade);
  each deletion is recorded in the instance chain (`user.purge`, no actor, the account's ID
  only).
- **Unused accounts** (`account_retention_days`, off by default): accounts of every tier, with an
  email 30 days before (`instance.unused_accounts`). The two periods are independent: with both
  set, a demo account that only ever visited goes, without an email, after its own (usually
  shorter) one, and every other account after this one.
"""

import logging
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime, timedelta
from typing import Any, cast

from sqlalchemy import ColumnElement, CursorResult, and_, delete, exists, false, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.annotations.models import Annotation
from ygg_api.annotations.service import named_assets
from ygg_api.auth.models import AccountTier, Session, User, UserStatus
from ygg_api.covers.models import Cover
from ygg_api.data.models import Asset, Patient, Series, Study
from ygg_api.instance import unused_accounts
from ygg_api.instance.models import ProjectRequest, RequestStatus
from ygg_api.projects.models import JoinRequest, Membership
from ygg_api.settings import Settings, get_settings
from ygg_api.snapshots.service import pinned

FINAL = (RequestStatus.APPROVED, RequestStatus.DECLINED)

DEMO_ACCOUNT_BATCH = 500
"""Demo accounts one sweep deletes at most; the next day's sweep continues."""

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Purged:
    annotations: int = 0
    assets: int = 0
    series: int = 0
    studies: int = 0
    patients: int = 0
    requests: int = 0
    demo_accounts: int = 0
    accounts_warned: int = 0
    accounts: int = 0


def _count(result: Any) -> int:
    return int(cast("CursorResult[Any]", result).rowcount)


async def purge_tombstones(db: AsyncSession, cutoff: datetime) -> Purged:
    """Delete rows tombstoned before ``cutoff`` that nothing refers to any more; the caller
    commits. Revisions go with their annotations (foreign key cascade); an asset goes only once
    its object is purged (`assets.purged_at`) and no remaining revision names it."""
    annotations = _count(
        await db.execute(
            delete(Annotation).where(
                Annotation.deleted_at.is_not(None),
                Annotation.deleted_at < cutoff,
                # Archived annotations are kept, readable and exportable.
                Annotation.archived_at.is_(None),
                # So are those a snapshot names while their data lives.
                ~pinned(),
            )
        )
    )
    await db.execute(delete(Cover).where(Cover.deleted_at.is_not(None), Cover.deleted_at < cutoff))
    named = named_assets()
    assets = _count(
        await db.execute(
            delete(Asset).where(
                Asset.deleted_at.is_not(None),
                Asset.deleted_at < cutoff,
                Asset.purged_at.is_not(None),
                ~exists().where(Annotation.asset_id == Asset.id),
                ~exists().where(named.c.id == Asset.id),
            )
        )
    )
    series = _count(
        await db.execute(
            delete(Series).where(
                Series.deleted_at.is_not(None),
                Series.deleted_at < cutoff,
                ~exists().where(Asset.series_id == Series.id),
                ~exists().where(Annotation.series_id == Series.id),
            )
        )
    )
    studies = _count(
        await db.execute(
            delete(Study).where(
                Study.deleted_at.is_not(None),
                Study.deleted_at < cutoff,
                ~exists().where(Series.study_id == Study.id),
                ~exists().where(Asset.study_id == Study.id),
                ~exists().where(Annotation.study_id == Study.id),
            )
        )
    )
    patients = _count(
        await db.execute(
            delete(Patient).where(
                Patient.deleted_at.is_not(None),
                Patient.deleted_at < cutoff,
                ~exists().where(Study.patient_id == Patient.id),
                ~exists().where(Asset.patient_id == Patient.id),
                ~exists().where(Annotation.patient_id == Patient.id),
            )
        )
    )
    return Purged(annotations, assets, series, studies, patients)


async def purge_requests(db: AsyncSession, cutoff: datetime) -> int:
    """Delete approved and declined requests decided before ``cutoff``, each audited in the
    instance chain; the caller commits."""
    ids = list(
        await db.scalars(
            delete(ProjectRequest)
            .where(
                ProjectRequest.status.in_(FINAL),
                ProjectRequest.handled_at.is_not(None),
                ProjectRequest.handled_at < cutoff,
            )
            .returning(ProjectRequest.id)
        )
    )
    for request_id in sorted(ids):
        await audit.append(
            db,
            audit.AuditAction.PROJECT_REQUEST_PURGE,
            actor_id=None,
            object_id=request_id,
            instance=True,
        )
    return len(ids)


def idle_demo_account(cutoff: datetime, moment: datetime) -> ColumnElement[bool]:
    """Whether a ``users`` row is a demo account unused since ``cutoff`` that only ever visited:
    the conditions are checked again by the delete itself, in its own statement."""
    return and_(
        User.tier == AccountTier.DEMO,
        User.is_superadmin.is_(false()),
        User.status == UserStatus.ACTIVE,
        User.created_at < cutoff,
        func.coalesce(User.last_sign_in_at, User.created_at) < cutoff,
        ~exists().where(Membership.user_id == User.id),
        ~exists().where(JoinRequest.user_id == User.id),
        ~exists().where(
            Session.user_id == User.id,
            or_(
                Session.last_seen_at >= cutoff,
                and_(Session.revoked_at.is_(None), Session.expires_at > moment),
            ),
        ),
    )


async def purge_demo_accounts(db: AsyncSession, cutoff: datetime, moment: datetime) -> int:
    """Delete demo accounts idle since ``cutoff`` (`idle_demo_account`), each audited in the
    instance chain; one that something else still refers to is kept. The caller commits."""
    candidates = list(
        await db.scalars(
            select(User.id)
            .where(idle_demo_account(cutoff, moment))
            .order_by(User.id)
            .limit(DEMO_ACCOUNT_BATCH)
        )
    )
    deleted = kept = 0
    for user_id in candidates:
        try:
            async with db.begin_nested():
                gone = await db.scalar(
                    delete(User)
                    .where(User.id == user_id, idle_demo_account(cutoff, moment))
                    .returning(User.id)
                )
        except IntegrityError:
            # Referred to by a row that keeps it (a log record it signed, a project it created).
            kept += 1
            continue
        if gone is None:
            continue  # signed in, or joined a project, since the candidates were listed
        await audit.append(
            db, audit.AuditAction.USER_PURGE, actor_id=None, object_id=user_id, instance=True
        )
        deleted += 1
    if kept:
        logger.warning("Idle demo accounts kept: still referred to", extra={"kept": kept})
    return deleted


async def apply_retention(
    db: AsyncSession, settings: Settings, now: datetime | None = None
) -> Purged:
    """Apply the periods that are set and commit."""
    moment = now or datetime.now(UTC)
    purged = Purged()
    if settings.tombstone_retention_days is not None:
        cutoff = moment - timedelta(days=settings.tombstone_retention_days)
        purged = await purge_tombstones(db, cutoff)
    if settings.project_request_retention_days is not None:
        cutoff = moment - timedelta(days=settings.project_request_retention_days)
        purged = replace(purged, requests=await purge_requests(db, cutoff))
    if settings.demo_account_retention_days is not None:
        cutoff = moment - timedelta(days=settings.demo_account_retention_days)
        purged = replace(purged, demo_accounts=await purge_demo_accounts(db, cutoff, moment))
    await db.commit()
    unused = await unused_accounts.sweep(db, settings, moment)
    return replace(purged, accounts_warned=unused.warned, accounts=unused.deleted)


@jobs.app.periodic(cron="41 3 * * *")
@jobs.app.task(
    name="instance.retention_sweep",
    queue=jobs.PURGE_QUEUE,
    **jobs.alone("instance.retention_sweep"),
)
async def retention_sweep(timestamp: int) -> None:
    del timestamp  # the scheduled time; ages are relative to now
    async with jobs.session() as db:
        purged = await apply_retention(db, get_settings())
    if any(asdict(purged).values()):
        logger.info("Retention sweep", extra={"deleted": asdict(purged)})
