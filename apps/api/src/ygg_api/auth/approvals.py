"""Device approval (specs/ygg1 §11.6): a trusted device hands the bundle key to a new
device of the same account, through the server, which relays public values and one HPKE
ciphertext.

1. The new device (signed in with an email code, keys locked) creates a request with the ID it
   drew and its commitment; the server gives it a short code, which it shows with a QR code.
2. A trusted device of the account looks the request up by that code and sends its nonce.
3. The new device reveals its ephemeral public key; both show a 6-digit code.
4. Once the person confirms the codes match, the trusted device sends the bundle key sealed to
   that public key; the new device opens it and adds its own device slot (a signed bundle
   update, ``PUT /v1/me/keys``), then deletes the request.

Each step happens once, in this order, and only within the account: the new device's session
reveals, another session of the account sends the nonce and the key. Requests expire after
``APPROVAL_TTL``; an identity reset deletes them.
"""

import hashlib
import secrets
import uuid
from datetime import datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Response
from pydantic import Field
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth.models import DeviceApproval as ApprovalRow
from ygg_api.auth.models import User
from ygg_api.auth.sessions import Auth, SettingUpAuth, now
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.schema import UUID7, ApiModel, Base64Bytes, byte_length

router = APIRouter(prefix="/me/device-approvals", tags=["me"])

APPROVAL_TTL = timedelta(minutes=10)
MAX_PENDING = 5
"""Live requests per account."""
CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
"""Crockford's base32: no I, L, O or U to misread."""
CODE_LENGTH = 8
SEALED_BYTES = 80
"""An HPKE-sealed 32-byte key (specs/ygg1 §6)."""

Bytes32 = Annotated[Base64Bytes, byte_length(32, 32)]


class DeviceApprovalRequest(ApiModel):
    id: UUID7
    """The request ID the new device drew; its commitment and the sealed key bind it."""
    commitment: Bytes32
    """`H("YGG1-APPROVE" ‖ u8(1) ‖ userId ‖ requestId ‖ publicKey)` (specs/ygg1 §11.6)."""


class DeviceApprovalLookup(ApiModel):
    code: Annotated[str, Field(min_length=1, max_length=32)]
    """The short code the new device shows; case, spaces and dashes are ignored."""


class DeviceApprovalNonce(ApiModel):
    nonce: Bytes32


class DeviceApprovalReveal(ApiModel):
    public_key: Bytes32


class DeviceApprovalKey(ApiModel):
    wrapped: Annotated[Base64Bytes, byte_length(SEALED_BYTES, SEALED_BYTES)]
    """The bundle key sealed to the revealed key, purpose `device-approval` (specs/ygg1 §6.1)."""


class DeviceApproval(ApiModel):
    id: uuid.UUID
    code: str
    """Eight characters of Crockford's base32, shown as two groups of four."""
    commitment: Base64Bytes
    nonce: Base64Bytes | None
    public_key: Base64Bytes | None
    wrapped: Base64Bytes | None
    mine: bool
    """This session created the request (the new device)."""
    created_at: datetime
    expires_at: datetime


def _view(row: ApprovalRow, auth: Auth) -> DeviceApproval:
    return DeviceApproval(
        id=row.id,
        code=row.code,
        commitment=row.commitment,
        nonce=row.nonce,
        public_key=row.public_key,
        wrapped=row.wrapped,
        mine=row.session_id == auth.session.id,
        created_at=row.created_at,
        expires_at=row.expires_at,
    )


def normalize_code(code: str) -> str:
    """The code as stored: upper case, without spaces or dashes, the look-alikes of Crockford's
    base32 mapped (O to 0, I and L to 1)."""
    cleaned = "".join(c for c in code.upper() if c not in " -\t")
    return cleaned.translate(str.maketrans("OIL", "011"))


def _new_code() -> str:
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LENGTH))


def _commitment(user_id: uuid.UUID, request_id: uuid.UUID, public_key: bytes) -> bytes:
    return hashlib.sha256(
        b"YGG1-APPROVE\x01" + user_id.bytes + request_id.bytes + public_key
    ).digest()


async def _live(
    db: AsyncSession, auth: Auth, approval_id: uuid.UUID, *, lock: bool = False
) -> ApprovalRow:
    query = select(ApprovalRow).where(
        ApprovalRow.id == approval_id,
        ApprovalRow.user_id == auth.user.id,
        ApprovalRow.expires_at > now(),
    )
    row = await db.scalar(query.with_for_update() if lock else query)
    if row is None:
        raise ProblemError(404, "not-found", "No such device approval, or it expired.")
    return row


def _out_of_order(detail: str) -> ProblemError:
    return ProblemError(409, "approval-state", detail)


@router.post("", status_code=201)
async def create_approval(
    body: DeviceApprovalRequest, auth: SettingUpAuth, db: Session
) -> DeviceApproval:
    """A new device asks a trusted device of the account for the keys (step 1)."""
    user = await db.get_one(User, auth.user.id, with_for_update=True, populate_existing=True)
    if user.x25519_public is None:
        raise ProblemError(404, "keys-not-set", "This account has no identity keys yet.")
    await db.execute(
        delete(ApprovalRow).where(ApprovalRow.user_id == user.id, ApprovalRow.expires_at <= now())
    )
    pending = await db.scalar(select(func.count()).where(ApprovalRow.user_id == user.id))
    if (pending or 0) >= MAX_PENDING:
        raise ProblemError(
            429, "too-many-approvals", "Too many devices are waiting; cancel one or wait."
        )
    if await db.get(ApprovalRow, body.id) is not None:
        raise ProblemError(409, "id-taken", "This request ID is already in use.")
    taken = set(await db.scalars(select(ApprovalRow.code).where(ApprovalRow.user_id == user.id)))
    code = _new_code()
    while code in taken:
        code = _new_code()
    row = ApprovalRow(
        id=body.id,
        user_id=user.id,
        session_id=auth.session.id,
        code=code,
        commitment=body.commitment,
        expires_at=now() + APPROVAL_TTL,
    )
    db.add(row)
    await db.flush()
    await db.refresh(row)
    view = _view(row, auth)
    await db.commit()
    return view


@router.post("/lookup")
async def lookup_approval(
    body: DeviceApprovalLookup, auth: SettingUpAuth, db: Session
) -> DeviceApproval:
    """A trusted device finds the request whose code the person typed (or opened by QR code)."""
    row = await db.scalar(
        select(ApprovalRow).where(
            ApprovalRow.user_id == auth.user.id,
            ApprovalRow.code == normalize_code(body.code),
            ApprovalRow.expires_at > now(),
        )
    )
    if row is None:
        raise ProblemError(404, "not-found", "No device of this account shows this code.")
    return _view(row, auth)


@router.get("/{approval_id}")
async def get_approval(approval_id: uuid.UUID, auth: SettingUpAuth, db: Session) -> DeviceApproval:
    """The request as it stands, for either device to follow."""
    return _view(await _live(db, auth, approval_id), auth)


@router.post("/{approval_id}/nonce")
async def send_nonce(
    approval_id: uuid.UUID, body: DeviceApprovalNonce, auth: SettingUpAuth, db: Session
) -> DeviceApproval:
    """The trusted device's nonce, once it has read the commitment (step 2)."""
    row = await _live(db, auth, approval_id, lock=True)
    if row.session_id == auth.session.id:
        raise _out_of_order("A device cannot approve itself.")
    if row.nonce is not None:
        raise _out_of_order("Another device already answered this request.")
    row.nonce = body.nonce
    row.approver_session_id = auth.session.id
    view = _view(row, auth)
    await db.commit()
    return view


@router.post("/{approval_id}/reveal")
async def reveal_key(
    approval_id: uuid.UUID, body: DeviceApprovalReveal, auth: SettingUpAuth, db: Session
) -> DeviceApproval:
    """The new device reveals its public key, once it has the nonce (step 3)."""
    row = await _live(db, auth, approval_id, lock=True)
    if row.session_id != auth.session.id:
        raise _out_of_order("Only the device that asked reveals its key.")
    if row.nonce is None or row.public_key is not None:
        raise _out_of_order("The key is revealed once, after the other device's nonce.")
    if _commitment(auth.user.id, row.id, body.public_key) != row.commitment:
        raise ProblemError(422, "commitment-mismatch", "The key does not match its commitment.")
    row.public_key = body.public_key
    view = _view(row, auth)
    await db.commit()
    return view


@router.post("/{approval_id}/approve")
async def approve(
    approval_id: uuid.UUID, body: DeviceApprovalKey, auth: SettingUpAuth, db: Session
) -> DeviceApproval:
    """The trusted device sends the sealed bundle key, once the person confirmed the codes
    match (step 4)."""
    row = await _live(db, auth, approval_id, lock=True)
    if row.approver_session_id != auth.session.id:
        raise _out_of_order("Only the device that sent the nonce approves.")
    if row.public_key is None or row.wrapped is not None:
        raise _out_of_order("The key is sent once, after the other device revealed its own.")
    row.wrapped = body.wrapped
    view = _view(row, auth)
    await db.commit()
    return view


@router.delete("/{approval_id}", status_code=204, response_class=Response)
async def cancel_approval(approval_id: uuid.UUID, auth: SettingUpAuth, db: Session) -> Response:
    """Cancel a request (either device), or delete it once the new device has its keys."""
    await db.execute(
        delete(ApprovalRow).where(
            ApprovalRow.id == approval_id, ApprovalRow.user_id == auth.user.id
        )
    )
    await db.commit()
    return Response(status_code=204)
