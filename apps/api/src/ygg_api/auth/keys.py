"""Identity public keys and the key bundle (specs/ygg1 §10 and §11), opaque to the server.

``PUT /v1/me/keys`` sets the identity once, which moves the account's pending invitations to
`awaiting_key`. Later calls must carry the same public keys and may replace the bundle and its
slots (adding or removing a way to unlock), signed by the identity (§11.5): a session alone, such
as one opened with an emailed code, cannot replace or wipe them. The keys a change replaced are
kept (the last few) for ``ygg-admin restore-keys``. A new identity replaces the old one only
through a reset: the person starts over (``POST /v1/me/keys/start-over``, signed in with an email
code and nothing else), or an operator resets it (``reset_identity``, which also ends the
account's sessions). Project admins then re-share each project key to the new identity once they
have compared a safety code with the person, which is what stops someone who took over the
mailbox (specs/ygg1 §14.4), except in open projects, where the server does it at once for everyone
but their admins; the account's other sessions and its email address are told.
"""

import base64
import hashlib
import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Self

from fastapi import APIRouter
from pydantic import Field, model_validator
from sqlalchemy import delete, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from ygg_api import audit, jobs
from ygg_api.auth import assurance, notices, second_step_notices
from ygg_api.auth.models import DeviceApproval, KeyBundleVersion, KeySlot, SlotKind, User
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.sessions import AppSettings, CurrentAuth, SettingUpAuth, now, revoke_user_sessions
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects import log, policy, server
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.schema import UUID7, ApiModel, Base64Bytes, byte_length
from yggdrasil_processor import crypto as ygg1

MAX_SLOTS = 16
KEPT_VERSIONS = 5
"""Earlier keys kept per account, newest first, for ``restore-keys``."""

me_router = APIRouter(prefix="/me/keys", tags=["me"])
users_router = APIRouter(prefix="/users", tags=["users"])


PublicKey = Annotated[Base64Bytes, byte_length(32, 32)]


class Slot(ApiModel):
    id: UUID7
    """Slot ID chosen by the client and bound into `wrapped`."""
    kind: SlotKind
    wrapped: Annotated[Base64Bytes, byte_length(1, 1024)]
    credential_id: Annotated[Base64Bytes, byte_length(1, 1023)] | None = None
    """Raw WebAuthn credential ID; required for, and only for, `passkey-prf` slots."""
    label: Annotated[str, Field(min_length=1, max_length=64)] | None = None
    """Plaintext name of the browser and system a `device` slot was made on, for the person to
    tell their devices apart. Display only: not part of the signed change (§11.5), so the server
    could alter it; the client never relies on it for anything else."""

    @model_validator(mode="after")
    def _credential_matches_kind(self) -> Self:
        if (self.kind is SlotKind.PASSKEY_PRF) != (self.credential_id is not None):
            raise ValueError("credentialId is required for passkey-prf slots and only for them")
        return self


class Keys(ApiModel):
    """The account's public identity and its key bundle."""

    x25519: PublicKey
    ed25519: PublicKey
    bundle: Annotated[Base64Bytes, byte_length(1, 4096)]
    """The identity secret sealed under the bundle key (a `key-bundle` small object)."""
    slots: Annotated[list[Slot], Field(min_length=1, max_length=MAX_SLOTS)]

    @model_validator(mode="after")
    def _unique_slots(self) -> Self:
        if len({slot.id for slot in self.slots}) != len(self.slots):
            raise ValueError("Slot IDs must be unique")
        return self


class KeysIn(Keys):
    previous: datetime | None = None
    """`updatedAt` of the stored keys this change was made from. When the keys have changed
    since (another tab or device saved first), nothing is stored: 409 `keys-changed`, and the
    client starts again from the latest keys. Required once the account has an identity;
    omitted on first-time setup."""
    signature: Annotated[Base64Bytes, byte_length(64, 64)] | None = None
    """The identity's Ed25519 signature of the change from the stored keys to these
    (specs/ygg1 §11.5). Required once the account has an identity (422 `keys-proof-required`);
    a signature that does not verify is 403 `keys-proof-invalid`."""


class StartOver(Keys):
    """A new identity and bundle for an account that lost every way to unlock its keys."""

    previous: datetime
    """`updatedAt` of the stored keys being replaced (409 `keys-changed` when they changed)."""


class StoredKeys(Keys):
    key_generation: int
    updated_at: datetime


class PublicKeys(ApiModel):
    user_id: uuid.UUID
    x25519: Base64Bytes
    ed25519: Base64Bytes
    fingerprint: str
    """Lowercase hex SHA-256 of `x25519 ‖ ed25519`: changes whenever the identity does."""
    key_generation: int


def fingerprint(x25519: bytes, ed25519: bytes) -> str:
    return hashlib.sha256(x25519 + ed25519).hexdigest()


def _slot_json(slot: KeySlot) -> dict[str, str | None]:
    return {
        "id": str(slot.id),
        "kind": slot.kind.value,
        "wrapped": base64.b64encode(slot.wrapped).decode("ascii"),
        "credentialId": (
            base64.b64encode(slot.credential_id).decode("ascii") if slot.credential_id else None
        ),
        "label": slot.label,
    }


def _slot_rows(user_id: uuid.UUID, slots: list[dict[str, str | None]]) -> list[KeySlot]:
    return [
        KeySlot(
            user_id=user_id,
            id=uuid.UUID(str(slot["id"])),
            kind=SlotKind(str(slot["kind"])),
            wrapped=base64.b64decode(str(slot["wrapped"])),
            credential_id=(
                base64.b64decode(slot["credentialId"]) if slot["credentialId"] else None
            ),
            label=slot.get("label"),
        )
        for slot in slots
    ]


async def _stored_slots(db: AsyncSession, user_id: uuid.UUID) -> list[KeySlot]:
    return list(
        await db.scalars(select(KeySlot).where(KeySlot.user_id == user_id).order_by(KeySlot.id))
    )


@dataclass(frozen=True)
class _Identity:
    """An account's stored public identity and bundle."""

    x25519: bytes
    ed25519: bytes
    bundle: bytes


def _identity(user: User) -> _Identity | None:
    if user.x25519_public is None or user.ed25519_public is None or user.key_bundle is None:
        return None
    return _Identity(user.x25519_public, user.ed25519_public, user.key_bundle)


def _for_signing(
    user_id: uuid.UUID, keys: _Identity, slots: list[KeySlot] | list[Slot]
) -> ygg1.StoredKeys:
    """Keys as specs/ygg1 §11.5 encodes them."""
    return ygg1.StoredKeys(
        user_id,
        keys.x25519,
        keys.ed25519,
        keys.bundle,
        [ygg1.StoredSlot(s.kind.value, s.id, s.wrapped, s.credential_id) for s in slots],
    )


async def proves(db: AsyncSession, user: User, signature: bytes) -> bool:
    """Whether ``signature`` is the account's identity's over its stored keys, unchanged
    (specs/ygg1 §11.5): only someone who unlocked them can make it."""
    stored = _identity(user)
    if stored is None:
        return False
    keys = _for_signing(user.id, stored, await _stored_slots(db, user.id))
    try:
        ygg1.verify_bundle_update(stored.ed25519, keys, keys, signature)
    except ygg1.Ygg1Error:
        return False
    return True


async def _keep_version(
    db: AsyncSession, user_id: uuid.UUID, keys: _Identity, slots: list[KeySlot]
) -> None:
    """Keeps an account's current keys as its newest earlier version, and the last few only."""
    db.add(
        KeyBundleVersion(
            user_id=user_id,
            x25519_public=keys.x25519,
            ed25519_public=keys.ed25519,
            key_bundle=keys.bundle,
            slots=[_slot_json(slot) for slot in slots],
        )
    )
    await db.flush()
    kept = (
        select(KeyBundleVersion.id)
        .where(KeyBundleVersion.user_id == user_id)
        .order_by(KeyBundleVersion.id.desc())
        .limit(KEPT_VERSIONS)
    )
    await db.execute(
        delete(KeyBundleVersion).where(
            KeyBundleVersion.user_id == user_id, KeyBundleVersion.id.not_in(kept)
        )
    )


async def _sole_admin_of(db: AsyncSession, user_id: uuid.UUID) -> list[str]:
    """The titles of the projects ``user_id`` is the only active admin of, but for those the
    server is an admin of too (``policy``), where a superadmin can let them back in. Locks those
    projects' rows (by ID, as the chains are locked), so two admins cannot both reset at once."""
    projects = list(
        await db.scalars(
            select(Project)
            .join(Membership, Membership.project_id == Project.id)
            .where(
                Membership.user_id == user_id,
                Membership.role == Role.ADMIN,
                Membership.state == MembershipState.ACTIVE,
            )
            .order_by(Project.id)
            .with_for_update(of=Project)
        )
    )
    other = aliased(Membership)
    shared = set(
        await db.scalars(
            select(other.project_id).where(
                other.project_id.in_([p.id for p in projects]),
                other.user_id != user_id,
                other.role == Role.ADMIN,
                other.state == MembershipState.ACTIVE,
            )
        )
    )
    alone = [p for p in projects if p.id not in shared]
    return [
        p.title
        for p in alone
        if (state := await log.log_state(db, p.id)) is None
        or not policy.policy_of(state).outlives_admins(state)
    ]


async def reset_identity(
    db: AsyncSession,
    user: User,
    *,
    actor_id: uuid.UUID | None,
    started_over_in: uuid.UUID | None = None,
    force: bool = False,
) -> None:
    """Clear the account's identity and key bundle, for a person who lost every way to unlock.

    Their active memberships wait for a project admin to share the key again (`awaiting_key`);
    the next ``PUT /v1/me/keys`` sets a new identity. An operator's reset ends every session of
    the account, so a session the reset was meant to stop cannot set that identity; a person who
    starts over in session ``started_over_in`` keeps their sessions, and the others show a notice.
    The earlier keys kept for ``restore-keys`` and pending device approvals are deleted, and the
    account's address is told. The reset is audited in the instance chain and in the chain of
    every project whose membership now waits, so its admins see why. The caller commits.

    Refused (409 `last-admin`) while the account is the only active admin of a project, unless
    ``force``: nobody could confirm its new keys, so the project would be left without an admin
    for good. Not in an open project the server is an admin of (specs/ygg1 1.16), where a
    superadmin can let them back in.
    """
    if not force and (sole := await _sole_admin_of(db, user.id)):
        raise ProblemError(
            409,
            "last-admin",
            "This account is the only admin of "
            + ", ".join(sole)
            + ": add another admin first, or the project is left without one.",
        )
    had_identity = _identity(user) is not None
    user.x25519_public = None
    user.ed25519_public = None
    user.key_bundle = None
    user.keys_updated_at = now()
    await db.execute(delete(KeySlot).where(KeySlot.user_id == user.id))
    await db.execute(delete(KeyBundleVersion).where(KeyBundleVersion.user_id == user.id))
    await db.execute(delete(DeviceApproval).where(DeviceApproval.user_id == user.id))
    if started_over_in is None:
        # Not the person starting over on a device of theirs: an operator reset the account.
        await revoke_user_sessions(db, user.id, by_operator=True)
    if had_identity:
        user.keys_replaced_at = now()
        user.keys_replaced_session = started_over_in
        await jobs.defer(
            db,
            notices.send_keys_notice,
            user_id=str(user.id),
            replaced_at=user.keys_replaced_at.isoformat(),
            started_over=started_over_in is not None,
        )
    waiting = await db.scalars(
        update(Membership)
        .where(Membership.user_id == user.id, Membership.state == MembershipState.ACTIVE)
        .values(state=MembershipState.AWAITING_KEY)
        .returning(Membership.project_id)
    )
    # Chains are locked in one order (projects by ID, then the instance), so concurrent resets
    # cannot deadlock.
    for project_id in sorted(waiting):
        await audit.append(
            db,
            audit.AuditAction.USER_IDENTITY_RESET,
            actor_id=actor_id,
            object_id=user.id,
            project_id=project_id,
        )
    await audit.append(
        db,
        audit.AuditAction.USER_IDENTITY_RESET,
        actor_id=actor_id,
        object_id=user.id,
        instance=True,
    )


async def restore_keys(db: AsyncSession, user: User, *, actor_id: uuid.UUID | None) -> None:
    """Put back the keys the account's last change replaced (its newest earlier version of the
    same identity), keeping the current ones as an earlier version in their turn, so restoring
    again undoes it. Audited in the instance chain. The caller locks ``user`` and commits."""
    keys = _identity(user)
    version = (
        await db.scalar(
            select(KeyBundleVersion)
            .where(
                KeyBundleVersion.user_id == user.id,
                KeyBundleVersion.x25519_public == keys.x25519,
                KeyBundleVersion.ed25519_public == keys.ed25519,
            )
            .order_by(KeyBundleVersion.id.desc())
            .limit(1)
        )
        if keys
        else None
    )
    if keys is None or version is None:
        raise ProblemError(404, "no-kept-keys", "No earlier keys of this identity are kept.")
    await db.delete(version)
    await _keep_version(db, user.id, keys, await _stored_slots(db, user.id))
    user.key_bundle = version.key_bundle
    user.keys_updated_at = now()
    await db.execute(delete(KeySlot).where(KeySlot.user_id == user.id))
    db.add_all(_slot_rows(user.id, version.slots))
    await audit.append(
        db,
        audit.AuditAction.USER_KEYS_RESTORE,
        actor_id=actor_id,
        object_id=user.id,
        instance=True,
    )


@me_router.put("")
async def put_keys(
    body: KeysIn, auth: SettingUpAuth, settings: AppSettings, db: Session
) -> StoredKeys:
    """Set the identity (first time), or replace the bundle and slots of the same identity with
    a change the identity signed (specs/ygg1 §11.5)."""
    user = await db.get_one(User, auth.user.id, with_for_update=True, populate_existing=True)
    stored = _identity(user)
    if stored and (body.previous is None or body.signature is None):
        raise ProblemError(
            422,
            "keys-proof-required",
            "Changing existing keys needs `previous` and the identity's signature.",
        )
    if body.previous is not None and body.previous != user.keys_updated_at:
        raise ProblemError(
            409,
            "keys-changed",
            "The keys changed since this change was prepared; start again from the latest.",
        )
    if stored is None:
        result = await _set_first_keys(db, user, body, auth.session)
        # In open projects they are in at once: the server lets them in in this request (the
        # job deferred above only retries what a lock or a race left waiting).
        if await server.admit_me(db, settings, user):
            await db.commit()
        return result
    current = await _stored_slots(db, user.id)
    sent = _Identity(body.x25519, body.ed25519, body.bundle)
    try:
        ygg1.verify_bundle_update(
            stored.ed25519,
            _for_signing(user.id, stored, current),
            _for_signing(user.id, sent, body.slots),
            body.signature or b"",
        )
    except ygg1.Ygg1Error as exc:
        raise ProblemError(
            403,
            "keys-proof-invalid",
            "The change is not signed by this account's identity for the stored keys.",
        ) from exc
    if (stored.x25519, stored.ed25519) != (body.x25519, body.ed25519):
        raise ProblemError(
            409,
            "identity-exists",
            "This account already has an identity; only its bundle and slots can change.",
        )
    await _keep_version(db, user.id, stored, current)
    return await _store(db, user, body)


async def _set_first_keys(
    db: AsyncSession, user: User, body: Keys, session: SessionRow
) -> StoredKeys:
    """Sets an identity on an account that has none (first setup, or after a reset)."""
    # An account's first keys take nothing from anybody; new ones in place of others are as good
    # as the session that makes them.
    user.keys_vouched = user.key_generation == 0 or assurance.vouches(user, session)
    if user.key_generation == 0 and await assurance.is_admin(db, user):
        # An emailed code is enough to make them.
        await second_step_notices.notify(db, user, "keys")
    user.key_generation += 1
    # Invitations now wait for an admin to wrap the project key to these keys; in an open
    # project, the server lets the person in itself once these keys are stored.
    await db.execute(
        update(Membership)
        .where(Membership.user_id == user.id, Membership.state == MembershipState.INVITED)
        .values(state=MembershipState.AWAITING_KEY)
    )
    await server.defer_admission(db, user.id)
    return await _store(db, user, body)


async def _store(db: AsyncSession, user: User, body: Keys) -> StoredKeys:
    """Stores the identity, bundle and slots of ``body`` and commits."""
    user.x25519_public = body.x25519
    user.ed25519_public = body.ed25519
    user.key_bundle = body.bundle
    user.keys_updated_at = now()
    await db.execute(delete(KeySlot).where(KeySlot.user_id == user.id))
    db.add_all(
        KeySlot(
            user_id=user.id,
            id=slot.id,
            kind=slot.kind,
            wrapped=slot.wrapped,
            credential_id=slot.credential_id,
            label=slot.label,
        )
        for slot in body.slots
    )
    await db.commit()
    return StoredKeys(
        x25519=body.x25519,
        ed25519=body.ed25519,
        bundle=body.bundle,
        slots=body.slots,
        key_generation=user.key_generation,
        updated_at=user.keys_updated_at,
    )


@me_router.post("/start-over")
async def start_over(
    body: StartOver, auth: SettingUpAuth, settings: AppSettings, db: Session
) -> StoredKeys:
    """Replace the account's identity with a new one, for a person who lost every way to unlock
    (no trusted device, no passkey, no device to approve this one): the email code that opened
    this session is all it takes, so the server cannot tell the person from someone who took over
    their mailbox. In end-to-end encrypted projects their memberships wait for an admin to
    confirm the new keys after comparing a safety code with them (`awaiting_key`); in open ones
    the server binds the new keys at once, but for an admin's, which wait until another admin or a
    superadmin says it was them (``policy.needs_confirmation``). The account's other sessions stay
    signed in and show a notice, and its address gets one (specs/ygg1 §10, §14.4).
    """
    user = await db.get_one(User, auth.user.id, with_for_update=True, populate_existing=True)
    stored = _identity(user)
    if stored is None:
        raise ProblemError(404, "keys-not-set", "This account has no identity keys yet.")
    if body.previous != user.keys_updated_at:
        raise ProblemError(
            409,
            "keys-changed",
            "The keys changed since this was prepared; start again from the latest.",
        )
    if body.x25519 == stored.x25519 or body.ed25519 == stored.ed25519:
        raise ProblemError(409, "identity-exists", "Starting over needs a new identity.")
    await reset_identity(db, user, actor_id=user.id, started_over_in=auth.session.id)
    result = await _set_first_keys(db, user, body, auth.session)
    if await server.admit_me(db, settings, user):
        await db.commit()
    return result


@me_router.get("")
async def get_keys(auth: SettingUpAuth, db: Session) -> StoredKeys:
    """The account's identity and key bundle with all its slots."""
    user = auth.user
    if user.x25519_public is None or user.ed25519_public is None or user.key_bundle is None:
        raise ProblemError(404, "keys-not-set", "This account has no identity keys yet.")
    slots = await db.scalars(select(KeySlot).where(KeySlot.user_id == user.id).order_by(KeySlot.id))
    return StoredKeys(
        x25519=user.x25519_public,
        ed25519=user.ed25519_public,
        bundle=user.key_bundle,
        slots=[
            Slot(
                id=s.id,
                kind=s.kind,
                wrapped=s.wrapped,
                credential_id=s.credential_id,
                label=s.label,
            )
            for s in slots
        ],
        key_generation=user.key_generation,
        updated_at=user.keys_updated_at or now(),
    )


async def _may_see_keys(db: AsyncSession, viewer_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    """The viewer is the account, or shares a project with it in which one of them is active:
    members see invitees and pending members, invitees see the members."""
    if viewer_id == user_id:
        return True
    mine = aliased(Membership)
    theirs = aliased(Membership)
    live = (MembershipState.INVITED, MembershipState.AWAITING_KEY, MembershipState.ACTIVE)
    shared = await db.scalar(
        select(mine.project_id)
        .join(theirs, theirs.project_id == mine.project_id)
        .where(
            mine.user_id == viewer_id,
            theirs.user_id == user_id,
            mine.state.in_(live),
            theirs.state.in_(live),
            or_(
                mine.state == MembershipState.ACTIVE,
                theirs.state == MembershipState.ACTIVE,
            ),
        )
        .limit(1)
    )
    return shared is not None


@users_router.get("/{user_id}/public-keys")
async def get_public_keys(user_id: uuid.UUID, auth: CurrentAuth, db: Session) -> PublicKeys:
    """Another account's public identity, for wrapping keys to it and checking safety codes.

    Only for the account itself and for people it shares a project with, where one of the two
    is an active member; anyone else gets 404.
    """
    user = await db.get(User, user_id)
    if (
        user is None
        or user.x25519_public is None
        or user.ed25519_public is None
        or not await _may_see_keys(db, auth.user.id, user_id)
    ):
        raise ProblemError(404, "not-found", "No such user, or the user has no keys yet.")
    return PublicKeys(
        user_id=user.id,
        x25519=user.x25519_public,
        ed25519=user.ed25519_public,
        fingerprint=fingerprint(user.x25519_public, user.ed25519_public),
        key_generation=user.key_generation,
    )
