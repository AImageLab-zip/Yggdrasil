"""Passkeys (WebAuthn, py_webauthn): registration, sign-in, listing and removal.

Credentials are discoverable and user-verifying, so sign-in needs no email: the authenticator
names the account. Each ceremony starts with an options call that stores a challenge for
``CEREMONY_TTL``; the matching verification consumes it whether or not it succeeds.

The browser adds the PRF extension itself; the server only records whether the authenticator
reported PRF support at registration (``clientExtensionResults.prf.enabled``).
"""

import base64
import uuid
from collections.abc import Iterable
from datetime import datetime, timedelta
from typing import Annotated, Any

from fastapi import APIRouter, Request, Response
from pydantic import StringConstraints
from sqlalchemy import and_, delete, select
from sqlalchemy.ext.asyncio import AsyncSession
from webauthn import (
    generate_authentication_options,
    generate_registration_options,
    verify_authentication_response,
    verify_registration_response,
)
from webauthn.helpers import base64url_to_bytes, options_to_json_dict
from webauthn.helpers.exceptions import WebAuthnException
from webauthn.helpers.structs import (
    AuthenticatorSelectionCriteria,
    PublicKeyCredentialDescriptor,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

from ygg_api.auth import assurance, keys, ratelimit, second_step_notices
from ygg_api.auth.models import (
    CeremonyKind,
    KeyBundleVersion,
    KeySlot,
    Passkey,
    SignInMethod,
    User,
    WebAuthnChallenge,
)
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.sessions import (
    AppSettings,
    Auth,
    CurrentAuth,
    SettingUpAuth,
    client_network,
    ensure_active,
    now,
    revoke_passkey_sessions,
    start_session,
)
from ygg_api.auth.users import Me
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.schema import ApiModel, Base64Bytes, byte_length
from ygg_api.settings import Settings

CEREMONY_TTL = timedelta(minutes=5)
MAX_TRANSPORTS = 8

auth_router = APIRouter(prefix="/auth/passkey", tags=["auth"])
me_router = APIRouter(prefix="/me/passkeys", tags=["me"])


class CeremonyOptions(ApiModel):
    challenge_id: uuid.UUID
    """Pass it back with the credential."""
    options: dict[str, Any]
    """WebAuthn options JSON (`PublicKeyCredentialCreationOptionsJSON` or
    `PublicKeyCredentialRequestOptionsJSON`)."""


class PasskeyRegistration(ApiModel):
    challenge_id: uuid.UUID
    credential: dict[str, Any]
    """`RegistrationResponseJSON` from the browser."""
    name: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)] | None
    ) = None
    """A label for the account's passkey list."""


class PasskeyAssertion(ApiModel):
    challenge_id: uuid.UUID
    credential: dict[str, Any]
    """`AuthenticationResponseJSON` from the browser."""


class PasskeyCredential(ApiModel):
    id: uuid.UUID
    credential_id: Base64Bytes
    """Raw WebAuthn credential ID, matching `credentialId` of the account's `passkey-prf` slots."""
    name: str | None
    aaguid: str
    """Authenticator model identifier (all zeros when the authenticator withholds it)."""
    prf: bool
    """The authenticator supports the PRF extension, so it can unlock keys."""
    backed_up: bool
    """The credential is synced (a multi-device passkey)."""
    created_at: datetime
    last_used_at: datetime | None
    removable: bool
    """This session may delete it (`DELETE /v1/me/passkeys/{id}`; review finding G2-L5)."""

    @classmethod
    def of(cls, row: Passkey, *, removable: bool) -> PasskeyCredential:
        return cls(
            id=row.id,
            credential_id=row.credential_id,
            name=row.name,
            aaguid=row.aaguid,
            prf=row.prf,
            backed_up=row.backed_up,
            created_at=row.created_at,
            last_used_at=row.last_used_at,
            removable=removable,
        )


def _invalid(detail: str = "The passkey response could not be verified.") -> ProblemError:
    return ProblemError(400, "passkey-invalid", detail)


async def _new_challenge(
    db: AsyncSession, kind: CeremonyKind, challenge: bytes, user_id: uuid.UUID | None
) -> uuid.UUID:
    row = WebAuthnChallenge(
        id=uuid.uuid7(),
        kind=kind,
        challenge=challenge,
        user_id=user_id,
        expires_at=now() + CEREMONY_TTL,
    )
    db.add(row)
    await db.commit()
    return row.id


async def _take_challenge(
    db: AsyncSession, challenge_id: uuid.UUID, kind: CeremonyKind, user_id: uuid.UUID | None
) -> bytes:
    """Consume a pending challenge (committed, so it cannot be replayed)."""
    challenge: bytes | None = await db.scalar(
        delete(WebAuthnChallenge)
        .where(
            WebAuthnChallenge.id == challenge_id,
            WebAuthnChallenge.kind == kind,
            WebAuthnChallenge.user_id.is_not_distinct_from(user_id),
            WebAuthnChallenge.expires_at > now(),
        )
        .returning(WebAuthnChallenge.challenge)
    )
    await db.commit()
    if challenge is None:
        raise _invalid("The challenge is unknown or expired; start again.")
    return challenge


def _timeout_ms() -> int:
    return int(CEREMONY_TTL.total_seconds() * 1000)


# --- Registration (signed in) ------------------------------------------------------------------


class KeysProof(ApiModel):
    keys_proof: Annotated[Base64Bytes, byte_length(64, 64)] | None = None
    """The account's identity's signature of an unchanged bundle (specs/ygg1 §11.5, the stored keys
    as both the previous and the next), sent when they are unlocked: it shows that more than the
    mailbox stands behind this request."""


@me_router.post("/options")
async def start_passkey_registration(
    auth: SettingUpAuth, db: Session, settings: AppSettings, body: KeysProof | None = None
) -> CeremonyOptions:
    """Start registering a passkey. With the second sign-in step on, which a passkey passes, it
    needs that step passed in the last minutes (403 `second-step-required`).

    An authenticator keeps one passkey for the account: making it again replaces the one it had. So
    while a key slot names a passkey that was removed here, which still opens the keys, this needs
    the keys open (`keysProof`, 409 `unlock-first`), or it could take the only way to them."""
    assurance.require_recent(auth.user, auth.session)
    if await _slots_without_passkey(db, auth.user.id):
        proof = body.keys_proof if body is not None else None
        if proof is None or not await keys.proves(db, auth.user, proof):
            raise ProblemError(
                409,
                "unlock-first",
                "Open your keys first: a passkey removed here may still open them, and adding it "
                "again replaces it.",
            )
    existing = await db.scalars(
        select(Passkey.credential_id).where(Passkey.user_id == auth.user.id)
    )
    options = generate_registration_options(
        rp_id=settings.webauthn_rp_id,
        rp_name=settings.webauthn_rp_name,
        user_id=auth.user.id.bytes,
        user_name=auth.user.email,
        timeout=_timeout_ms(),
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.REQUIRED,
            user_verification=UserVerificationRequirement.REQUIRED,
        ),
        exclude_credentials=[PublicKeyCredentialDescriptor(id=c) for c in existing],
    )
    challenge_id = await _new_challenge(db, CeremonyKind.REGISTER, options.challenge, auth.user.id)
    return CeremonyOptions(challenge_id=challenge_id, options=options_to_json_dict(options))


@me_router.post("", status_code=201)
async def register_passkey(
    body: PasskeyRegistration, auth: SettingUpAuth, db: Session, settings: AppSettings
) -> PasskeyCredential:
    """Finish registering a passkey. The account is emailed: until its second step is on, an emailed
    code is enough to come here."""
    assurance.require_recent(auth.user, auth.session)
    challenge = await _take_challenge(db, body.challenge_id, CeremonyKind.REGISTER, auth.user.id)
    try:
        verified = verify_registration_response(
            credential=body.credential,
            expected_challenge=challenge,
            expected_rp_id=settings.webauthn_rp_id,
            expected_origin=settings.web_origins,
            require_user_verification=True,
        )
    except WebAuthnException as exc:
        raise _invalid() from exc

    taken = await db.scalar(
        select(Passkey.id).where(Passkey.credential_id == verified.credential_id)
    )
    if taken is not None or await _named_by_a_slot(db, verified.credential_id):
        raise ProblemError(409, "passkey-exists", "This passkey is already registered.")
    row = Passkey(
        id=uuid.uuid7(),
        user_id=auth.user.id,
        credential_id=verified.credential_id,
        public_key=verified.credential_public_key,
        sign_count=verified.sign_count,
        transports=_transports(body.credential),
        aaguid=verified.aaguid,
        backed_up=verified.credential_backed_up,
        prf=_prf_enabled(body.credential),
        name=body.name,
        created_at=now(),
        session_id=auth.session.id,
    )
    # The step may have been turned on, and this session ended, while the browser asked for it.
    user = await db.get_one(User, auth.user.id, with_for_update=True, populate_existing=True)
    session = await db.get_one(
        SessionRow, auth.session.id, with_for_update=True, populate_existing=True
    )
    if session.revoked_at is not None:
        raise ProblemError(401, "unauthenticated", "Sign in again.")
    assurance.require_recent(user, session)
    db.add(row)
    await second_step_notices.notify(db, user, "passkey-added", names=names_of([row]))
    await db.commit()
    return PasskeyCredential.of(row, removable=await _may_remove(db, auth, row.id))


# --- Confirmation (step-up) -----------------------------------------------------------------------


@me_router.post("/confirm/options")
async def start_passkey_confirmation(
    auth: SettingUpAuth, db: Session, settings: AppSettings
) -> CeremonyOptions:
    """Start confirming a sensitive action with one of the caller's own passkeys (a step-up:
    the person at the keyboard proves it is them now). The assertion goes with the action's
    request, which checks it with `confirm_with_passkey`."""
    existing = list(
        await db.scalars(select(Passkey.credential_id).where(Passkey.user_id == auth.user.id))
    )
    if not existing:
        raise ProblemError(409, "no-passkey", "Register a passkey first.")
    options = generate_authentication_options(
        rp_id=settings.webauthn_rp_id,
        timeout=_timeout_ms(),
        allow_credentials=[PublicKeyCredentialDescriptor(id=c) for c in existing],
        user_verification=UserVerificationRequirement.REQUIRED,
    )
    challenge_id = await _new_challenge(
        db, CeremonyKind.AUTHENTICATE, options.challenge, auth.user.id
    )
    return CeremonyOptions(challenge_id=challenge_id, options=options_to_json_dict(options))


async def confirm_with_passkey(
    db: AsyncSession, user: User, assertion: PasskeyAssertion | None, settings: Settings
) -> uuid.UUID:
    """Check a fresh assertion by one of `user`'s passkeys over a challenge issued to them by
    `start_passkey_confirmation` (403 `confirmation-required` without one), and say which. Commits
    the used challenge, so an assertion confirms one action."""
    if assertion is None:
        raise ProblemError(403, "confirmation-required", "Confirm this action with your passkey.")
    challenge = await _take_challenge(
        db, assertion.challenge_id, CeremonyKind.AUTHENTICATE, user.id
    )
    owner, passkey = await _verify_assertion(db, assertion.credential, challenge, settings)
    if owner.id != user.id:
        raise _invalid("This passkey belongs to another account.")
    return passkey.id


def names_of(passkeys: Iterable[Passkey]) -> list[str]:
    """The passkeys as an email about them names them: by the label they were given, if any."""
    return [passkey.name or "" for passkey in passkeys]


async def shown_in(db: AsyncSession, session: SessionRow) -> set[uuid.UUID]:
    """The passkeys whoever holds ``session`` has: the one that opened it, and those registered in
    it."""
    registered = await db.scalars(
        select(Passkey.id).where(
            Passkey.user_id == session.user_id, Passkey.session_id == session.id
        )
    )
    return {*registered, *([session.passkey_id] if session.passkey_id else [])}


async def drop_others(
    db: AsyncSession, user: User, shown: set[uuid.UUID], *, by_keys: bool
) -> tuple[set[uuid.UUID], list[str]]:
    """Remove the account's passkeys but those in ``shown``, and with ``by_keys`` those that open
    its keys, which whoever asks has just shown: any of the others may be somebody else's, who may
    have made the keys too. Returns the ones kept and the
    names of the ones removed. Their sessions are the caller's to end."""
    if by_keys:
        shown = shown | await _unlocking_passkeys(db, user.id)
    # Locked first: a sign-in with one of them is then over, or finds it gone.
    rows = list(
        await db.scalars(
            select(Passkey).where(Passkey.user_id == user.id).order_by(Passkey.id).with_for_update()
        )
    )
    dropped = [row for row in rows if row.id not in shown]
    await db.execute(delete(Passkey).where(Passkey.id.in_([row.id for row in dropped])))
    return {row.id for row in rows} & shown, names_of(dropped)


async def _slots_without_passkey(db: AsyncSession, user_id: uuid.UUID) -> bool:
    """Whether a key slot of the account names a passkey it no longer has."""
    registered = select(Passkey.credential_id).where(Passkey.user_id == user_id)
    found = await db.scalar(
        select(KeySlot.id)
        .where(
            KeySlot.user_id == user_id,
            KeySlot.credential_id.is_not(None),
            KeySlot.credential_id.not_in(registered),
        )
        .limit(1)
    )
    return found is not None


async def _named_by_a_slot(db: AsyncSession, credential_id: bytes) -> bool:
    """Whether a `passkey-prf` slot names this credential ID: a slot of any account's key
    bundle, or of the bundles kept for `ygg-admin restore-keys` (review finding R1-L4).

    A slot outlives its passkey (deleted while the keys are locked, or by a superadmin), and
    `_unlocking_passkeys` matches slots to passkeys by credential ID. A credential registered
    later under that ID would pass for the one the identity gave the slot to, and so delete the
    account's other passkeys from a mailbox (G2-L5). Authenticators draw a new credential ID at
    each registration, so an honest one never meets this refusal.
    """
    in_slots = await db.scalar(
        select(KeySlot.id).where(KeySlot.credential_id == credential_id).limit(1)
    )
    if in_slots is not None:
        return True
    encoded = base64.b64encode(credential_id).decode("ascii")
    kept = await db.scalar(
        select(KeyBundleVersion.id)
        .where(KeyBundleVersion.slots.contains([{"credentialId": encoded}]))
        .limit(1)
    )
    return kept is not None


def _transports(credential: dict[str, Any]) -> list[str]:
    response = credential.get("response")
    values = response.get("transports") if isinstance(response, dict) else None
    if not isinstance(values, list):
        return []
    return [v for v in values if isinstance(v, str) and len(v) <= 32][:MAX_TRANSPORTS]


def _prf_enabled(credential: dict[str, Any]) -> bool:
    results = credential.get("clientExtensionResults")
    prf = results.get("prf") if isinstance(results, dict) else None
    return isinstance(prf, dict) and prf.get("enabled") is True


@me_router.get("")
async def list_passkeys(auth: SettingUpAuth, db: Session) -> list[PasskeyCredential]:
    """The account's passkeys, oldest first."""
    rows = list(
        await db.scalars(
            select(Passkey).where(Passkey.user_id == auth.user.id).order_by(Passkey.id)
        )
    )
    unlocking = await _unlocking_passkeys(db, auth.user.id)
    return [
        PasskeyCredential.of(row, removable=_removable(auth, unlocking, row.id)) for row in rows
    ]


async def _unlocking_passkeys(db: AsyncSession, user_id: uuid.UUID) -> set[uuid.UUID]:
    """The account's passkeys that hold a `passkey-prf` slot of its key bundle: they unlock the
    keys, and only a change signed by the identity adds such a slot (specs/ygg1 §11.5)."""
    return set(
        await db.scalars(
            select(Passkey.id)
            .join(
                KeySlot,
                and_(
                    KeySlot.user_id == Passkey.user_id,
                    KeySlot.credential_id == Passkey.credential_id,
                ),
            )
            .where(Passkey.user_id == user_id)
        )
    )


def _removable(auth: Auth, unlocking: set[uuid.UUID], passkey_id: uuid.UUID) -> bool:
    """Whether this session may delete the passkey (review finding G2-L5).

    An emailed code never may: a mailbox alone must not take away the account's passkeys. A
    passkey session may delete the passkey that opened it; any other only if no passkey of the
    account unlocks the keys, or if the session's own passkey does. A mailbox can register a
    passkey of its own, but cannot give it a key slot.
    """
    if auth.session.method is not SignInMethod.PASSKEY:
        return False
    current = auth.session.passkey_id
    return not unlocking or (current is not None and current in unlocking | {passkey_id})


async def _may_remove(db: AsyncSession, auth: Auth, passkey_id: uuid.UUID) -> bool:
    return _removable(auth, await _unlocking_passkeys(db, auth.user.id), passkey_id)


@me_router.delete("/{passkey_id}", status_code=204, response_class=Response)
async def delete_passkey(passkey_id: uuid.UUID, auth: CurrentAuth, db: Session) -> Response:
    """Remove a passkey from the account and end the sessions it opened (the current one
    included). Key-bundle slots are the client's to update (a signed change, specs/ygg1 §11.5).

    Needs a session opened with a passkey: the one being removed, or one that unlocks the keys
    while any passkey of the account does (review finding G2-L5); otherwise 403
    `passkey-session-required`.
    """
    if not await _may_remove(db, auth, passkey_id):
        raise ProblemError(
            403,
            "passkey-session-required",
            "Sign in with a passkey that unlocks your keys to delete passkeys.",
        )
    user = await db.get_one(User, auth.user.id, with_for_update=True, populate_existing=True)
    assurance.require_recent(user, auth.session)
    if user.second_step_at is not None and user.totp_secret is None:
        others = await db.scalar(
            select(Passkey.id).where(Passkey.user_id == user.id, Passkey.id != passkey_id).limit(1)
        )
        if others is None:
            raise ProblemError(
                409,
                "last-second-step",
                "This passkey is your second sign-in step: set up an authenticator app first.",
            )
    await revoke_passkey_sessions(db, auth.user.id, passkey_id)
    deleted = await db.scalar(
        delete(Passkey)
        .where(Passkey.id == passkey_id, Passkey.user_id == auth.user.id)
        .returning(Passkey)
    )
    if deleted is None:
        raise ProblemError(404, "not-found", "No such passkey.")
    await second_step_notices.notify(db, user, "passkey-removed", names=names_of([deleted]))
    await db.commit()
    return Response(status_code=204)


PasskeyName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]


class PasskeyRename(ApiModel):
    name: PasskeyName
    """The passkey's new label in the account's list."""


@me_router.patch("/{passkey_id}")
async def rename_passkey(
    passkey_id: uuid.UUID, body: PasskeyRename, auth: CurrentAuth, db: Session
) -> PasskeyCredential:
    """Rename one of the account's passkeys (its label only: nothing about keys changes)."""
    row = await db.scalar(
        select(Passkey).where(Passkey.id == passkey_id, Passkey.user_id == auth.user.id)
    )
    if row is None:
        raise ProblemError(404, "not-found", "No such passkey.")
    row.name = body.name
    await db.commit()
    await db.refresh(row)
    return PasskeyCredential.of(row, removable=await _may_remove(db, auth, row.id))


# --- Sign-in ------------------------------------------------------------------------------------


@auth_router.post("/options")
async def start_passkey_sign_in(
    request: Request, db: Session, settings: AppSettings
) -> CeremonyOptions:
    """Start signing in with a passkey (any discoverable credential of this site)."""
    await ratelimit.hit(
        db, settings, "passkey-options-ip", client_network(request), settings.auth_requests_per_ip
    )
    options = generate_authentication_options(
        rp_id=settings.webauthn_rp_id,
        timeout=_timeout_ms(),
        user_verification=UserVerificationRequirement.REQUIRED,
    )
    challenge_id = await _new_challenge(db, CeremonyKind.AUTHENTICATE, options.challenge, None)
    return CeremonyOptions(challenge_id=challenge_id, options=options_to_json_dict(options))


@auth_router.post("/verify")
async def finish_passkey_sign_in(
    body: PasskeyAssertion,
    request: Request,
    response: Response,
    db: Session,
    settings: AppSettings,
) -> Me:
    """Finish signing in with a passkey; opens a session."""
    challenge = await _take_challenge(db, body.challenge_id, CeremonyKind.AUTHENTICATE, None)
    user, passkey = await _verify_assertion(db, body.credential, challenge, settings)
    ensure_active(user)
    me = await start_session(
        db, request, response, user, SignInMethod.PASSKEY, settings, passkey_id=passkey.id
    )
    await db.commit()
    return me


def _b64url(value: object) -> bytes:
    if not isinstance(value, str):
        raise _invalid()
    try:
        return base64url_to_bytes(value)
    except ValueError as exc:
        raise _invalid() from exc


async def _verify_assertion(
    db: AsyncSession, credential: dict[str, Any], challenge: bytes, settings: Settings
) -> tuple[User, Passkey]:
    raw_id = _b64url(credential.get("rawId"))
    named = Passkey.credential_id == raw_id
    user = await assurance.lock(db, select(Passkey.user_id).where(named))
    passkey = await db.scalar(
        select(Passkey).where(named).with_for_update().execution_options(populate_existing=True)
    )
    if passkey is None or user is None:
        raise _invalid("This passkey is not registered.")
    try:
        verified = verify_authentication_response(
            credential=credential,
            expected_challenge=challenge,
            expected_rp_id=settings.webauthn_rp_id,
            expected_origin=settings.web_origins,
            credential_public_key=passkey.public_key,
            credential_current_sign_count=passkey.sign_count,
            require_user_verification=True,
        )
    except WebAuthnException as exc:
        raise _invalid() from exc
    response = credential.get("response")
    handle = response.get("userHandle") if isinstance(response, dict) else None
    if handle is not None and _b64url(handle) != passkey.user_id.bytes:
        raise _invalid()
    passkey.sign_count = verified.new_sign_count
    passkey.backed_up = verified.credential_backed_up
    passkey.last_used_at = now()
    return user, passkey
