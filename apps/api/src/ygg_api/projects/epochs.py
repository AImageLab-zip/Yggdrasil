"""Project key epochs (specs/ygg1 §12) on the server side.

An admin's client creates every epoch: it signs the `epoch` record on the log head, seals the
previous epoch's private key to the new public key (the chain entry) and wraps the new private
key to every member and full-project processor the replayed log names. The server stores the
three in one transaction, only if the record names the epoch after the current one and
continues the log (409 otherwise, so of two concurrent rotations exactly one wins), and only if
the wraps go to exactly those recipients. It cannot open any of them.

In an open project (``escrow``) every epoch also comes with its key sealed to the server's
escrow key, which the server checks and keeps.

Epoch 1 keys the project (`shell → keyed`). A keyed project becomes `active` once enough admins
hold wraps of the current epoch (spec §8): two, so the key survives one admin losing access; an
open project, whose escrow copy already keeps the key, is active at once. Until
then no data can be written.
"""

import uuid
from typing import Annotated

from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth.models import User
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects import escrow, log, policy, status
from ygg_api.projects.authz import Permission, ProjectAccess, Role, allowed
from ygg_api.projects.models import KeyEpoch, KeyWrap, Project, ProjectStatus
from ygg_api.schema import ApiModel, Base64Bytes, byte_length
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import SEALED_KEY_BYTES, LogState

MAX_WRAPS = 10_000

SealedKey = Annotated[Base64Bytes, byte_length(SEALED_KEY_BYTES, SEALED_KEY_BYTES)]
"""A 32-byte key HPKE-sealed to an X25519 public key: `enc ‖ ciphertext` (specs/ygg1 §6)."""


def check_current(project: Project, epoch: int) -> None:
    """Writes of keys and ciphertext must use the current epoch (architecture §4.2)."""
    if epoch != project.epoch:
        raise ProblemError(409, "stale-epoch", f"Use the current epoch, {project.epoch}.")


class Wrap(ApiModel):
    recipient_id: uuid.UUID
    """A member's user ID, or the ID of a processor with full-project access."""
    key: SealedKey
    """The epoch's private key sealed to the recipient's X25519 key (purpose `epoch-key`)."""


class Rotation(ApiModel):
    """A new epoch: its signed record, the chain entry and a wrap per recipient."""

    record: log.SignedRecord
    """The `epoch` record, continuing the log head."""
    chain: SealedKey | None = None
    """The previous epoch's private key sealed to the new public key (purpose `epoch-chain`).
    Required from epoch 2 on, absent for epoch 1."""
    wraps: Annotated[list[Wrap], Field(min_length=1, max_length=MAX_WRAPS)]
    """One per member and per full-project processor of the replayed log, no more."""
    escrow: SealedKey | None = None
    """In an open project (specs/ygg1 1.10), and only there: the new epoch's private key sealed
    to the server's escrow key (purpose `bound-epoch-key`, bound to the log's root)."""


class EpochOut(ApiModel):
    epoch: int
    public_key: Base64Bytes
    log_seq: int
    """The `epoch` record in the signed log."""


class ChainEntry(ApiModel):
    epoch: int
    key: Base64Bytes
    """The private key of `epoch`, sealed to the next epoch's public key."""


class EpochWrap(ApiModel):
    """The caller's newest wrap with the chain below it (`EpochWrap` in the processor context)."""

    epoch: int
    key: Base64Bytes
    """The private key of `epoch` sealed to the caller's X25519 key."""
    chain: list[ChainEntry]
    """Earlier epoch keys, newest first, each sealed to its successor."""


def recipients(state: LogState) -> set[str]:
    """Who must receive the key of a new epoch: members and full-project processors."""
    processors = {
        pid for pid, p in state.processors.items() if p.active and p.access == "full-project"
    }
    return set(state.members) | processors


async def rotate(
    db: AsyncSession, settings: Settings, project: Project, rotation: Rotation, signer: User
) -> KeyEpoch:
    """Append the next epoch with its chain entry and wraps; the caller holds the project row
    lock (``require(..., lock=True)``) and commits."""
    record = log.decode(rotation.record, project, signer)
    if record.type != "epoch":
        raise ProblemError(422, "record-rejected", "Expected an epoch record.")
    epoch = record.int_field("epoch")
    if epoch != project.epoch + 1:
        raise ProblemError(
            409,
            "epoch-conflict",
            f"The current epoch is {project.epoch}: read the log again and rotate from there.",
        )
    state = await log.append(db, project, rotation.record, record)
    if epoch == 1:
        policy.check_choice(project, state)
    if (rotation.chain is None) != (epoch == 1):
        raise ProblemError(
            422, "chain-entry", "Send the chain entry from epoch 2 on, and only from then."
        )
    given = [str(wrap.recipient_id) for wrap in rotation.wraps]
    expected = recipients(state)
    if len(set(given)) != len(given) or set(given) != expected:
        missing, extra = sorted(expected - set(given)), sorted(set(given) - expected)
        raise ProblemError(
            422,
            "wrap-recipients",
            "Wrap the key once for each member and full-project processor of the log. "
            f"Missing: {', '.join(missing) or 'none'}; unexpected: {', '.join(extra) or 'none'}.",
        )
    public_key = record.bytes_field("publicKey")
    row = KeyEpoch(
        project_id=project.id,
        epoch=epoch,
        public_key=public_key,
        log_seq=record.seq,
        chain=rotation.chain,
        escrow=escrow.check_rotation(settings, project, state, epoch, public_key, rotation.escrow),
    )
    db.add(row)
    await db.flush()
    db.add_all(
        KeyWrap(project_id=project.id, recipient_id=wrap.recipient_id, epoch=epoch, key=wrap.key)
        for wrap in rotation.wraps
    )
    project.epoch = epoch
    await audit.append(
        db,
        audit.AuditAction.PROJECT_EPOCH,
        actor_id=signer.id,
        object_id=project.id,
        project_id=project.id,
    )
    if epoch == 1:
        await status.set_status(
            db, project, ProjectStatus.KEYED, actor_id=signer.id, instance=False
        )
    await activate_if_ready(db, project, state, signer.id)
    return row


async def activate_if_ready(
    db: AsyncSession, project: Project, state: LogState, actor_id: uuid.UUID
) -> None:
    """Move a keyed project to `active` once enough admins of ``state`` hold current wraps
    (``policy``: two, or none in an open project, whose key the server keeps)."""
    if project.status is not ProjectStatus.KEYED:
        return
    admins = [uuid.UUID(user_id) for user_id, m in state.members.items() if m.role == Role.ADMIN]
    holding = await db.scalar(
        select(func.count())
        .select_from(KeyWrap)
        .where(
            KeyWrap.project_id == project.id,
            KeyWrap.epoch == project.epoch,
            KeyWrap.recipient_id.in_(admins),
        )
    )
    if (holding or 0) >= policy.policy_of(state).active_admins:
        await status.set_status(
            db, project, ProjectStatus.ACTIVE, actor_id=actor_id, instance=False
        )


router = APIRouter(prefix="/projects/{project_id}", tags=["keys"])


@router.post("/epochs", status_code=201)
async def post_epoch(
    body: Rotation,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> EpochOut:
    """Create the next key epoch: epoch 1 keys the project, later ones rotate its key.

    A compare-and-swap on the current epoch and the log head: 409 `epoch-conflict` or
    `log-conflict` when another admin got there first. Removing a member rotates through
    `POST …/removals` instead, in the same request as the removal.
    """
    row = await rotate(db, settings, access.project, body, auth.user)
    await db.commit()
    return EpochOut(epoch=row.epoch, public_key=row.public_key, log_seq=row.log_seq)


async def wrap_of(
    db: AsyncSession, project_id: uuid.UUID, recipient_id: uuid.UUID
) -> EpochWrap | None:
    """A recipient's newest epoch key wrap and the chain entries below it (specs/ygg1 §12.4)."""
    wrap = await db.scalar(
        select(KeyWrap)
        .where(KeyWrap.project_id == project_id, KeyWrap.recipient_id == recipient_id)
        .order_by(KeyWrap.epoch.desc())
        .limit(1)
    )
    if wrap is None:
        return None
    epochs = await db.scalars(
        select(KeyEpoch)
        .where(
            KeyEpoch.project_id == project_id,
            KeyEpoch.epoch <= wrap.epoch,
            KeyEpoch.chain.is_not(None),
        )
        .order_by(KeyEpoch.epoch.desc())
    )
    chain = [ChainEntry(epoch=e.epoch - 1, key=e.chain) for e in epochs if e.chain is not None]
    return EpochWrap(epoch=wrap.epoch, key=wrap.key, chain=chain)


@router.get("/wrap")
async def get_wrap(
    access: Annotated[ProjectAccess, allowed(Permission.DATA_READ)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> EpochWrap:
    """The caller's newest epoch key wrap and the chain entries below it (specs/ygg1 §12.4).

    In an open project, a member whose keys the log binds and who holds no wrap of the current
    epoch gets one the server makes from the epoch's escrow (specs/ygg1 1.10)."""
    project = access.project
    found = await wrap_of(db, project.id, access.membership.user_id)
    if found is None or found.epoch < project.epoch:
        state = await log.log_state(db, project.id)
        rules = policy.policy_of(state)
        if state and await rules.issue_wrap(db, settings, project, state, auth.user):
            await db.commit()
            found = await wrap_of(db, project.id, access.membership.user_id)
    if found is None:
        raise ProblemError(404, "no-wrap", "No project key has been shared with you yet.")
    return found
