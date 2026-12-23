"""Processors collect their registrations' tokens (`POST /v1/processors/claims`; specs/ygg1 §6.6,
`specs/processor/api-v1.md` §4.1; owner decision of 4 November 2026).

A processor that an installation runs for its catalog is registered by project admins' browsers
when they publish a manifest that adds it (docs/architecture.md §12), so nobody carries a token
to its machine. It signs a claim with its Ed25519 key instead: the server's origin, both its
public keys and the time. The server verifies the signature under the claim's own key, that the
origin is one of its own, that the time is within ``WINDOW_MS`` of its clock and later than the
last claim it accepted for that key (so no claim is accepted twice), and then hands out a fresh
token for each active registration naming both keys that the processor does not hold yet
(``known``). Handing one out rotates it, so a stolen claim cannot take over a registration
without the processor noticing its own token stop.

With ``watch`` the same claim hands out nothing and answers how much work waits, so that whatever
starts the processor on demand (a cluster's scheduler) can ask without cutting off a running one.

The claim authenticates the processor to the server, never the server to the processor: a
processor that collects a registration this way trusts that project's log on first use and pins
it (``ygg-processor run --claim``).
"""

import time
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import func, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth.sessions import AppSettings
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.processors.models import (
    CatalogEntry,
    Job,
    JobStatus,
    Processor,
    ProcessorClaimTime,
    ProcessorKind,
    ProcessorStatus,
)
from ygg_api.processors.registration import new_token, token_hash
from ygg_api.processors.schema import is_none
from ygg_api.projects.models import Project, ProjectStatus
from ygg_api.schema import ApiModel, Base64Bytes, byte_length
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import ProcessorClaim, Ygg1Error, verify_processor_claim

WINDOW_MS = 5 * 60 * 1000
"""How far a claim's time may be from the server's clock."""
MAX_KNOWN = 1000
SEEN_EVERY = timedelta(minutes=1)
"""How often claims stamp the catalog entry of their keys (one write at most)."""

router = APIRouter(prefix="/processors/claims", tags=["processor"])


class ClaimRequest(ApiModel):
    """`urn:ygg:schema:processor:api:claim-registrations-request:1`."""

    claim: Annotated[Base64Bytes, byte_length(85, 339)]
    """The encoded claim (specs/ygg1 §6.6)."""
    signature: Annotated[Base64Bytes, byte_length(64, 64)]
    known: Annotated[list[uuid.UUID], Field(default_factory=list, max_length=MAX_KNOWN)]
    """Registrations the processor already holds a token for: theirs are not rotated."""
    watch: bool = False
    """Only ask how much work waits: no token is made or rotated."""


class ClaimedRegistration(ApiModel):
    processor: uuid.UUID
    """The registration ID (`YGG_PROCESSOR_ID`)."""
    project: uuid.UUID
    token: str
    """The registration's new token; the one before it stopped working."""


class WaitingWork(ApiModel):
    """The work a processor would be handed now, over all its registrations."""

    jobs: int
    """Queued jobs, interactive sessions apart."""
    sessions: int
    """Interactive sessions no processor took yet."""


class ClaimResponse(ApiModel):
    """`urn:ygg:schema:processor:api:claim-registrations-response:1`."""

    registrations: list[ClaimedRegistration]
    """A token for each active registration of these keys not in `known`."""
    active: list[uuid.UUID]
    """Every active registration of these keys: a known one missing here was revoked."""
    waiting: Annotated[WaitingWork | None, Field(exclude_if=is_none)] = None
    """What waits, on a claim with `watch` only."""


def _refused(detail: str) -> ProblemError:
    return ProblemError(401, "invalid-claim", detail)


def verified_claim(settings: Settings, data: bytes, signature: bytes) -> ProcessorClaim:
    """The claim, once it verifies under the key it names, names one of this server's origins
    and has a time within ``WINDOW_MS`` of the server's clock; 401 `invalid-claim` otherwise.
    Pairings (``processors.pairings``) take the same claims."""
    try:
        claim = verify_processor_claim(data, signature)
    except Ygg1Error:
        raise _refused("The claim does not verify.") from None
    if claim.origin not in {origin.rstrip("/") for origin in settings.web_origins}:
        raise _refused("The claim names another server.")
    if abs(claim.time - time.time_ns() // 1_000_000) > WINDOW_MS:
        raise _refused("The claim's time is too far from the server's clock.")
    return claim


async def accept_claim_time(db: AsyncSession, claim: ProcessorClaim) -> None:
    """Record the claim's time, refusing one that is not later than the last claim accepted for
    its key (on any route that takes claims), so that no claim is accepted twice."""
    # One row per key, locked: a claim must be later than the last one accepted.
    await db.execute(
        insert(ProcessorClaimTime)
        .values(ed25519_public=claim.ed25519, last_time=-1)
        .on_conflict_do_nothing()
    )
    last = (
        await db.execute(
            select(ProcessorClaimTime)
            .where(ProcessorClaimTime.ed25519_public == claim.ed25519)
            .with_for_update()
        )
    ).scalar_one()
    if claim.time <= last.last_time:
        raise _refused("The claim is not later than the last one accepted for this key.")
    last.last_time = claim.time


async def stamp_catalog(db: AsyncSession, claim: ProcessorClaim) -> bool:
    """Stamps the catalog entries of the claim's keys as seen now (one write a minute), so the
    console says whether a processor runs before any project uses it. Only keys a superadmin put
    in the catalog leave a trace."""
    now = datetime.now(UTC)
    stamped = await db.execute(
        update(CatalogEntry)
        .where(
            CatalogEntry.ed25519_public == claim.ed25519,
            CatalogEntry.x25519_public == claim.x25519,
            CatalogEntry.withdrawn_at.is_(None),
            or_(CatalogEntry.last_seen_at.is_(None), CatalogEntry.last_seen_at < now - SEEN_EVERY),
        )
        # Being seen changes nothing of the entry.
        .values(last_seen_at=now, updated_at=CatalogEntry.updated_at)
        .returning(CatalogEntry.id)
        .execution_options(synchronize_session=False)
    )
    return stamped.first() is not None


async def waiting_work(db: AsyncSession, processors: list[uuid.UUID]) -> WaitingWork:
    """What `jobs:claim` would lease to ``processors`` now (`api._try_claim`: queued jobs of
    active projects), sessions apart, since a processor serves either."""
    rows = await db.execute(
        select(Job.session, func.count())
        .join(Project, Project.id == Job.project_id)
        .where(
            Job.processor_id.in_(processors),
            Job.status == JobStatus.QUEUED,
            Project.status == ProjectStatus.ACTIVE,
        )
        .group_by(Job.session)
    )
    counts = {session: count for session, count in rows}
    return WaitingWork(jobs=counts.get(False, 0), sessions=counts.get(True, 0))


@router.post("")
async def claim_registrations(
    body: ClaimRequest, settings: AppSettings, db: Session
) -> ClaimResponse:
    """Hand a processor the tokens of its registrations, against a claim signed with its key;
    with `watch`, no token, only how much work waits for it.

    401 `invalid-claim` for a claim that does not verify, names another server, or whose time
    is too far from the server's clock or not later than the key's last accepted claim."""
    claim = verified_claim(settings, body.claim, body.signature)
    rows = list(
        await db.scalars(
            select(Processor)
            .where(
                Processor.ed25519_public == claim.ed25519,
                Processor.x25519_public == claim.x25519,
                Processor.kind == ProcessorKind.PROCESSOR,
                Processor.status == ProcessorStatus.ACTIVE,
            )
            .order_by(Processor.id)
            .with_for_update()
        )
    )
    seen = await stamp_catalog(db, claim)
    if not rows:
        # Nothing to hand out: store nothing either, so claims for keys without a registration
        # (anyone can make a key pair) leave no row behind (audit SEC-09).
        if seen:
            await db.commit()
        return ClaimResponse(
            registrations=[],
            active=[],
            waiting=WaitingWork(jobs=0, sessions=0) if body.watch else None,
        )
    # Watching too: the signature does not cover `watch`, so a claim seen once must not be
    # accepted again without it.
    await accept_claim_time(db, claim)

    known = set(body.known)
    claimed = []
    now = datetime.now(UTC)
    for row in rows:
        # The claim is the processor reaching the server: members see it as alive. So does a
        # watching one, which starts when work waits.
        row.last_seen_at = now
        if body.watch or row.id in known:
            continue
        token = new_token()
        row.token_hash = token_hash(token)
        await audit.append(
            db,
            audit.AuditAction.PROCESSOR_CLAIM,
            actor_id=row.id,
            object_id=row.id,
            project_id=row.project_id,
        )
        claimed.append(ClaimedRegistration(processor=row.id, project=row.project_id, token=token))
    active = [row.id for row in rows]
    waiting = await waiting_work(db, active) if body.watch else None
    await db.commit()
    return ClaimResponse(registrations=claimed, active=active, waiting=waiting)
