"""The server's keys for server-encrypted ("open") projects, and what it seals with them (spec §8,
specs/ygg1 1.10).

A project is open when its log carries a signed `escrow` record naming the server's escrow key
(``YGG_OPEN_PROJECTS_KEY``), which only a log without an epoch can take: nothing undoes it. From
then on every epoch record comes with the epoch's private key sealed to that key (purpose
`bound-epoch-key`, bound to the log's root), which the server checks and stores, so that it can
wrap the current epoch key to a member whose keys the log binds, or to a processor the log gives
full access, without waiting for an admin's browser.

The server uses the project key it holds only for those wraps and, since YGG1 1.14, to grant
processors the inputs of the automatic jobs it starts itself (``processors.autorun``): the API
never decrypts data. An end-to-end encrypted project is unaffected, and its clients never wrap to
the escrow key, since their verified log has no `escrow` record.

What the server signs in such a project's log is in ``server``; which rules a project follows is
decided in ``policy``.
"""

import uuid

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth.models import User
from ygg_api.errors import ProblemError
from ygg_api.projects.models import KeyEpoch, KeyWrap, Project
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import LogState, Ygg1Error, open_key, public_key_of, seal_key

_SIGNER_INFO = b"ygg-api escrow-signer"
"""HKDF info of the server's Ed25519 seed, derived from the escrow key so that the one secret
``YGG_OPEN_PROJECTS_KEY`` holds both (the format leaves the key's origin to the server)."""


def private_key(settings: Settings) -> bytes | None:
    """The server's escrow private key, or None when open projects are off."""
    if settings.open_projects_key is None:
        return None
    return bytes.fromhex(settings.open_projects_key.get_secret_value())


def public_key(settings: Settings) -> bytes | None:
    key = private_key(settings)
    return None if key is None else public_key_of(key)


def signer_seed(settings: Settings) -> bytes | None:
    """The Ed25519 seed the server signs `escrow-admission` records with, or None when open
    projects are off."""
    key = private_key(settings)
    if key is None:
        return None
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=_SIGNER_INFO).derive(key)


def signer_public_key(settings: Settings) -> bytes | None:
    """The server's Ed25519 key, which an `escrow-signer` record names (specs/ygg1 1.11)."""
    seed = signer_seed(settings)
    if seed is None:
        return None
    return Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw()


def _held_key(settings: Settings, state: LogState) -> bytes:
    """The private key of the log's escrow key: refused while the server holds another one."""
    key = private_key(settings)
    if key is None or state.escrow is None or public_key_of(key) != state.escrow:
        raise ProblemError(
            409,
            "escrow-key-missing",
            "The server does not hold this open project's escrow key (YGG_OPEN_PROJECTS_KEY).",
        )
    return key


def check_rotation(
    settings: Settings,
    project: Project,
    state: LogState,
    epoch: int,
    epoch_public_key: bytes,
    sealed: bytes | None,
) -> bytes | None:
    """The escrow wrap of a new epoch: required, and checked to open to its key, in an open
    project; refused in an end-to-end encrypted one. ``state`` is the log after the epoch."""
    if state.escrow is None:
        if sealed is not None:
            raise ProblemError(
                422, "escrow-rejected", "This project is end-to-end encrypted: send no escrow."
            )
        return None
    if sealed is None:
        raise ProblemError(
            422, "escrow-required", "An open project's epoch key is also wrapped to the server."
        )
    try:
        opened = open_key(
            _held_key(settings, state),
            sealed,
            purpose="bound-epoch-key",
            subject_id=str(project.id),
            epoch=epoch,
            root=state.root,
        )
    except Ygg1Error:
        raise ProblemError(
            422, "escrow-rejected", "The escrow wrap does not open to the epoch key."
        ) from None
    if public_key_of(opened) != epoch_public_key:
        raise ProblemError(422, "escrow-rejected", "The escrow wrap holds another epoch's key.")
    return sealed


async def _current_key(
    db: AsyncSession, settings: Settings, project: Project, state: LogState
) -> bytes:
    """The private key of an open project's current epoch, opened from its escrow wrap."""
    sealed = await db.scalar(
        select(KeyEpoch.escrow).where(
            KeyEpoch.project_id == project.id, KeyEpoch.epoch == project.epoch
        )
    )
    if sealed is None:
        raise ProblemError(409, "escrow-key-missing", "This epoch has no escrow wrap.")
    return open_key(
        _held_key(settings, state),
        sealed,
        purpose="bound-epoch-key",
        subject_id=str(project.id),
        epoch=project.epoch,
        root=state.root,
    )


async def _store_wrap(
    db: AsyncSession, project: Project, recipient_id: uuid.UUID, wrapped: bytes
) -> None:
    # Two requests may issue it at once: the later one's wrap, as good, replaces the first.
    await db.execute(
        insert(KeyWrap)
        .values(project_id=project.id, recipient_id=recipient_id, epoch=project.epoch, key=wrapped)
        .on_conflict_do_update(
            index_elements=[KeyWrap.project_id, KeyWrap.recipient_id, KeyWrap.epoch],
            set_={"key": wrapped},
        )
    )


async def issue_wrap(
    db: AsyncSession, settings: Settings, project: Project, state: LogState, user: User
) -> bool:
    """Wrap the current epoch key of an open project to ``user`` from its escrow, if the log
    binds the user's current X25519 key as a member's (purpose `epoch-key`, as an admin's client
    wraps it). False for an end-to-end encrypted project, or a user the log does not bind."""
    if state.escrow is None or project.epoch == 0:
        return False
    member = state.members.get(str(user.id))
    if member is None or user.x25519_public is None or member.x25519 != user.x25519_public:
        return False
    key = await _current_key(db, settings, project, state)
    wrapped = seal_key(
        member.x25519, key, purpose="epoch-key", subject_id=str(project.id), epoch=project.epoch
    )
    await _store_wrap(db, project, user.id, wrapped)
    return True


async def share_with_processors(
    db: AsyncSession, settings: Settings, project: Project, state: LogState
) -> list[uuid.UUID]:
    """Wrap the current epoch key of an open project to every active processor the log gives full
    access and that holds no wrap of it (purpose `bound-epoch-key`, as an admin's client wraps
    it). Returns those it wrapped the key to: none in an end-to-end encrypted project."""
    if state.escrow is None or project.epoch == 0:
        return []
    full = {
        uuid.UUID(processor_id): entry
        for processor_id, entry in state.processors.items()
        if entry.active and entry.access == "full-project"
    }
    holding = set(
        await db.scalars(
            select(KeyWrap.recipient_id).where(
                KeyWrap.project_id == project.id,
                KeyWrap.epoch == project.epoch,
                KeyWrap.recipient_id.in_(full),
            )
        )
    )
    waiting = sorted(set(full) - holding)
    if not waiting:
        return []
    key = await _current_key(db, settings, project, state)
    for processor_id in waiting:
        wrapped = seal_key(
            full[processor_id].x25519,
            key,
            purpose="bound-epoch-key",
            subject_id=str(project.id),
            epoch=project.epoch,
            root=state.root,
        )
        await _store_wrap(db, project, processor_id, wrapped)
    return waiting
