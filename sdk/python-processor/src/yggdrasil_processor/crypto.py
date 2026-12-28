"""YGG1 (specs/ygg1): object keys, asset containers, small objects and HPKE key sealing (part 1),
and what a processor needs of key management (part 2): epoch secrets, the wrap chain and the
signed project log. YGG1 1.1 adds context-bound small objects (version 2), grants and wraps bound
to the log root, key modes by writer, processor output signatures and log trust anchors. The
Python twin of ``packages/crypto``; both pass the shared test vectors.

Primitives come from PyNaCl (libsodium: XChaCha20-Poly1305, BLAKE2b, X25519, Ed25519) and pyca
``cryptography`` (SHA-256, HKDF, HPKE). Every failure raises :class:`Ygg1Error`.
"""

from __future__ import annotations

import hashlib
import hmac
import itertools
import os
import re
import time
import uuid
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Literal

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.hpke import AEAD, KDF, KEM, Suite
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from nacl import bindings
from nacl.encoding import RawEncoder
from nacl.exceptions import BadSignatureError, CryptoError
from nacl.hash import blake2b
from nacl.signing import SigningKey, VerifyKey

__all__ = [
    "BOUND_OBJECT_VERSION",
    "BOUND_PURPOSES",
    "BOUND_TYPES",
    "CHUNK_SIZE",
    "EXPORT_PURPOSES",
    "HEADER_BYTES",
    "KEY_BYTES",
    "NO_PARAMETERS_HASH",
    "SEALED_KEY_BYTES",
    "TAG_BYTES",
    "AnnotationSignature",
    "AnnotationSigner",
    "AssetDecryptor",
    "AssetHeader",
    "BoundContext",
    "BytesLike",
    "ChainEntry",
    "EntriesDigest",
    "EpochEntry",
    "EpochKey",
    "EpochWrap",
    "ErrorCode",
    "ExportStatement",
    "FieldValue",
    "FormerAdmin",
    "GrantsDigest",
    "Invitation",
    "JobStatement",
    "KeyMode",
    "LogState",
    "Member",
    "ObjectKind",
    "Output",
    "OutputType",
    "ProcessorClaim",
    "ProcessorEntry",
    "Record",
    "RetiredKey",
    "SnapshotEntry",
    "SnapshotStatement",
    "StatementGrant",
    "StatementParameters",
    "StatementTarget",
    "StoredKeys",
    "StoredSlot",
    "Writer",
    "Ygg1Error",
    "annotation_message",
    "annotation_signer",
    "bound_aad",
    "bundle_update_message",
    "check_key_mode",
    "check_not_after_removal",
    "decode_export_statement",
    "decode_job_statement",
    "decode_processor_claim",
    "decode_record",
    "decode_snapshot_statement",
    "decrypt_asset",
    "decrypt_asset_stream",
    "decrypt_chunk",
    "derive_object_key",
    "encode_bound_context",
    "encode_export_statement",
    "encode_job_statement",
    "encode_keys",
    "encode_processor_claim",
    "encode_record",
    "encode_snapshot_statement",
    "encrypt_asset",
    "entries_digest",
    "epoch_secret",
    "grants_digest",
    "key_id",
    "keys_digest",
    "open_bound_object",
    "open_epoch_chain",
    "open_key",
    "open_session_message",
    "open_small_object",
    "output_message",
    "parameters_hash",
    "parse_asset_header",
    "public_key_of",
    "random_object_key",
    "record_hash",
    "replay_log",
    "seal_bound_object",
    "seal_key",
    "seal_session_message",
    "seal_small_object",
    "session_key",
    "sign_annotation",
    "sign_export_statement",
    "sign_job_statement",
    "sign_output",
    "sign_processor_claim",
    "sign_record",
    "sign_snapshot_statement",
    "statement_hash",
    "statement_parameters",
    "uuid7",
    "verify_annotation",
    "verify_bundle_update",
    "verify_epoch_record",
    "verify_export_statement",
    "verify_job_statement",
    "verify_output",
    "verify_output_signature",
    "verify_processor_claim",
    "verify_record",
    "verify_snapshot_statement",
]

KeyMode = Literal["derived", "sealed"]
BytesLike = bytes | bytearray | memoryview
ErrorCode = Literal["invalid-argument", "malformed", "authentication-failed", "rejected"]

KEY_BYTES = 32
MAGIC = b"YGG1"
VERSION = 1
CHUNK_SIZE = 65536
TAG_BYTES = 16
HEADER_BYTES = 37
NONCE_PREFIX_BYTES = 15
MAX_EPOCH = 0xFFFF_FFFF
MAX_PLAINTEXT_LENGTH = 2**53 - 1

SMALL_OBJECT_VERSION = 1
SMALL_NONCE_BYTES = 24
SMALL_OVERHEAD = 1 + SMALL_NONCE_BYTES + TAG_BYTES

PUBLIC_KEY_BYTES = 32
ROOT_BYTES = 32
BOUND_PURPOSES = frozenset({"bound-object-key-grant", "bound-epoch-key", "export-key-grant"})
"""Purposes whose ``info`` ends with the project's log root (§6.1, YGG1 1.1; the export grant of
1.2 adds the export ID after it)."""
EXPORT_PURPOSES = frozenset({"export-key-grant"})
"""Purposes whose ``info`` ends with the root and an export ID (§6.1, YGG1 1.2)."""
"""Purposes whose ``info`` ends with the project's log root (§6.1, YGG1 1.1)."""
ENC_BYTES = 32
SEALED_KEY_BYTES = ENC_BYTES + KEY_BYTES + TAG_BYTES

_KEY_MODE_CODES: dict[str, int] = {"derived": 1, "sealed": 2}
_UUIDV7 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_LABEL = re.compile(r"[a-z0-9-]{1,32}")
_OBJECT_KEY_LABEL = b"YGG1 object-key"
_SUITE = Suite(KEM.X25519, KDF.HKDF_SHA256, AEAD.CHACHA20_POLY1305)


class Ygg1Error(Exception):
    """A YGG1 failure (specs/ygg1 §5). Every failure is fatal."""

    def __init__(self, code: ErrorCode, message: str) -> None:
        super().__init__(message)
        self.code: ErrorCode = code


def _invalid(message: str) -> Ygg1Error:
    return Ygg1Error("invalid-argument", message)


def _malformed(message: str) -> Ygg1Error:
    return Ygg1Error("malformed", message)


def _rejected(message: str) -> Ygg1Error:
    return Ygg1Error("rejected", message)


def _require_bytes(value: object, length: int, what: str) -> bytes:
    if not isinstance(value, (bytes, bytearray, memoryview)) or len(value) != length:
        raise _invalid(f"{what} must be {length} bytes")
    return bytes(value)


def _is_uint(value: object, maximum: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= maximum


def _id_bytes(object_id: str | uuid.UUID) -> bytes:
    text = str(object_id) if isinstance(object_id, uuid.UUID) else object_id
    if not isinstance(text, str) or not _UUIDV7.fullmatch(text):
        raise _invalid("object IDs must be canonical lowercase UUIDv7")
    return uuid.UUID(text).bytes


def _sha256(data: bytes) -> bytes:
    digest = hashes.Hash(hashes.SHA256())
    digest.update(data)
    return digest.finalize()


def uuid7() -> str:
    """A new UUIDv7 (RFC 9562 §5.7) in canonical lowercase form, without stdlib ``uuid.uuid7``."""
    raw = bytearray((time.time_ns() // 1_000_000 % 2**48).to_bytes(6, "big") + os.urandom(10))
    raw[6] = 0x70 | (raw[6] & 0x0F)
    raw[8] = 0x80 | (raw[8] & 0x3F)
    return str(uuid.UUID(bytes=bytes(raw)))


# Object keys (§2).


def derive_object_key(epoch_secret: bytes, object_id: str | uuid.UUID) -> bytes:
    """Object key in mode ``derived``: keyed BLAKE2b of the object ID under the epoch secret."""
    secret = _require_bytes(epoch_secret, KEY_BYTES, "epoch secret")
    message = _OBJECT_KEY_LABEL + _id_bytes(object_id)
    return blake2b(message, digest_size=KEY_BYTES, key=secret, encoder=RawEncoder)


def random_object_key() -> bytes:
    """A random 32-byte object key, for key mode ``sealed``."""
    return os.urandom(KEY_BYTES)


# Asset container (§3).


@dataclass(frozen=True)
class AssetHeader:
    raw: bytes
    """The 37 header bytes."""
    hash: bytes
    """SHA-256 of ``raw``, bound into every chunk's AAD."""
    key_mode: KeyMode
    epoch: int
    chunk_size: int
    plaintext_length: int
    nonce_prefix: bytes

    @property
    def chunk_count(self) -> int:
        return max(1, -(-self.plaintext_length // self.chunk_size))

    @property
    def container_length(self) -> int:
        """Exact container size: header, then every sealed chunk."""
        return HEADER_BYTES + self.plaintext_length + self.chunk_count * TAG_BYTES

    def chunk_plaintext_length(self, index: int) -> int:
        if index < self.chunk_count - 1:
            return self.chunk_size
        return self.plaintext_length - (self.chunk_count - 1) * self.chunk_size

    def chunk_span(self, index: int) -> tuple[int, int]:
        """Container byte range ``[start, end)`` of chunk ``index``, for an HTTP Range request."""
        if not _is_uint(index, self.chunk_count - 1):
            raise _malformed("chunk index out of range")
        start = HEADER_BYTES + index * (self.chunk_size + TAG_BYTES)
        return start, start + self.chunk_plaintext_length(index) + TAG_BYTES

    def chunks_for_range(self, start: int, end: int) -> tuple[int, int]:
        """First and last chunk holding the plaintext range ``[start, end)``; ``end > start``."""
        if not (_is_uint(start, self.plaintext_length) and _is_uint(end, self.plaintext_length)):
            raise _invalid("range outside the plaintext")
        if end <= start:
            raise _invalid("empty range")
        return start // self.chunk_size, (end - 1) // self.chunk_size


def parse_asset_header(data: BytesLike) -> AssetHeader:
    """Parses and checks the header at the start of ``data`` (at least its first 37 bytes)."""
    if len(data) < HEADER_BYTES:
        raise _malformed("container shorter than its header")
    raw = bytes(data[:HEADER_BYTES])
    if raw[:4] != MAGIC:
        raise _malformed("bad magic")
    if raw[4] != VERSION:
        raise _malformed(f"unsupported container version {raw[4]}")
    key_mode: KeyMode
    if raw[5] == 1:
        key_mode = "derived"
    elif raw[5] == 2:
        key_mode = "sealed"
    else:
        raise _malformed(f"unknown key mode {raw[5]}")
    epoch = int.from_bytes(raw[6:10], "big")
    if epoch < 1:
        raise _malformed("epoch out of range")
    chunk_size = int.from_bytes(raw[10:14], "big")
    if chunk_size != CHUNK_SIZE:
        raise _malformed(f"unsupported chunk size {chunk_size}")
    plaintext_length = int.from_bytes(raw[14:22], "big")
    if plaintext_length > MAX_PLAINTEXT_LENGTH:
        raise _malformed("plaintext length out of range")
    return AssetHeader(
        raw=raw,
        hash=_sha256(raw),
        key_mode=key_mode,
        epoch=epoch,
        chunk_size=chunk_size,
        plaintext_length=plaintext_length,
        nonce_prefix=raw[22:],
    )


def _position(index: int, last: bool) -> bytes:
    return index.to_bytes(8, "big") + (b"\x01" if last else b"\x00")


def _seal_chunk(
    key: bytes, asset_id: bytes, header: AssetHeader, index: int, last: bool, plaintext: bytes
) -> bytes:
    position = _position(index, last)
    return bindings.crypto_aead_xchacha20poly1305_ietf_encrypt(
        plaintext, MAGIC + header.hash + asset_id + position, header.nonce_prefix + position, key
    )


def decrypt_chunk(
    key: BytesLike,
    asset_id: str | uuid.UUID,
    header: AssetHeader,
    index: int,
    sealed_chunk: BytesLike,
) -> bytes:
    """Decrypts one sealed chunk fetched by range (§3.4)."""
    key = _require_bytes(key, KEY_BYTES, "key")
    asset = _id_bytes(asset_id)
    start, end = header.chunk_span(index)
    if len(sealed_chunk) != end - start:
        raise _malformed("wrong chunk length")
    position = _position(index, index == header.chunk_count - 1)
    try:
        return bindings.crypto_aead_xchacha20poly1305_ietf_decrypt(
            bytes(sealed_chunk),
            MAGIC + header.hash + asset + position,
            header.nonce_prefix + position,
            key,
        )
    except CryptoError:
        raise Ygg1Error("authentication-failed", f"chunk {index} failed authentication") from None


def decrypt_asset(key: BytesLike, asset_id: str | uuid.UUID, container: BytesLike) -> bytes:
    """Decrypts a whole container; returns all of the plaintext or raises."""
    _require_bytes(key, KEY_BYTES, "key")
    _id_bytes(asset_id)
    header = parse_asset_header(container)
    if len(container) != header.container_length:
        raise _malformed("wrong container length")
    view = memoryview(container)
    out = bytearray()
    for index in range(header.chunk_count):
        start, end = header.chunk_span(index)
        out += decrypt_chunk(key, asset_id, header, index, view[start:end])
    return bytes(out)


class AssetDecryptor:
    """Decrypts a container pushed in blocks of any size (§3), for assets too large to hold in
    memory and for callers that receive the container asynchronously.

    :meth:`update` returns the plaintext of every chunk the blocks so far complete, once it is
    authenticated; :meth:`finish` checks that the container ended with its final chunk. It holds no
    more than a block and a sealed chunk. ``length``, the container's size when known (a lease
    states it), is checked against the header before any chunk, as :func:`decrypt_asset` does.
    ``on_header`` sees the parsed header before any plaintext (to check its epoch and key mode).
    Truncation, or bytes after the final chunk, raise ``malformed``; plaintext already returned
    then belongs to an asset that failed as a whole.
    """

    def __init__(
        self,
        key: BytesLike,
        asset_id: str | uuid.UUID,
        *,
        length: int | None = None,
        on_header: Callable[[AssetHeader], None] | None = None,
    ) -> None:
        self._key = _require_bytes(key, KEY_BYTES, "key")
        _id_bytes(asset_id)
        if length is not None and not _is_uint(length, MAX_PLAINTEXT_LENGTH * 2):
            raise _invalid("container length out of range")
        self._asset_id = asset_id
        self._length = length
        self._on_header = on_header
        self._buffer = bytearray()
        self._index = 0
        self.header: AssetHeader | None = None

    def update(self, block: BytesLike) -> list[bytes]:
        buffer = self._buffer
        buffer += block
        header = self.header
        if header is None:
            if len(buffer) < HEADER_BYTES:
                return []
            header = parse_asset_header(buffer)
            if self._length is not None and header.container_length != self._length:
                raise _malformed("wrong container length")
            if self._on_header is not None:
                self._on_header(header)
            self.header = header
            del buffer[:HEADER_BYTES]
        out: list[bytes] = []
        used = 0
        while self._index < header.chunk_count:
            start, end = header.chunk_span(self._index)
            if len(buffer) - used < end - start:
                break
            sealed = bytes(buffer[used : used + end - start])
            used += end - start
            out.append(decrypt_chunk(self._key, self._asset_id, header, self._index, sealed))
            self._index += 1
        del buffer[:used]
        if self._index == header.chunk_count and buffer:
            raise _malformed("bytes after the final chunk")
        return out

    def finish(self) -> None:
        if self.header is None:
            raise _malformed("container shorter than its header")
        if self._index < self.header.chunk_count:
            raise _malformed("container truncated")


def decrypt_asset_stream(
    key: BytesLike,
    asset_id: str | uuid.UUID,
    source: Iterable[BytesLike],
    *,
    length: int | None = None,
    on_header: Callable[[AssetHeader], None] | None = None,
) -> Iterator[bytes]:
    """Decrypts a container as it streams in from ``source``, yielding the plaintext chunk by
    chunk (see :class:`AssetDecryptor`)."""
    decryptor = AssetDecryptor(key, asset_id, length=length, on_header=on_header)
    return _decrypt_stream(decryptor, source)


def _decrypt_stream(decryptor: AssetDecryptor, source: Iterable[BytesLike]) -> Iterator[bytes]:
    for block in source:
        yield from decryptor.update(block)
    decryptor.finish()


def _build_header(
    key_mode: KeyMode, epoch: int, plaintext_length: int, nonce_prefix: bytes
) -> bytes:
    return (
        MAGIC
        + bytes([VERSION, _KEY_MODE_CODES[key_mode]])
        + epoch.to_bytes(4, "big")
        + CHUNK_SIZE.to_bytes(4, "big")
        + plaintext_length.to_bytes(8, "big")
        + nonce_prefix
    )


def encrypt_asset(
    key: bytes,
    asset_id: str | uuid.UUID,
    *,
    epoch: int,
    key_mode: KeyMode,
    plaintext_length: int,
    source: Iterable[bytes],
    _nonce_prefix: bytes | None = None,
) -> Iterator[bytes]:
    """Encrypts an asset as it streams in (§3.5).

    Yields the header, then each sealed chunk, holding at most one chunk of plaintext. ``source``
    must deliver exactly ``plaintext_length`` bytes. ``_nonce_prefix`` is for test vectors only.
    """
    key = _require_bytes(key, KEY_BYTES, "key")
    asset = _id_bytes(asset_id)
    if not _is_uint(epoch, MAX_EPOCH) or epoch < 1:
        raise _invalid("epoch out of range")
    if key_mode not in _KEY_MODE_CODES:
        raise _invalid("unknown key mode")
    if not _is_uint(plaintext_length, MAX_PLAINTEXT_LENGTH):
        raise _invalid("plaintext length out of range")
    if _nonce_prefix is None:
        prefix = os.urandom(NONCE_PREFIX_BYTES)
    else:
        prefix = _require_bytes(_nonce_prefix, NONCE_PREFIX_BYTES, "nonce prefix")
    return _encrypt(key, asset, epoch, key_mode, plaintext_length, source, prefix)


def _encrypt(
    key: bytes,
    asset: bytes,
    epoch: int,
    key_mode: KeyMode,
    plaintext_length: int,
    source: Iterable[bytes],
    prefix: bytes,
) -> Iterator[bytes]:
    header = parse_asset_header(_build_header(key_mode, epoch, plaintext_length, prefix))
    yield header.raw
    last = header.chunk_count - 1
    buffer = bytearray()
    index = 0
    received = 0
    for block in source:
        received += len(block)
        if received > plaintext_length:
            raise _invalid("plaintext longer than declared")
        view = memoryview(block)
        offset = 0
        while offset < len(view):
            take = min(CHUNK_SIZE - len(buffer), len(view) - offset)
            buffer += view[offset : offset + take]
            offset += take
            # A full chunk is sealed at once unless it is the last one, which waits for the end.
            if len(buffer) == CHUNK_SIZE and index < last:
                yield _seal_chunk(key, asset, header, index, False, bytes(buffer))
                buffer.clear()
                index += 1
    if received != plaintext_length:
        raise _invalid("plaintext shorter than declared")
    yield _seal_chunk(key, asset, header, last, True, bytes(buffer))


# Small objects (§4).


def _small_aad(object_type: str, object_id: str | uuid.UUID, revision: int) -> bytes:
    if not isinstance(object_type, str) or not _LABEL.fullmatch(object_type):
        raise _invalid("bad object type")
    if not _is_uint(revision, 0xFFFF_FFFF):
        raise _invalid("revision out of range")
    return (
        MAGIC
        + bytes([len(object_type)])
        + object_type.encode("ascii")
        + _id_bytes(object_id)
        + revision.to_bytes(4, "big")
    )


def seal_small_object(
    key: bytes,
    plaintext: bytes,
    *,
    object_type: str,
    object_id: str | uuid.UUID,
    revision: int = 0,
    _nonce: bytes | None = None,
) -> bytes:
    """Seals a small object. ``revision`` is the annotation revision for annotation payloads and 0
    otherwise. ``_nonce`` is for test vectors only. The context-bound types of YGG1 1.1
    (``BOUND_TYPES``) are refused (``invalid-argument``): they use ``seal_bound_object``."""
    key = _require_bytes(key, KEY_BYTES, "key")
    aad = _small_aad(object_type, object_id, revision)
    _refuse_context_bound(object_type)
    if _nonce is None:
        nonce = os.urandom(SMALL_NONCE_BYTES)
    else:
        nonce = _require_bytes(_nonce, SMALL_NONCE_BYTES, "nonce")
    sealed = bindings.crypto_aead_xchacha20poly1305_ietf_encrypt(bytes(plaintext), aad, nonce, key)
    return bytes([SMALL_OBJECT_VERSION]) + nonce + sealed


PARAMETERS_HASH_DOMAIN = b"YGG1 parameters-hash"
NO_PARAMETERS_HASH = hashlib.sha256(b"").hexdigest()
"""``parametersHash`` of a job without parameters: the SHA-256 of the empty string."""


def parameters_hash(key: bytes, plaintext: bytes) -> str:
    """``parametersHash`` of a job's parameters (§4.2, YGG1 1.1; review finding L20): HMAC-SHA256
    under the ``job-parameters`` object key of the domain and the exact plaintext, lowercase hex.
    A plain SHA-256 would let the operator, who stores it in plaintext, try likely parameters."""
    key = _require_bytes(key, KEY_BYTES, "key")
    return hmac.new(key, PARAMETERS_HASH_DOMAIN + bytes(plaintext), hashlib.sha256).hexdigest()


def _refuse_context_bound(object_type: str) -> None:
    if object_type in BOUND_TYPES:
        raise _invalid(f"{object_type} is context-bound: use the version 2 functions (§4.1)")


def open_small_object(
    key: bytes,
    sealed: bytes,
    *,
    object_type: str,
    object_id: str | uuid.UUID,
    revision: int = 0,
) -> bytes:
    key = _require_bytes(key, KEY_BYTES, "key")
    aad = _small_aad(object_type, object_id, revision)
    if len(sealed) < SMALL_OVERHEAD:
        raise _malformed("small object too short")
    if sealed[0] != SMALL_OBJECT_VERSION:
        raise _malformed(f"unsupported small-object version {sealed[0]}")
    _refuse_context_bound(object_type)
    nonce = bytes(sealed[1 : 1 + SMALL_NONCE_BYTES])
    try:
        return bindings.crypto_aead_xchacha20poly1305_ietf_decrypt(
            bytes(sealed[1 + SMALL_NONCE_BYTES :]), aad, nonce, key
        )
    except CryptoError:
        raise Ygg1Error("authentication-failed", "small object failed authentication") from None


# Context-bound small objects, version 2 (§4.1, YGG1 1.1; job and export parameters bound to
# their job and export since YGG1 1.2; process log batches since YGG1 1.9).

BOUND_OBJECT_VERSION = 2
BOUND_TYPES = frozenset(
    {
        "entity-meta",
        "annotation-payload",
        "job-log",
        "manifest-text",
        "audit-reason",
        "project-secret",
        "project-text",
        "export-parameters",
        "export-link",
        "bound-job-parameters",
        "bound-export-parameters",
        "session-message",
        "annotation-log",
    }
)
"""The small-object types whose layout is version 2; readers reject version 1 for them."""
_PROJECT_TEXT = frozenset(
    {
        "manifest-text",
        "audit-reason",
        "project-secret",
        "project-text",
        "export-parameters",
        "export-link",
    }
)
_ENTITY_KINDS = frozenset({"patient", "study", "series", "asset", "folder"})
_TASK_REF = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[1-9][0-9]{0,9}")
_DESTINATION = re.compile(r"[a-z0-9-]{1,32}")
_SESSION_SENDERS = frozenset({"member", "processor"})


@dataclass(frozen=True)
class BoundContext:
    """What a context-bound small object is bound to, besides its ID and revision (§4.1).

    Build one with :meth:`entity_meta`, :meth:`annotation_payload`, :meth:`job_log`,
    :meth:`job_parameters`, :meth:`export_parameters` or :meth:`project_text`."""

    type: str
    project_id: str
    kind: str | None = None
    parent_id: str | None = None
    target_kind: str | None = None
    target_id: str | None = None
    task: str | None = None
    job_id: str | None = None
    export_id: str | None = None
    destination: str | None = None
    sender: str | None = None
    seq: int | None = None
    session_id: str | None = None

    @classmethod
    def entity_meta(cls, project_id: str, kind: str, parent_id: str | None) -> BoundContext:
        """A row's ``enc_meta``: ``parent_id`` is the patient of a study, the study of a series,
        the series of an asset, and ``None`` for a patient or a folder."""
        return cls("entity-meta", project_id, kind=kind, parent_id=parent_id)

    @classmethod
    def annotation_payload(
        cls, project_id: str, target_kind: str, target_id: str, task: str
    ) -> BoundContext:
        """An annotation revision's payload; ``task`` is its task ref ``<task id>@<version>``."""
        return cls(
            "annotation-payload",
            project_id,
            target_kind=target_kind,
            target_id=target_id,
            task=task,
        )

    @classmethod
    def job_log(cls, project_id: str, job_id: str) -> BoundContext:
        """A job log line or a job's failure details."""
        return cls("job-log", project_id, job_id=job_id)

    @classmethod
    def job_parameters(cls, project_id: str, job_id: str) -> BoundContext:
        """A job's parameters, bound to the job (``bound-job-parameters``, YGG1 1.2)."""
        return cls("bound-job-parameters", project_id, job_id=job_id)

    @classmethod
    def export_parameters(cls, project_id: str, export_id: str, destination: str) -> BoundContext:
        """An export's parameters, bound to the export and its destination, ``host`` or
        ``worker`` (``bound-export-parameters``, YGG1 1.2)."""
        return cls(
            "bound-export-parameters", project_id, export_id=export_id, destination=destination
        )

    @classmethod
    def session_message(cls, project_id: str, job_id: str, sender: str, seq: int) -> BoundContext:
        """Message ``seq`` (from 0) of ``sender`` (``member`` or ``processor``) in the interactive
        session of job ``job_id`` (``session-message``, YGG1 1.5 §4.4)."""
        return cls("session-message", project_id, job_id=job_id, sender=sender, seq=seq)

    @classmethod
    def annotation_log(cls, project_id: str, session_id: str, seq: int) -> BoundContext:
        """Batch ``seq`` (from 0) of the process log of annotation session ``session_id``
        (``annotation-log``, YGG1 1.9)."""
        return cls("annotation-log", project_id, session_id=session_id, seq=seq)

    @classmethod
    def project_text(cls, object_type: str, project_id: str) -> BoundContext:
        """``manifest-text``, ``audit-reason``, ``project-secret``, ``project-text``,
        ``export-parameters`` or ``export-link``."""
        return cls(object_type, project_id)


def _label_bytes(text: str) -> bytes:
    return bytes([len(text)]) + text.encode("ascii")


def encode_bound_context(context: BoundContext) -> bytes:
    """The canonical encoding of a context (§4.1); its SHA-256 goes into the AAD."""
    project = _id_bytes(context.project_id)
    if context.type == "entity-meta":
        if context.kind not in _ENTITY_KINDS:
            raise _invalid("bad entity kind")
        if (context.kind in ("patient", "folder")) != (context.parent_id is None):
            raise _invalid("a patient and a folder have no parent; every other row has one")
        parent = b"" if context.parent_id is None else _id_bytes(context.parent_id)
        return project + _label_bytes(context.kind) + parent
    if context.type == "annotation-payload":
        if context.target_kind not in _TARGET_KINDS or context.target_id is None:
            raise _invalid("bad target")
        task = context.task
        if not isinstance(task, str) or not _TASK_REF.fullmatch(task):
            raise _invalid("bad task ref")
        if int(task.rsplit("@", 1)[1]) > MAX_EPOCH:
            raise _invalid("bad task ref")
        return (
            project
            + _label_bytes(context.target_kind)
            + _id_bytes(context.target_id)
            + _label_bytes(task)
        )
    if context.type in ("job-log", "bound-job-parameters"):
        if context.job_id is None:
            raise _invalid(f"a {context.type} object names its job")
        return project + _id_bytes(context.job_id)
    if context.type == "bound-export-parameters":
        if context.export_id is None:
            raise _invalid("export parameters name their export")
        destination = context.destination
        if not isinstance(destination, str) or not _DESTINATION.fullmatch(destination):
            raise _invalid("bad export destination")
        return project + _id_bytes(context.export_id) + _label_bytes(destination)
    if context.type == "session-message":
        if context.job_id is None:
            raise _invalid("a session message names its job")
        sender, seq = context.sender, context.seq
        if sender is None or sender not in _SESSION_SENDERS:
            raise _invalid("bad session sender")
        if not isinstance(seq, int) or not _is_uint(seq, MAX_EPOCH):
            raise _invalid("session seq out of range")
        return project + _id_bytes(context.job_id) + _label_bytes(sender) + seq.to_bytes(4, "big")
    if context.type == "annotation-log":
        if context.session_id is None:
            raise _invalid("a log batch names its session")
        seq = context.seq
        if not isinstance(seq, int) or not _is_uint(seq, MAX_EPOCH):
            raise _invalid("log seq out of range")
        return project + _id_bytes(context.session_id) + seq.to_bytes(4, "big")
    if context.type in _PROJECT_TEXT:
        return project
    raise _invalid("not a context-bound type")


def bound_aad(context: BoundContext, object_id: str | uuid.UUID, revision: int = 0) -> bytes:
    """The AAD of a version 2 small object (§4.1)."""
    if not _is_uint(revision, MAX_EPOCH):
        raise _invalid("revision out of range")
    return (
        MAGIC
        + bytes([BOUND_OBJECT_VERSION])
        + _label_bytes(context.type)
        + _id_bytes(object_id)
        + revision.to_bytes(4, "big")
        + _sha256(encode_bound_context(context))
    )


def seal_bound_object(
    key: bytes,
    plaintext: bytes,
    context: BoundContext,
    *,
    object_id: str | uuid.UUID,
    revision: int = 0,
    _nonce: bytes | None = None,
) -> bytes:
    """Seals a context-bound small object (version 2). ``revision`` is the row's metadata
    revision for ``entity-meta``, the annotation revision for payloads, 0 otherwise. ``_nonce``
    is for test vectors only."""
    key = _require_bytes(key, KEY_BYTES, "key")
    aad = bound_aad(context, object_id, revision)
    if _nonce is None:
        nonce = os.urandom(SMALL_NONCE_BYTES)
    else:
        nonce = _require_bytes(_nonce, SMALL_NONCE_BYTES, "nonce")
    sealed = bindings.crypto_aead_xchacha20poly1305_ietf_encrypt(bytes(plaintext), aad, nonce, key)
    return bytes([BOUND_OBJECT_VERSION]) + nonce + sealed


def open_bound_object(
    key: bytes,
    sealed: bytes,
    context: BoundContext,
    *,
    object_id: str | uuid.UUID,
    revision: int = 0,
    min_revision: int | None = None,
) -> bytes:
    """Opens a context-bound small object. Version 1 is ``malformed`` for these types; another
    context, ID or revision than the writer's is ``authentication-failed``; a revision below
    ``min_revision`` (the highest this reader has verified) is a rollback, ``rejected``."""
    key = _require_bytes(key, KEY_BYTES, "key")
    aad = bound_aad(context, object_id, revision)
    if min_revision is not None and not _is_uint(min_revision, MAX_EPOCH):
        raise _invalid("minimum revision out of range")
    if len(sealed) < SMALL_OVERHEAD:
        raise _malformed("small object too short")
    if sealed[0] != BOUND_OBJECT_VERSION:
        raise _malformed(f"small-object version {sealed[0]} where version 2 is required")
    nonce = bytes(sealed[1 : 1 + SMALL_NONCE_BYTES])
    try:
        plaintext = bindings.crypto_aead_xchacha20poly1305_ietf_decrypt(
            bytes(sealed[1 + SMALL_NONCE_BYTES :]), aad, nonce, key
        )
    except CryptoError:
        raise Ygg1Error("authentication-failed", "small object failed authentication") from None
    if min_revision is not None and revision < min_revision:
        raise _rejected(f"revision {revision} is older than {min_revision}")
    return plaintext


# Interactive session messages (§4.4, YGG1 1.5).

_SESSION_KEY_LABEL = b"YGG1 session-key"


def session_key(parameters_key: bytes, job_id: str | uuid.UUID) -> bytes:
    """The session key of job ``job_id``: HKDF-SHA256 of the key of the job's parameters, with an
    empty salt and the info ``"YGG1 session-key" ‖ jobId``."""
    key = _require_bytes(parameters_key, KEY_BYTES, "parameters key")
    return _hkdf(key, None, _SESSION_KEY_LABEL + _id_bytes(job_id))


def seal_session_message(
    key: bytes,
    plaintext: bytes,
    *,
    project_id: str,
    job_id: str,
    sender: str,
    seq: int,
    _nonce: bytes | None = None,
) -> bytes:
    """Seals message ``seq`` of ``sender`` in the session of ``job_id``: a ``session-message``
    small object (version 2) under the session key, object ID the job's, revision 0."""
    context = BoundContext.session_message(project_id, job_id, sender, seq)
    return seal_bound_object(key, plaintext, context, object_id=job_id, _nonce=_nonce)


def open_session_message(
    key: bytes, sealed: bytes, *, project_id: str, job_id: str, sender: str, seq: int
) -> bytes:
    """Opens message ``seq`` of ``sender``: one the server dropped, repeated, reordered, moved to
    another job or reflected to its sender fails authentication."""
    context = BoundContext.session_message(project_id, job_id, sender, seq)
    return open_bound_object(key, sealed, context, object_id=job_id)


# HPKE key sealing (§6).


def key_id(public_key: bytes) -> bytes:
    """Key ID of an X25519 public key: its SHA-256."""
    return _sha256(_require_bytes(public_key, PUBLIC_KEY_BYTES, "public key"))


def public_key_of(private_key: bytes) -> bytes:
    """X25519 public key of a private key."""
    raw = _require_bytes(private_key, KEY_BYTES, "private key")
    return X25519PrivateKey.from_private_bytes(raw).public_key().public_bytes_raw()


def hpke_info(
    recipient_public_key: bytes,
    *,
    purpose: str,
    subject_id: str,
    epoch: int,
    root: bytes | None = None,
    export_id: str | None = None,
) -> bytes:
    """The HPKE ``info`` binding a sealed key to its context and recipient (§6.1).

    ``root`` is the project's log root: required for the bound purposes (YGG1 1.1), which append
    it, and refused for every other purpose. ``export_id`` is the export a key is granted for:
    required for ``export-key-grant`` (YGG1 1.2), which appends it after the root, and refused for
    every other purpose."""
    if not isinstance(purpose, str) or not _LABEL.fullmatch(purpose):
        raise _invalid("bad purpose")
    if not _is_uint(epoch, MAX_EPOCH) or epoch < 1:
        raise _invalid("epoch out of range")
    if purpose in BOUND_PURPOSES:
        bound = _require_bytes(root, ROOT_BYTES, "log root")
    elif root is not None:
        raise _invalid(f"purpose {purpose} binds no root")
    else:
        bound = b""
    if purpose in EXPORT_PURPOSES:
        if export_id is None:
            raise _invalid(f"purpose {purpose} needs an export")
        bound += _id_bytes(export_id)
    elif export_id is not None:
        raise _invalid(f"purpose {purpose} binds no export")
    return (
        MAGIC
        + bytes([len(purpose)])
        + purpose.encode("ascii")
        + _id_bytes(subject_id)
        + epoch.to_bytes(4, "big")
        + key_id(recipient_public_key)
        + bound
    )


def seal_key(
    recipient_public_key: bytes,
    key: bytes,
    *,
    purpose: str,
    subject_id: str,
    epoch: int,
    root: bytes | None = None,
    export_id: str | None = None,
) -> bytes:
    """HPKE-seals a 32-byte key to an X25519 public key, bound to its context: ``enc ‖ ct``."""
    key = _require_bytes(key, KEY_BYTES, "key")
    info = hpke_info(
        recipient_public_key,
        purpose=purpose,
        subject_id=subject_id,
        epoch=epoch,
        root=root,
        export_id=export_id,
    )
    try:
        recipient = X25519PublicKey.from_public_bytes(bytes(recipient_public_key))
        return _SUITE.encrypt(key, recipient, info=info)
    except ValueError:
        raise _invalid("bad recipient public key") from None


def open_key(
    recipient_private_key: bytes,
    sealed: bytes,
    *,
    purpose: str,
    subject_id: str,
    epoch: int,
    root: bytes | None = None,
    export_id: str | None = None,
) -> bytes:
    """Opens a key sealed by :func:`seal_key`; the context must match exactly."""
    info = hpke_info(
        public_key_of(recipient_private_key),
        purpose=purpose,
        subject_id=subject_id,
        epoch=epoch,
        root=root,
        export_id=export_id,
    )
    if len(sealed) != SEALED_KEY_BYTES:
        raise _malformed("wrong sealed-key length")
    private = X25519PrivateKey.from_private_bytes(bytes(recipient_private_key))
    try:
        opened = _SUITE.decrypt(bytes(sealed), private, info=info)
    except (InvalidTag, ValueError):
        raise Ygg1Error("authentication-failed", "sealed key failed authentication") from None
    if len(opened) != KEY_BYTES:
        raise _malformed("sealed key is not 32 bytes")
    return opened


# Epochs, wraps and the chain (§12).


@dataclass(frozen=True)
class EpochKey:
    epoch: int
    public_key: bytes
    private_key: bytes


@dataclass(frozen=True)
class ChainEntry:
    """``sk_e`` sealed to ``pk_{e+1}``."""

    epoch: int
    key: bytes


@dataclass(frozen=True)
class EpochWrap:
    """A recipient's wrap of the newest epoch key, with earlier keys newest first."""

    epoch: int
    key: bytes
    chain: Sequence[ChainEntry] = ()


def _check_epoch(epoch: object) -> int:
    if not isinstance(epoch, int) or isinstance(epoch, bool) or not 1 <= epoch <= MAX_EPOCH:
        raise _invalid("epoch out of range")
    return epoch


def _hkdf(ikm: bytes, salt: bytes | None, info: bytes) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=KEY_BYTES, salt=salt, info=info).derive(ikm)


def epoch_secret(project_id: str | uuid.UUID, key: EpochKey) -> bytes:
    """The epoch secret ``S_e`` (§12.2), input of :func:`derive_object_key`."""
    epoch = _check_epoch(key.epoch)
    private = _require_bytes(key.private_key, KEY_BYTES, "epoch private key")
    info = b"YGG1 epoch-secret" + _id_bytes(project_id) + epoch.to_bytes(4, "big")
    return _hkdf(private, None, info)


def _published(key: EpochKey, epochs: Mapping[int, EpochEntry]) -> EpochKey:
    entry = epochs.get(key.epoch)
    if entry is None or entry.public_key != key.public_key:
        raise _rejected(f"epoch {key.epoch} key does not match its epoch record")
    return key


def _open_epoch_key(
    opener: bytes,
    sealed: bytes,
    project_id: str | uuid.UUID,
    epoch: int,
    purpose: str,
    root: bytes | None = None,
) -> EpochKey:
    private = open_key(
        opener, sealed, purpose=purpose, subject_id=str(project_id), epoch=epoch, root=root
    )
    return EpochKey(epoch, public_key_of(private), private)


def open_epoch_chain(
    project_id: str | uuid.UUID,
    recipient_private_key: bytes,
    wrap: EpochWrap,
    epochs: Mapping[int, EpochEntry],
    *,
    root: bytes | None = None,
) -> dict[int, EpochKey]:
    """Opens a wrap (to a member or full-project processor) and walks its chain (§12.4).

    Every opened key is checked against ``epochs``, the epoch keys of the replayed log
    (:attr:`LogState.epochs`). With ``root``, the project's log root, the wrap is a processor's
    (purpose ``bound-epoch-key``, YGG1 1.1) rather than a member's (``epoch-key``). Returns the
    keys by epoch, newest first.
    """
    _check_epoch(wrap.epoch)
    _id_bytes(project_id)
    purpose = "epoch-key" if root is None else "bound-epoch-key"
    current = _published(
        _open_epoch_key(recipient_private_key, wrap.key, project_id, wrap.epoch, purpose, root),
        epochs,
    )
    keys = {current.epoch: current}
    for entry in wrap.chain:
        if entry.epoch != current.epoch - 1:
            raise _malformed("chain entries out of order")
        opened = _open_epoch_key(
            current.private_key, entry.key, project_id, entry.epoch, "epoch-chain"
        )
        current = _published(opened, epochs)
        keys[current.epoch] = current
    return keys


# Signed records (§13).

FieldValue = str | bytes | int | None

_RECORD_MAGIC = b"YGG1-REC"
_RECORD_VERSION = 1
_HASH_BYTES = 32
_LOCAL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_ACCESS = frozenset({"per-job", "full-project"})
_MAX_EMAIL_BYTES = 254
_RECORD_FIELDS: dict[str, tuple[tuple[str, str], ...]] = {
    "genesis": (("x25519", "key"), ("ed25519", "key")),
    "invitation": (("invitationId", "id"), ("email", "email"), ("role", "role")),
    "member-key": (
        ("userId", "id"),
        ("invitationId", "id?"),
        ("x25519", "key"),
        ("ed25519", "key"),
    ),
    "role-change": (("userId", "id"), ("role", "role")),
    "removal": (("subjectId", "id"),),
    "epoch": (("epoch", "u32"), ("publicKey", "key")),
    "manifest": (("version", "u32"), ("sha256", "hash")),
    "pipeline": (("version", "u32"), ("sha256", "hash")),
    "escrow": (("x25519", "key"),),
    "escrow-signer": (("ed25519", "key"),),
    "escrow-admission": (
        ("userId", "id"),
        ("invitationId", "id"),
        ("x25519", "key"),
        ("ed25519", "key"),
    ),
    "processor": (
        ("processorId", "id"),
        ("entryId", "local-id"),
        ("descriptorSha256", "hash"),
        ("x25519", "key"),
        ("ed25519", "key"),
        ("access", "access"),
    ),
}


@dataclass(frozen=True)
class Record:
    """A decoded log record. ``fields`` uses the field names of §13.3 (``invitationId``, …)."""

    type: str
    project_id: str
    seq: int
    previous: bytes
    signer: str
    fields: Mapping[str, FieldValue]

    def str_field(self, name: str) -> str:
        value = self.fields[name]
        if not isinstance(value, str):
            raise TypeError(f"field {name} is not str")
        return value

    def bytes_field(self, name: str) -> bytes:
        value = self.fields[name]
        if not isinstance(value, bytes):
            raise TypeError(f"field {name} is not bytes")
        return value

    def int_field(self, name: str) -> int:
        value = self.fields[name]
        if not isinstance(value, int):
            raise TypeError(f"field {name} is not int")
        return value


def _text_ok(kind: str, text: str) -> bool:
    if kind == "role":
        return _LABEL.fullmatch(text) is not None
    if kind == "local-id":
        return _LOCAL_ID.fullmatch(text) is not None
    if kind == "access":
        return text in _ACCESS
    return True


def _encode_value(kind: str, value: object, name: str) -> bytes:
    bad = _invalid(f"bad record field {name}")
    if kind == "id?" and value is None:
        return b""
    if kind in ("id", "id?"):
        if not isinstance(value, (str, uuid.UUID)):
            raise bad
        return _id_bytes(value)
    if kind in ("key", "hash"):
        if not isinstance(value, (bytes, bytearray, memoryview)) or len(value) != KEY_BYTES:
            raise bad
        return bytes(value)
    if kind == "u32":
        if not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= MAX_EPOCH:
            raise bad
        return value.to_bytes(4, "big")
    if not isinstance(value, str) or not _text_ok(kind, value):
        raise bad
    try:
        encoded = value.encode("utf-8")
    except UnicodeEncodeError:
        raise bad from None
    if kind == "email" and not 1 <= len(encoded) <= _MAX_EMAIL_BYTES:
        raise bad
    return encoded


def _decode_value(kind: str, data: bytes, name: str) -> FieldValue:
    bad = _malformed(f"bad record field {name}")
    if kind == "id?" and not data:
        return None
    if kind in ("id", "id?"):
        return _uuid_from_bytes(data)
    if kind in ("key", "hash"):
        if len(data) != _HASH_BYTES:
            raise bad
        return data
    if kind == "u32":
        if len(data) != 4 or data == bytes(4):
            raise bad
        return int.from_bytes(data, "big")
    if kind == "email" and not 1 <= len(data) <= _MAX_EMAIL_BYTES:
        raise bad
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise bad from None
    if not _text_ok(kind, text):
        raise bad
    return text


def _uuid_from_bytes(data: bytes) -> str:
    if len(data) != 16:
        raise _malformed("IDs are 16 bytes")
    text = str(uuid.UUID(bytes=data))
    if not _UUIDV7.fullmatch(text):
        raise _malformed("not a UUIDv7")
    return text


def encode_record(record: Record) -> bytes:
    """The canonical bytes of a record (§13.1)."""
    fields = _RECORD_FIELDS.get(record.type)
    if fields is None:
        raise _invalid("unknown record type")
    if not _is_uint(record.seq, MAX_EPOCH) or record.seq == 0:
        raise _invalid("seq out of range")
    previous = _require_bytes(record.previous, _HASH_BYTES, "previous")
    if set(record.fields) != {name for name, _ in fields}:
        raise _invalid(f"a {record.type} record has fields {[name for name, _ in fields]}")
    out = bytearray(_RECORD_MAGIC)
    out += bytes([_RECORD_VERSION, len(record.type)]) + record.type.encode("ascii")
    out += _id_bytes(record.project_id) + record.seq.to_bytes(4, "big") + previous
    out += _id_bytes(record.signer)
    for name, kind in fields:
        value = _encode_value(kind, record.fields[name], name)
        out += len(value).to_bytes(2, "big") + value
    return bytes(out)


def decode_record(data: BytesLike) -> Record:
    """Parses record bytes; anything but a canonical record is ``malformed``. Does not verify."""
    raw = bytes(data)
    offset = 0

    def take(length: int) -> bytes:
        nonlocal offset
        if offset + length > len(raw):
            raise _malformed("record too short")
        offset += length
        return raw[offset - length : offset]

    if take(len(_RECORD_MAGIC)) != _RECORD_MAGIC:
        raise _malformed("bad record magic")
    if take(1)[0] != _RECORD_VERSION:
        raise _malformed("unsupported record version")
    type_name = take(take(1)[0]).decode("latin-1")
    fields = _RECORD_FIELDS.get(type_name)
    if fields is None:
        raise _malformed("unknown record type")
    project_id = _uuid_from_bytes(take(16))
    seq = int.from_bytes(take(4), "big")
    if seq == 0:
        raise _malformed("seq out of range")
    previous = take(_HASH_BYTES)
    signer = _uuid_from_bytes(take(16))
    values: dict[str, FieldValue] = {}
    for name, kind in fields:
        length = int.from_bytes(take(2), "big")
        values[name] = _decode_value(kind, take(length), name)
    if offset != len(raw):
        raise _malformed("trailing bytes after the record")
    return Record(type_name, project_id, seq, previous, signer, values)


def record_hash(record: BytesLike) -> bytes:
    """The record hash ``H(record)`` that links the next record (§13.2)."""
    return _sha256(bytes(record))


def _signature_ok(public_key: bytes, message: bytes, signature: bytes) -> bool:
    try:
        VerifyKey(bytes(public_key)).verify(bytes(message), bytes(signature))
    except (BadSignatureError, ValueError, TypeError):
        return False
    return True


def verify_record(record: BytesLike, signature: BytesLike, signer_public_key: bytes) -> Record:
    """Decodes a record and verifies its signature against the signer's Ed25519 public key."""
    decoded = decode_record(record)
    if not _signature_ok(signer_public_key, bytes(record), bytes(signature)):
        raise Ygg1Error("authentication-failed", "bad record signature")
    return decoded


def sign_record(seed: bytes, record: Record) -> tuple[bytes, bytes]:
    """Encodes ``record`` and signs it with an Ed25519 seed: its bytes and the signature. The
    server signs its ``escrow-admission`` records with it (YGG1 1.11)."""
    data = encode_record(record)
    signing_key = SigningKey(_require_bytes(seed, KEY_BYTES, "Ed25519 seed"))
    return data, bytes(signing_key.sign(data).signature)


# Bundle updates (§11.5).

_KEYS_LABEL = b"YGG1-KEYS"
_UPDATE_LABEL = b"YGG1-BUNDLE"
_BUNDLE_VERSION = 1
_SLOT_KINDS = frozenset({"passkey-prf", "device", "password"})
_MAX_SLOTS = 16
_MAX_BUNDLE = 4096
_MAX_WRAPPED = 1024
_MAX_CREDENTIAL_ID = 1023


@dataclass(frozen=True)
class StoredSlot:
    """A key-bundle slot as the server stores it (§11.2). ``credential_id``: of a ``passkey-prf``
    slot alone, a kind 1.17 withdrew and nothing opens."""

    kind: str
    id: str | uuid.UUID
    wrapped: bytes
    credential_id: bytes | None = None


@dataclass(frozen=True)
class StoredKeys:
    """An account's stored keys: its public identity, bundle and slots (§11.4)."""

    user_id: str | uuid.UUID
    x25519: bytes
    ed25519: bytes
    bundle: bytes
    slots: Sequence[StoredSlot]


def _sized(value: object, minimum: int, maximum: int, what: str) -> bytes:
    if not isinstance(value, (bytes, bytearray, memoryview)) or not (
        minimum <= len(value) <= maximum
    ):
        raise _invalid(f"{what} must be {minimum} to {maximum} bytes")
    return bytes(value)


def _encode_slot(slot: StoredSlot, slot_id: bytes) -> bytes:
    if slot.kind not in _SLOT_KINDS:
        raise _invalid(f"unknown slot kind {slot.kind!r}")
    wrapped = _sized(slot.wrapped, 1, _MAX_WRAPPED, "wrapped")
    if (slot.kind == "passkey-prf") != (slot.credential_id is not None):
        raise _invalid("a credential ID belongs to passkey-prf slots, and only to them")
    credential = (
        b""
        if slot.credential_id is None
        else _sized(slot.credential_id, 1, _MAX_CREDENTIAL_ID, "credential ID")
    )
    kind = slot.kind.encode("ascii")
    return (
        bytes([len(kind)])
        + kind
        + slot_id
        + len(wrapped).to_bytes(2, "big")
        + wrapped
        + len(credential).to_bytes(2, "big")
        + credential
    )


def encode_keys(keys: StoredKeys) -> bytes:
    """The canonical encoding ``keys(k)`` of stored keys (§11.5), slots in slot ID order."""
    x25519 = _require_bytes(keys.x25519, PUBLIC_KEY_BYTES, "X25519 public key")
    ed25519 = _require_bytes(keys.ed25519, PUBLIC_KEY_BYTES, "Ed25519 public key")
    bundle = _sized(keys.bundle, 1, _MAX_BUNDLE, "the bundle")
    if not 1 <= len(keys.slots) <= _MAX_SLOTS:
        raise _invalid(f"a bundle has 1 to {_MAX_SLOTS} slots")
    ordered = sorted(((_id_bytes(slot.id), slot) for slot in keys.slots), key=lambda e: e[0])
    if len({slot_id for slot_id, _ in ordered}) != len(ordered):
        raise _invalid("duplicate slot IDs")
    return (
        _KEYS_LABEL
        + bytes([_BUNDLE_VERSION])
        + _id_bytes(keys.user_id)
        + x25519
        + ed25519
        + len(bundle).to_bytes(2, "big")
        + bundle
        + bytes([len(ordered)])
        + b"".join(_encode_slot(slot, slot_id) for slot_id, slot in ordered)
    )


def keys_digest(keys: StoredKeys) -> bytes:
    """``D(k)``: the SHA-256 of the canonical encoding of stored keys (§11.5)."""
    return _sha256(encode_keys(keys))


def bundle_update_message(user_id: str | uuid.UUID, previous: bytes, next_: bytes) -> bytes:
    """The signed message of an update from the keys with digest ``previous`` to ``next_``."""
    return (
        _UPDATE_LABEL
        + bytes([_BUNDLE_VERSION])
        + _id_bytes(user_id)
        + _require_bytes(previous, _HASH_BYTES, "previous digest")
        + _require_bytes(next_, _HASH_BYTES, "next digest")
    )


def verify_bundle_update(
    signer_public_key: bytes, previous: StoredKeys, next_: StoredKeys, signature: BytesLike
) -> None:
    """Checks an update's signature under the stored identity's Ed25519 key (§11.5)."""
    if str(previous.user_id) != str(next_.user_id):
        raise _invalid("an update stays with one account")
    message = bundle_update_message(next_.user_id, keys_digest(previous), keys_digest(next_))
    if not _signature_ok(signer_public_key, message, bytes(signature)):
        raise Ygg1Error("authentication-failed", "bad bundle update signature")


# The signed log (§14).

_ADMIN = "admin"


@dataclass(frozen=True)
class Member:
    role: str
    x25519: bytes
    ed25519: bytes


@dataclass(frozen=True)
class Invitation:
    email: str
    role: str
    status: Literal["pending", "accepted", "revoked"]


@dataclass(frozen=True)
class ProcessorEntry:
    entry_id: str
    descriptor_sha256: bytes
    x25519: bytes
    ed25519: bytes
    access: str
    active: bool
    removed_epoch: int | None = None
    """For a removed processor (YGG1 1.3), the current epoch when it was removed (0 before the
    first epoch): a reader rejects its outputs of a later epoch (§6.2, review finding R1-L2)."""


@dataclass(frozen=True)
class EpochEntry:
    public_key: bytes
    record_hash: bytes
    """Hash of the ``epoch`` record that published the key."""


@dataclass(frozen=True)
class RetiredKey:
    """An Ed25519 key the log once bound to a member and later replaced (a key change) or ended (a
    removal), YGG1 1.7: the member's annotation signatures of an epoch up to ``until_epoch``, the
    current epoch when the key was retired, keep verifying under it (§6.5)."""

    ed25519: bytes
    until_epoch: int


@dataclass(frozen=True)
class FormerAdmin:
    """An Ed25519 key that stopped being an admin's (YGG1 1.15): a key change replaced it, or the
    admin was removed or got another role. What it signed as an admin keeps verifying (§6.4, §6.5)
    as far as the epoch and manifest version (0 before the first) current at that record."""

    ed25519: bytes
    until_epoch: int
    until_manifest: int


@dataclass(frozen=True)
class LogState:
    """What a replayed log establishes (§14.1). Keep it to continue from its head."""

    project_id: str
    root: bytes
    """Hash of the genesis record: pin it on first contact."""
    head_seq: int
    head_hash: bytes
    members: Mapping[str, Member] = field(default_factory=dict)
    invitations: Mapping[str, Invitation] = field(default_factory=dict)
    processors: Mapping[str, ProcessorEntry] = field(default_factory=dict)
    epochs: Mapping[int, EpochEntry] = field(default_factory=dict)
    epoch: int = 0
    """The current epoch; 0 before the first epoch record."""
    manifest: tuple[int, bytes] | None = None
    """The latest manifest version and the SHA-256 of its bytes."""
    manifests: Mapping[int, bytes] = field(default_factory=dict)
    """Every manifest version's SHA-256, to check a served manifest's exact bytes against."""
    former_members: Mapping[str, int] = field(default_factory=dict)
    """Members the log removed (YGG1 1.3): user ID → ``seq`` of the last removal. Their IDs stay
    reserved, like every ID of the log (§14.1, review finding R1-M2)."""
    retired_keys: Mapping[str, tuple[RetiredKey, ...]] = field(default_factory=dict)
    """Keys the log retired (YGG1 1.7, §6.5): user ID → each Ed25519 key a key change replaced or
    a removal ended, with the epoch current then, oldest first."""
    escrow: bytes | None = None
    """The escrow key of the log's ``escrow`` record (YGG1 1.10): the project is open, not
    end-to-end encrypted, and every epoch key is also wrapped to this key (§12.3). None for an
    end-to-end encrypted project."""
    escrow_signer: bytes | None = None
    """The Ed25519 key of the log's ``escrow-signer`` record (YGG1 1.11): in an open project, the
    server's key, which signs ``escrow-admission`` records. None when the log has none, always in
    an end-to-end encrypted project."""
    pipeline: tuple[int, bytes] | None = None
    """The latest pipeline version and the SHA-256 of its bytes (YGG1 1.14); None while the log
    has no ``pipeline`` record (processors, if any, are the manifest's entries)."""
    pipelines: Mapping[int, bytes] = field(default_factory=dict)
    """Every pipeline version's SHA-256, to check a served pipeline document's exact bytes."""
    former_admins: Mapping[str, tuple[FormerAdmin, ...]] = field(default_factory=dict)
    """Keys that were an admin's (YGG1 1.15): user ID → each with how far it reached, oldest
    first."""

    def admins(self) -> dict[str, bytes]:
        """The admin set: user ID → Ed25519 public key."""
        return {uid: m.ed25519 for uid, m in self.members.items() if m.role == _ADMIN}

    def server_is_admin(self) -> bool:
        """Whether the server is an admin of the log (YGG1 1.16): the member whose ID is the
        project's own, which replay accepts only in an open project's log."""
        server = self.members.get(self.project_id)
        return server is not None and server.role == _ADMIN

    def admin_keys(self, user_id: str, reaches: Callable[[FormerAdmin], bool]) -> list[bytes]:
        """The keys that may have signed as admin ``user_id`` (YGG1 1.15 §14.1): their current one
        if they are an admin, and each former one ``reaches`` accepts."""
        member = self.members.get(user_id)
        current = [member.ed25519] if member is not None and member.role == _ADMIN else []
        former = self.former_admins.get(user_id, ())
        return current + [admin.ed25519 for admin in former if reaches(admin)]


def replay_log(
    project_id: str | uuid.UUID,
    entries: Iterable[tuple[BytesLike, BytesLike]],
    *,
    state: LogState | None = None,
    root: bytes | None = None,
    anchor_signer: bytes | None = None,
) -> LogState:
    """Replays ``(record, signature)`` pairs in log order (§14.1).

    Every signature is verified against the admin set derived so far, rooted at the genesis
    record. Continue from an earlier ``state``, or replay from ``seq`` 1 against the pinned
    ``root`` or a trust anchor (§14.2): a ``root`` anchor, or ``anchor_signer``, an admin's
    Ed25519 key that must sign some record of the replay. All-or-nothing: on error nothing is
    returned and ``state`` is unchanged.
    """
    project = str(project_id)
    _id_bytes(project)
    if state is not None and state.project_id != project:
        raise _rejected("state of another project")
    if anchor_signer is not None:
        if state is not None:
            raise _invalid("an anchor applies to a replay from seq 1")
        anchor_signer = _require_bytes(anchor_signer, PUBLIC_KEY_BYTES, "anchor key")
    anchored = False
    members = dict(state.members) if state else {}
    former_members = dict(state.former_members) if state else {}
    retired_keys = dict(state.retired_keys) if state else {}
    former_admins = dict(state.former_admins) if state else {}
    invitations = dict(state.invitations) if state else {}
    processors = dict(state.processors) if state else {}
    epochs = dict(state.epochs) if state else {}
    pinned = state.root if state else None
    head_seq, head_hash = (state.head_seq, state.head_hash) if state else (0, bytes(32))
    epoch = state.epoch if state else 0
    manifest = state.manifest if state else None
    manifests = dict(state.manifests) if state else {}
    escrow = state.escrow if state else None
    escrow_signer = state.escrow_signer if state else None
    pipeline = state.pipeline if state else None
    pipelines = dict(state.pipelines) if state else {}

    def retire(user_id: str, ed25519: bytes) -> None:
        retired_keys[user_id] = (*retired_keys.get(user_id, ()), RetiredKey(ed25519, epoch))

    def no_longer_admin(user_id: str, member: Member) -> None:
        """Keeps ``member``'s key as a former admin's, if they are one, before a record changes
        that."""
        if member.role != _ADMIN:
            return
        former = FormerAdmin(member.ed25519, epoch, manifest[0] if manifest else 0)
        former_admins[user_id] = (*former_admins.get(user_id, ()), former)

    def keep_an_admin() -> None:
        if not any(m.role == _ADMIN for m in members.values()):
            raise _rejected("no admin would remain")

    def used_as(object_id: str) -> str | None:
        """What a log ID already names (§14.1, YGG1 1.3: one namespace for every kind)."""
        if object_id in members or object_id in former_members:
            return "a user ID"
        if object_id in invitations:
            return "an invitation ID"
        if object_id in processors:
            return "a processor ID"
        return None

    for raw_record, raw_signature in entries:
        data = bytes(raw_record)
        r = decode_record(data)
        if r.project_id != project:
            raise _rejected("record of another project")
        if r.seq != head_seq + 1 or r.previous != head_hash:
            raise _rejected(f"record {r.seq} does not continue the log at {head_seq}")
        if (r.seq == 1) != (r.type == "genesis"):
            raise _rejected("genesis must be record 1")
        # An `escrow-admission` (1.11) is the server's, under the log's escrow signer; every
        # other record but the genesis is an admin's.
        by_server = r.type == "escrow-admission"
        if by_server and r.signer != project:
            raise _rejected(f"record {r.seq}: an escrow admission names the project as its signer")
        signer = members.get(r.signer)
        if r.type == "genesis":
            signing_key: bytes | None = r.bytes_field("ed25519")
        elif by_server:
            signing_key = escrow_signer
        else:
            signing_key = signer.ed25519 if signer and signer.role == _ADMIN else None
        if signing_key is None:
            raise _rejected(
                f"record {r.seq}: the log has no escrow signer"
                if by_server
                else f"record {r.seq}: signer is not an admin"
            )
        if not _signature_ok(signing_key, data, bytes(raw_signature)):
            raise Ygg1Error("authentication-failed", f"record {r.seq}: bad signature")
        if anchor_signer is not None and not by_server and signing_key == anchor_signer:
            anchored = True
        digest = record_hash(data)

        def fail(why: str, r: Record = r) -> Ygg1Error:
            return _rejected(f"record {r.seq} ({r.type}): {why}")

        def admit(user_id: str, invitation_id: str, x25519: bytes, ed25519: bytes) -> None:
            """Admits the invitee of a pending invitation with these keys."""
            invitation = invitations.get(invitation_id)
            if invitation is None or invitation.status != "pending":
                raise fail("no pending invitation")
            if user_id in members:
                raise fail("already a member")
            if user_id in invitations or user_id in processors:
                raise fail("the user ID is an invitation or processor ID of the log")
            invitations[invitation_id] = Invitation(invitation.email, invitation.role, "accepted")
            members[user_id] = Member(invitation.role, x25519, ed25519)

        if r.type == "genesis":
            if root is not None and root != digest:
                raise fail("the root changed")
            pinned = digest
            members[r.signer] = Member(_ADMIN, r.bytes_field("x25519"), r.bytes_field("ed25519"))
        elif r.type == "invitation":
            invitation_id = r.str_field("invitationId")
            used = used_as(invitation_id)
            if used is not None:
                raise fail(f"invitation ID reused (already {used})")
            invitations[invitation_id] = Invitation(
                r.str_field("email"), r.str_field("role"), "pending"
            )
        elif r.type == "member-key":
            user_id = r.str_field("userId")
            x25519, ed25519 = r.bytes_field("x25519"), r.bytes_field("ed25519")
            current = members.get(user_id)
            accepted = r.fields["invitationId"]
            if not isinstance(accepted, str):
                if current is None:
                    raise fail("key change for a non-member")
                retire(user_id, current.ed25519)
                no_longer_admin(user_id, current)
                members[user_id] = Member(current.role, x25519, ed25519)
            else:
                admit(user_id, accepted, x25519, ed25519)
        elif r.type == "escrow-admission":
            # The server admits an invitee, never an admin, and never changes a member's keys
            # (1.11): the admin set stays bound by admins alone.
            invited = invitations.get(r.str_field("invitationId"))
            if invited is not None and invited.role == _ADMIN:
                raise fail("the server admits no admin")
            admit(
                r.str_field("userId"),
                r.str_field("invitationId"),
                r.bytes_field("x25519"),
                r.bytes_field("ed25519"),
            )
        elif r.type == "role-change":
            user_id, role = r.str_field("userId"), r.str_field("role")
            current = members.get(user_id)
            if current is None or current.role == role:
                raise fail("not a member, or the same role")
            no_longer_admin(user_id, current)
            members[user_id] = Member(role, current.x25519, current.ed25519)
            keep_an_admin()
        elif r.type == "removal":
            subject = r.str_field("subjectId")
            pending = invitations.get(subject)
            processor = processors.get(subject)
            leaving = members.pop(subject, None)
            if leaving is not None:
                retire(subject, leaving.ed25519)
                no_longer_admin(subject, leaving)
                former_members[subject] = r.seq
                keep_an_admin()
            elif pending is not None and pending.status == "pending":
                invitations[subject] = Invitation(pending.email, pending.role, "revoked")
            elif processor is not None and processor.active:
                processors[subject] = ProcessorEntry(
                    processor.entry_id,
                    processor.descriptor_sha256,
                    processor.x25519,
                    processor.ed25519,
                    processor.access,
                    active=False,
                    removed_epoch=epoch,
                )
            else:
                raise fail("nothing to remove")
        elif r.type == "epoch":
            if r.int_field("epoch") != epoch + 1:
                raise fail(f"epoch {r.int_field('epoch')} does not follow {epoch}")
            epoch += 1
            epochs[epoch] = EpochEntry(r.bytes_field("publicKey"), digest)
        elif r.type == "manifest":
            latest = manifest[0] if manifest else 0
            if r.int_field("version") != latest + 1:
                raise fail(f"version {r.int_field('version')} does not follow {latest}")
            manifest = (latest + 1, r.bytes_field("sha256"))
            manifests[latest + 1] = manifest[1]
        elif r.type == "pipeline":
            latest = pipeline[0] if pipeline else 0
            if r.int_field("version") != latest + 1:
                raise fail(f"version {r.int_field('version')} does not follow {latest}")
            pipeline = (latest + 1, r.bytes_field("sha256"))
            pipelines[latest + 1] = pipeline[1]
        elif r.type == "escrow":
            # Only before the first epoch, and once: a keyed project never becomes open (1.10).
            if epoch != 0:
                raise fail("the project is keyed already")
            if escrow is not None:
                raise fail("the project is open already")
            escrow = r.bytes_field("x25519")
        elif r.type == "escrow-signer":
            # Only in an open project, and once (1.11).
            if escrow is None:
                raise fail("the project is end-to-end encrypted")
            if escrow_signer is not None:
                raise fail("the project has an escrow signer already")
            escrow_signer = r.bytes_field("ed25519")
        elif r.type == "processor":
            processor_id = r.str_field("processorId")
            used = used_as(processor_id)
            if used is not None:
                raise fail(f"processor ID reused (already {used})")
            processors[processor_id] = ProcessorEntry(
                r.str_field("entryId"),
                r.bytes_field("descriptorSha256"),
                r.bytes_field("x25519"),
                r.bytes_field("ed25519"),
                r.str_field("access"),
                active=True,
            )
        head_seq, head_hash = r.seq, digest

    if pinned is None:
        raise _rejected("the log has no genesis record")
    if anchor_signer is not None and not anchored:
        raise _rejected("no record is signed by the anchor key")
    # The project's own ID as a member is the server (1.16): only in an open project's log, and
    # only with the keys its `escrow` and `escrow-signer` records name.
    server = members.get(project)
    if server is not None and (server.x25519 != escrow or server.ed25519 != escrow_signer):
        raise _rejected("the server is a member only of an open project, with the keys it names")
    return LogState(
        project,
        pinned,
        head_seq,
        head_hash,
        members,
        invitations,
        processors,
        epochs,
        epoch,
        manifest,
        manifests,
        former_members,
        retired_keys,
        escrow,
        escrow_signer,
        pipeline,
        pipelines,
        former_admins,
    )


def verify_epoch_record(state: LogState, record: BytesLike) -> EpochEntry:
    """Checks that ``record`` is the logged record of the current epoch (§14.2), as a processor
    does before sealing outputs to the epoch key. Returns that epoch's entry; the epoch number is
    ``state.epoch``."""
    current = state.epochs.get(state.epoch)
    if current is None or record_hash(record) != current.record_hash:
        raise _rejected("not the record of the current epoch")
    return current


# Key modes by writer (§2.3, YGG1 1.1).

ObjectKind = Literal[
    "patient",
    "study",
    "series",
    "asset",
    "folder",
    "annotation",
    "job-log",
    "manifest-text",
    "audit-reason",
    "project-secret",
    "project-text",
    "export-parameters",
    "bound-export-parameters",
    "export-link",
]
Writer = Literal["member", "processor"]
_WRITERS: dict[str, frozenset[str]] = {
    "patient": frozenset({"member"}),
    "study": frozenset({"member"}),
    # A processor's series is a derived series (YGG1 1.8): its metadata is sealed and signed.
    "series": frozenset({"member", "processor"}),
    "asset": frozenset({"member", "processor"}),
    "folder": frozenset({"member"}),
    "annotation": frozenset({"member", "processor"}),
    "job-log": frozenset({"processor"}),
    "manifest-text": frozenset({"member"}),
    "audit-reason": frozenset({"member"}),
    "project-secret": frozenset({"member"}),
    "project-text": frozenset({"member"}),
    "export-parameters": frozenset({"member"}),
    "bound-export-parameters": frozenset({"member"}),
    "export-link": frozenset({"member"}),
}
_WRITER_MODE = {"member": "derived", "processor": "sealed"}


def check_key_mode(kind: str, writer: str, key_mode: str) -> None:
    """Checks that an object's key mode is the one its writer uses (§2.3): members ``derived``,
    processors ``sealed``; only processors write job logs and only members write the other member
    kinds. Anything else is ``rejected``, above all a ``sealed`` key on a member-written kind."""
    writers = _WRITERS.get(kind)
    if writers is None:
        raise _invalid("unknown object kind")
    if writer not in _WRITER_MODE:
        raise _invalid("unknown writer")
    if key_mode not in _KEY_MODE_CODES:
        raise _invalid("unknown key mode")
    if writer not in writers:
        raise _rejected(f"a {writer} does not write {kind} objects")
    if _WRITER_MODE[writer] != key_mode:
        raise _rejected(f"a {writer}'s {kind} uses key mode {_WRITER_MODE[writer]}")


# Processor output signatures (§6.2, YGG1 1.1; version 2 of the message binds the statement the
# output was written under, YGG1 1.3).

OutputType = Literal["asset", "annotation-payload", "job-log", "entity-meta"]
# `entity-meta` since YGG1 1.8: the metadata of a derived series and of its assets.
_OUTPUT_TYPES = frozenset({"asset", "annotation-payload", "job-log", "entity-meta"})
_OUTPUT_LABEL = b"YGG1-OUT"
SIGNATURE_BYTES = 64


@dataclass(frozen=True)
class Output:
    """What a processor's output signature covers (§6.2)."""

    processor_id: str
    """The processor's registration ID."""
    type: str
    """``asset``, ``annotation-payload``, ``job-log`` or (YGG1 1.8) ``entity-meta``."""
    object_id: str
    epoch: int
    """The epoch the key is sealed to."""
    sealed_key: bytes
    """The object key HPKE-sealed to the epoch key (80 bytes)."""
    content: bytes
    """The container header (37 bytes) of an asset, the sealed small object otherwise."""
    revision: int = 0
    """The annotation revision for ``annotation-payload``, the metadata revision for
    ``entity-meta``; 0 otherwise."""
    statement_hash: bytes | None = None
    """``H(statement)`` of the job or export statement the output was written under (§6.3, YGG1
    1.3): the message is then version 2. None for a version 1 output (before 1.3)."""


def output_message(root: bytes, output: Output) -> bytes:
    """The signed message of an output (§6.2), for the project's log ``root``: version 2 with a
    statement hash, version 1 without."""
    root = _require_bytes(root, ROOT_BYTES, "log root")
    statement = (
        None
        if output.statement_hash is None
        else _require_bytes(output.statement_hash, 32, "statement hash")
    )
    if output.type not in _OUTPUT_TYPES:
        raise _invalid("bad output type")
    if not _is_uint(output.revision, MAX_EPOCH):
        raise _invalid("revision out of range")
    epoch = _check_epoch(output.epoch)
    sealed_key = _require_bytes(output.sealed_key, SEALED_KEY_BYTES, "sealed key")
    if not isinstance(output.content, (bytes, bytearray, memoryview)):
        raise _invalid("content must be bytes")
    return (
        _OUTPUT_LABEL
        + bytes([1 if statement is None else 2])
        + root
        + _id_bytes(output.processor_id)
        + (b"" if statement is None else statement)
        + _label_bytes(output.type)
        + _id_bytes(output.object_id)
        + output.revision.to_bytes(4, "big")
        + epoch.to_bytes(4, "big")
        + sealed_key
        + _sha256(bytes(output.content))
    )


def sign_output(seed: bytes, root: bytes, output: Output) -> bytes:
    """Signs an output with the processor's Ed25519 seed (its keys file's ``ed25519.seed``)."""
    signing_key = SigningKey(_require_bytes(seed, KEY_BYTES, "Ed25519 seed"))
    return bytes(signing_key.sign(output_message(root, output)).signature)


def verify_output_signature(
    public_key: bytes, root: bytes, output: Output, signature: BytesLike
) -> None:
    """Checks an output's signature under an Ed25519 public key (``authentication-failed``)."""
    message = output_message(root, output)
    if len(signature) != SIGNATURE_BYTES or not _signature_ok(
        public_key, message, bytes(signature)
    ):
        raise Ygg1Error("authentication-failed", "bad output signature")


def check_not_after_removal(processor: ProcessorEntry, epoch: int) -> None:
    """Refuses an output a removed processor sealed to an epoch after its removal (§6.2, YGG1
    1.3; review finding R1-L2): ``rejected``. Its earlier outputs pass."""
    if processor.active or processor.removed_epoch is None:
        return
    if epoch > processor.removed_epoch:
        raise _rejected(
            f"an output of epoch {epoch} by a processor removed at epoch {processor.removed_epoch}"
        )


def verify_output(state: LogState, output: Output, signature: BytesLike) -> None:
    """Checks an output against a replayed log (§6.2): the root is the log's, the processor is one
    the log registered (``rejected`` otherwise) and, if it was removed, the output's epoch is not
    later than its removal (``rejected``), and the signature verifies under its key."""
    processor = state.processors.get(str(output.processor_id))
    if processor is None:
        raise _rejected("the log registers no such processor")
    check_not_after_removal(processor, output.epoch)
    verify_output_signature(processor.ed25519, state.root, output, signature)


# Signed export and job statements (§6.3, YGG1 1.3; review findings R1-H1, R1-M3).

_EXPORT_DOMAIN = b"YGG1-EXPORT"
_JOB_DOMAIN = b"YGG1-JOB"
_STATEMENT_VERSION = 1
_TARGET_KINDS = frozenset({"patient", "study", "series", "asset", "annotation"})
_MAX_TARGETS = 0xFFFF


@dataclass(frozen=True)
class StatementParameters:
    """A statement's parameters: the ``GrantedPayload``'s ID and epoch, and the SHA-256 of its
    exact sealed small object (its ``ciphertext`` bytes)."""

    id: str
    epoch: int
    sha256: bytes


@dataclass(frozen=True)
class ExportStatement:
    """What an admin signs when creating an export (§6.3)."""

    root: bytes
    export_id: str
    signer: str
    """The signing admin's user ID."""
    worker_id: str
    """The export worker's registration ID."""
    destination: str
    days: int
    parameters: StatementParameters


@dataclass(frozen=True)
class StatementTarget:
    kind: str
    id: str


@dataclass(frozen=True)
class GrantsDigest:
    """The grants of a per-job job as a statement names them: their count and digest."""

    count: int
    sha256: bytes


@dataclass(frozen=True)
class StatementGrant:
    """A key a job grants besides its parameters': the object, its key's epoch, the sealed key."""

    object_id: str
    epoch: int
    key: bytes


@dataclass(frozen=True)
class JobStatement:
    """What a member signs when triggering a job (§6.3)."""

    root: bytes
    job_id: str
    signer: str
    """The signing member's user ID."""
    processor_id: str
    targets: tuple[StatementTarget, ...]
    """In ID order, as encoded."""
    parameters: StatementParameters | None
    grants: GrantsDigest | None
    """None for a full-project processor's job, which grants nothing."""


def statement_parameters(
    parameters_id: str, epoch: int, ciphertext: BytesLike
) -> StatementParameters:
    """The statement fields of a ``GrantedPayload``: its ID, epoch and its object's SHA-256."""
    return StatementParameters(str(parameters_id), int(epoch), _sha256(bytes(ciphertext)))


def statement_hash(statement: BytesLike) -> bytes:
    """``H(statement)``, which a version 2 output signature binds (§6.2)."""
    return _sha256(bytes(statement))


def grants_digest(grants: Iterable[StatementGrant]) -> GrantsDigest:
    """The count and digest of a job's grants in object ID order (§6.3); IDs must be distinct."""
    encoded = sorted(
        (
            _id_bytes(grant.object_id),
            _check_epoch(grant.epoch),
            _require_bytes(grant.key, SEALED_KEY_BYTES, "granted key"),
        )
        for grant in grants
    )
    for before, after in itertools.pairwise(encoded):
        if before[0] == after[0]:
            raise _invalid("an object is granted twice")
    if len(encoded) > MAX_EPOCH:
        raise _invalid("too many grants")
    listed = b"".join(oid + epoch.to_bytes(4, "big") + key for oid, epoch, key in encoded)
    return GrantsDigest(len(encoded), _sha256(listed))


def _encode_statement_parameters(parameters: StatementParameters) -> bytes:
    return (
        _id_bytes(parameters.id)
        + _check_epoch(parameters.epoch).to_bytes(4, "big")
        + _require_bytes(parameters.sha256, 32, "parameters hash")
    )


def encode_export_statement(statement: ExportStatement) -> bytes:
    """The bytes of an export statement (§6.3)."""
    root = _require_bytes(statement.root, ROOT_BYTES, "log root")
    destination = statement.destination
    if not isinstance(destination, str) or not _DESTINATION.fullmatch(destination):
        raise _invalid("bad destination")
    if not _is_uint(statement.days, 0xFF) or statement.days < 1:
        raise _invalid("days out of range")
    return (
        _EXPORT_DOMAIN
        + bytes([_STATEMENT_VERSION])
        + root
        + _id_bytes(statement.export_id)
        + _id_bytes(statement.signer)
        + _id_bytes(statement.worker_id)
        + _label_bytes(destination)
        + bytes([statement.days])
        + _encode_statement_parameters(statement.parameters)
    )


def _sorted_targets(targets: Iterable[StatementTarget]) -> list[tuple[bytes, StatementTarget]]:
    encoded = []
    for target in targets:
        if target.kind not in _TARGET_KINDS:
            raise _invalid("unknown target kind")
        encoded.append((_id_bytes(target.id), target))
    if not 1 <= len(encoded) <= _MAX_TARGETS:
        raise _invalid("1 to 65535 targets")
    encoded.sort(key=lambda item: item[0])
    for before, after in itertools.pairwise(encoded):
        if before[0] == after[0]:
            raise _invalid("a target is listed twice")
    return encoded


def encode_job_statement(statement: JobStatement) -> bytes:
    """The bytes of a job statement (§6.3): targets in ID order."""
    root = _require_bytes(statement.root, ROOT_BYTES, "log root")
    targets = _sorted_targets(statement.targets)
    grants = statement.grants
    if grants is not None:
        if not _is_uint(grants.count, MAX_EPOCH):
            raise _invalid("grant count out of range")
        _require_bytes(grants.sha256, 32, "grants digest")
    return (
        _JOB_DOMAIN
        + bytes([_STATEMENT_VERSION])
        + root
        + _id_bytes(statement.job_id)
        + _id_bytes(statement.signer)
        + _id_bytes(statement.processor_id)
        + len(targets).to_bytes(2, "big")
        + b"".join(_label_bytes(target.kind) + raw for raw, target in targets)
        + (
            b"\x00"
            if statement.parameters is None
            else b"\x01" + _encode_statement_parameters(statement.parameters)
        )
        + (b"\x00" if grants is None else b"\x01" + grants.count.to_bytes(4, "big") + grants.sha256)
    )


class _StatementReader:
    """Reads a statement's bytes in order; any shortfall or leftover is ``malformed``."""

    def __init__(self, data: BytesLike) -> None:
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise _invalid("a statement is bytes")
        self.data = bytes(data)
        self.offset = 0

    def take(self, length: int) -> bytes:
        if self.offset + length > len(self.data):
            raise _malformed("the statement is short")
        out = self.data[self.offset : self.offset + length]
        self.offset += length
        return out

    def u8(self) -> int:
        return self.take(1)[0]

    def u32(self) -> int:
        return int.from_bytes(self.take(4), "big")

    def id(self) -> str:
        return _uuid_from_bytes(self.take(16))

    def label(self) -> str:
        raw = self.take(self.u8())
        try:
            text = raw.decode("ascii")
        except UnicodeDecodeError:
            raise _malformed("a bad label") from None
        if not _LABEL.fullmatch(text):
            raise _malformed("a bad label")
        return text

    def epoch(self) -> int:
        epoch = self.u32()
        if epoch < 1:
            raise _malformed("epoch 0")
        return epoch

    def flag(self) -> bool:
        flag = self.u8()
        if flag > 1:
            raise _malformed("a flag other than 0 or 1")
        return flag == 1

    def parameters(self) -> StatementParameters:
        return StatementParameters(self.id(), self.epoch(), self.take(32))

    def head(self, domain: bytes) -> None:
        if self.take(len(domain)) != domain:
            raise _malformed("another domain")
        if self.u8() != _STATEMENT_VERSION:
            raise _malformed("unknown statement version")

    def end(self) -> None:
        if self.offset != len(self.data):
            raise _malformed("trailing bytes")


def decode_export_statement(data: BytesLike) -> ExportStatement:
    """Decodes an export statement (§6.3); anything off the canonical encoding is ``malformed``."""
    r = _StatementReader(data)
    r.head(_EXPORT_DOMAIN)
    root = r.take(ROOT_BYTES)
    export_id, signer, worker_id = r.id(), r.id(), r.id()
    destination = r.label()
    days = r.u8()
    if days < 1:
        raise _malformed("days out of range")
    parameters = r.parameters()
    r.end()
    return ExportStatement(root, export_id, signer, worker_id, destination, days, parameters)


def decode_job_statement(data: BytesLike) -> JobStatement:
    """Decodes a job statement (§6.3); anything off the canonical encoding is ``malformed``."""
    r = _StatementReader(data)
    r.head(_JOB_DOMAIN)
    root = r.take(ROOT_BYTES)
    job_id, signer, processor_id = r.id(), r.id(), r.id()
    count = int.from_bytes(r.take(2), "big")
    if count < 1:
        raise _malformed("a job without targets")
    targets = []
    last: bytes | None = None
    for _ in range(count):
        kind = r.label()
        if kind not in _TARGET_KINDS:
            raise _malformed("unknown target kind")
        raw = r.take(16)
        if last is not None and last >= raw:
            raise _malformed("targets out of order or repeated")
        last = raw
        targets.append(StatementTarget(kind, _uuid_from_bytes(raw)))
    parameters = r.parameters() if r.flag() else None
    grants = GrantsDigest(r.u32(), r.take(32)) if r.flag() else None
    r.end()
    return JobStatement(root, job_id, signer, processor_id, tuple(targets), parameters, grants)


def sign_export_statement(seed: bytes, statement: ExportStatement) -> tuple[bytes, bytes]:
    """Encodes and signs an export statement with the admin's identity Ed25519 seed; returns
    the statement's bytes and the signature."""
    data = encode_export_statement(statement)
    signing_key = SigningKey(_require_bytes(seed, KEY_BYTES, "Ed25519 seed"))
    return data, bytes(signing_key.sign(data).signature)


def sign_job_statement(seed: bytes, statement: JobStatement) -> tuple[bytes, bytes]:
    """Encodes and signs a job statement with the member's identity Ed25519 seed; returns the
    statement's bytes and the signature."""
    data = encode_job_statement(statement)
    signing_key = SigningKey(_require_bytes(seed, KEY_BYTES, "Ed25519 seed"))
    return data, bytes(signing_key.sign(data).signature)


def _check_statement_signature(
    data: bytes, signature: BytesLike, keys: list[bytes], who: str
) -> None:
    """The statement's signature must verify under one of its signer's ``keys`` in the log."""
    if not keys:
        raise _rejected(f"the statement's signer is not {who} of the log")
    raw = bytes(signature)
    if len(raw) != SIGNATURE_BYTES or not any(_signature_ok(key, data, raw) for key in keys):
        raise Ygg1Error("authentication-failed", "bad statement signature")


def verify_export_statement(
    state: LogState,
    statement: BytesLike,
    signature: BytesLike,
    *,
    export_id: str,
    worker_id: str,
    destination: str,
    days: int,
    parameters: StatementParameters,
    current: bool = False,
) -> ExportStatement:
    """Verifies an export statement (§6.3) against a replayed log and what the lease says: the
    root is the log's and every field the expected one (``rejected`` otherwise), the signer is an
    admin of the log (``rejected``), and the signature verifies under their current key
    (``authentication-failed``). In an open project (1.15) a former admin counts too, for
    parameters of an epoch up to the one current when they stopped being one, so that a release
    which waits outlives its admin; never with ``current``, for a server that takes a new one.
    Returns the decoded statement."""
    data = bytes(statement)
    s = decode_export_statement(data)
    if s.root != state.root:
        raise _rejected("a statement of another project history")
    if (
        s.export_id != str(export_id)
        or s.worker_id != str(worker_id)
        or s.destination != destination
        or s.days != days
        or s.parameters != parameters
    ):
        raise _rejected("the export statement does not match the export")
    past = state.escrow is not None and not current
    keys = state.admin_keys(s.signer, lambda a: past and a.until_epoch >= s.parameters.epoch)
    _check_statement_signature(data, signature, keys, "an admin")
    return s


def verify_job_statement(
    state: LogState,
    statement: BytesLike,
    signature: BytesLike,
    *,
    job_id: str,
    processor_id: str,
    targets: Iterable[StatementTarget],
    parameters: StatementParameters | None,
    grants: GrantsDigest | None,
) -> JobStatement:
    """Verifies a job statement (§6.3) against a replayed log and what the lease says: the root is
    the log's, the job, processor, targets (as a set), parameters and grants the expected ones
    (``rejected`` otherwise), the signer a member of the log or, in an open project (1.14), the
    project itself under the escrow signer (``rejected``), and the signature verifies under that
    key (``authentication-failed``). Returns the decoded statement."""
    data = bytes(statement)
    s = decode_job_statement(data)
    if s.root != state.root:
        raise _rejected("a statement of another project history")
    expected = tuple(target for _, target in _sorted_targets(targets))
    if (
        s.job_id != str(job_id)
        or s.processor_id != str(processor_id)
        or s.targets != expected
        or s.parameters != parameters
        or s.grants != grants
    ):
        raise _rejected("the job statement does not match the job")
    if s.signer == state.project_id:
        # A job the server started itself in an open project (YGG1 1.14): signed with the log's
        # escrow signer (1.11), which an end-to-end encrypted log never has.
        if state.escrow_signer is None:
            raise _rejected("the project has no escrow signer")
        if len(signature) != SIGNATURE_BYTES or not _signature_ok(
            state.escrow_signer, data, bytes(signature)
        ):
            raise Ygg1Error("authentication-failed", "bad statement signature")
    else:
        member = state.members.get(s.signer)
        keys = [member.ed25519] if member is not None else []
        _check_statement_signature(data, signature, keys, "a member")
    return s


# Signed snapshot statements (§6.4, YGG1 1.6): the admin who freezes a dataset release
# signs what it holds, so a server cannot add, drop or swap an object or a revision.

_SNAPSHOT_DOMAIN = b"YGG1-SNAPSHOT"


@dataclass(frozen=True)
class SnapshotEntry:
    """One object a snapshot holds: an annotation at a revision (from 1), anything else at 0."""

    kind: str
    id: str
    revision: int


@dataclass(frozen=True)
class EntriesDigest:
    """A snapshot's entries as its statement names them: their count and digest."""

    count: int
    sha256: bytes


@dataclass(frozen=True)
class SnapshotStatement:
    """What an admin signs when freezing a snapshot (§6.4)."""

    root: bytes
    snapshot_id: str
    signer: str
    """The signing admin's user ID."""
    manifest_version: int
    consensus: bool
    """Whether a recorded consensus replaced the readers' opinions it combines."""
    entries: EntriesDigest
    notes: bytes
    """The SHA-256 of the exact sealed notes (the snapshot's ``project-text`` small object)."""


def _entry_bytes(entry: SnapshotEntry) -> tuple[bytes, bytes]:
    if entry.kind not in _TARGET_KINDS:
        raise _invalid("unknown entry kind")
    annotation = entry.kind == "annotation"
    if not _is_uint(entry.revision, MAX_EPOCH) or (
        entry.revision < 1 if annotation else entry.revision != 0
    ):
        raise _invalid("annotations name a revision from 1, other objects revision 0")
    raw = _id_bytes(entry.id)
    return raw, _label_bytes(entry.kind) + raw + entry.revision.to_bytes(4, "big")


def entries_digest(entries: Iterable[SnapshotEntry]) -> EntriesDigest:
    """The count and digest of a snapshot's entries (§6.4): each ``u8(len(kind)) ‖ kind ‖
    objectId ‖ u32be(revision)``, in object ID order; IDs must be distinct and one at least."""
    encoded = sorted((_entry_bytes(entry) for entry in entries), key=lambda item: item[0])
    for before, after in itertools.pairwise(encoded):
        if before[0] == after[0]:
            raise _invalid("an object is listed twice")
    if not 1 <= len(encoded) <= MAX_EPOCH:
        raise _invalid("1 to 4294967295 entries")
    digest = hashlib.sha256()
    for _, data in encoded:
        digest.update(data)
    return EntriesDigest(len(encoded), digest.digest())


def encode_snapshot_statement(statement: SnapshotStatement) -> bytes:
    """The bytes of a snapshot statement (§6.4)."""
    root = _require_bytes(statement.root, ROOT_BYTES, "log root")
    if not isinstance(statement.consensus, bool):
        raise _invalid("consensus is a flag")
    entries = statement.entries
    if not _is_uint(entries.count, MAX_EPOCH) or entries.count < 1:
        raise _invalid("entry count out of range")
    return (
        _SNAPSHOT_DOMAIN
        + bytes([_STATEMENT_VERSION])
        + root
        + _id_bytes(statement.snapshot_id)
        + _id_bytes(statement.signer)
        + _check_epoch(statement.manifest_version).to_bytes(4, "big")
        + bytes([1 if statement.consensus else 0])
        + entries.count.to_bytes(4, "big")
        + _require_bytes(entries.sha256, 32, "entries digest")
        + _require_bytes(statement.notes, 32, "notes hash")
    )


def decode_snapshot_statement(data: BytesLike) -> SnapshotStatement:
    """Decodes a snapshot statement (§6.4); anything off the canonical encoding is
    ``malformed``."""
    r = _StatementReader(data)
    r.head(_SNAPSHOT_DOMAIN)
    root = r.take(ROOT_BYTES)
    snapshot_id, signer = r.id(), r.id()
    manifest_version = r.u32()
    if manifest_version < 1:
        raise _malformed("manifest version 0")
    consensus = r.flag()
    count = r.u32()
    if count < 1:
        raise _malformed("a snapshot without entries")
    entries = EntriesDigest(count, r.take(32))
    notes = r.take(32)
    r.end()
    return SnapshotStatement(root, snapshot_id, signer, manifest_version, consensus, entries, notes)


def sign_snapshot_statement(seed: bytes, statement: SnapshotStatement) -> tuple[bytes, bytes]:
    """Encodes and signs a snapshot statement with the admin's identity Ed25519 seed; returns the
    statement's bytes and the signature."""
    data = encode_snapshot_statement(statement)
    signing_key = SigningKey(_require_bytes(seed, KEY_BYTES, "Ed25519 seed"))
    return data, bytes(signing_key.sign(data).signature)


def verify_snapshot_statement(
    state: LogState,
    statement: BytesLike,
    signature: BytesLike,
    *,
    snapshot_id: str,
    manifest_version: int,
    consensus: bool,
    entries: EntriesDigest,
    notes: bytes,
    current: bool = False,
) -> SnapshotStatement:
    """Verifies a snapshot statement (§6.4) against a replayed log and what the server holds: the
    root is the log's and every field the expected one (``rejected`` otherwise), the signer is an
    admin of the log, or (1.15) was one while the statement's manifest version or a later one was
    current (``rejected``), and the signature verifies under the key they had as such
    (``authentication-failed``). ``current``: only an admin of now, for a server that takes a new
    snapshot. Returns the decoded statement."""
    data = bytes(statement)
    s = decode_snapshot_statement(data)
    if s.root != state.root:
        raise _rejected("a statement of another project history")
    if (
        s.snapshot_id != str(snapshot_id)
        or s.manifest_version != manifest_version
        or s.consensus != consensus
        or s.entries != entries
        or s.notes != bytes(notes)
    ):
        raise _rejected("the snapshot statement does not match the snapshot")
    keys = state.admin_keys(
        s.signer, lambda a: not current and a.until_manifest >= s.manifest_version
    )
    _check_statement_signature(data, signature, keys, "an admin")
    return s


# Annotation signatures (§6.5, YGG1 1.7): the member who writes an annotation revision
# signs it with their identity's Ed25519 key, so a reader can tell who wrote it whatever the
# server's plaintext columns say.

_ANNOTATION_DOMAIN = b"YGG1-ANNOT"
_RULE = re.compile(r"[a-z0-9-]{1,32}")


@dataclass(frozen=True)
class AnnotationSignature:
    """What an annotation signature covers (§6.5)."""

    root: bytes
    signer: str
    """The signing member's user ID."""
    author: str
    """The annotation's author: the reader whose opinion it is, or the reviewer who created a
    consensus (for a migrated revision, the author the migrating admin kept)."""
    annotation_id: str
    revision: int
    epoch: int
    """The epoch the payload's key is derived for."""
    context: BoundContext
    """The ``annotation-payload`` context the payload is bound to (§4.1)."""
    consensus: str | None
    """A consensus's rule, or ``None`` for a reader's annotation."""
    derived_from: tuple[str, ...]
    """The annotations the revision was derived from, in any order; distinct."""
    payload: bytes
    """The exact sealed ``annotation-payload`` small object."""


def annotation_message(a: AnnotationSignature) -> bytes:
    """The signed message of an annotation revision (§6.5)."""
    root = _require_bytes(a.root, ROOT_BYTES, "log root")
    if not _is_uint(a.revision, MAX_EPOCH) or a.revision < 1:
        raise _invalid("revision out of range")
    if not _is_uint(a.epoch, MAX_EPOCH) or a.epoch < 1:
        raise _invalid("epoch out of range")
    if a.context.type != "annotation-payload":
        raise _invalid("not an annotation-payload context")
    consensus = a.consensus or ""
    if a.consensus is not None and (
        not isinstance(a.consensus, str) or not _RULE.fullmatch(a.consensus)
    ):
        raise _invalid("bad consensus rule")
    derived = sorted(_id_bytes(item) for item in a.derived_from)
    for before, after in itertools.pairwise(derived):
        if before == after:
            raise _invalid("an annotation is named twice in derivedFrom")
    if len(derived) > 0xFFFF:
        raise _invalid("too many derivedFrom")
    return b"".join(
        (
            _ANNOTATION_DOMAIN,
            bytes([1]),
            root,
            _id_bytes(a.signer),
            _id_bytes(a.author),
            _id_bytes(a.annotation_id),
            a.revision.to_bytes(4, "big"),
            a.epoch.to_bytes(4, "big"),
            hashlib.sha256(encode_bound_context(a.context)).digest(),
            _label_bytes(consensus),
            len(derived).to_bytes(2, "big"),
            *derived,
            hashlib.sha256(bytes(a.payload)).digest(),
        )
    )


def sign_annotation(seed: bytes, a: AnnotationSignature) -> bytes:
    """Signs an annotation revision with the member's identity Ed25519 seed."""
    message = annotation_message(a)
    signing_key = SigningKey(_require_bytes(seed, KEY_BYTES, "Ed25519 seed"))
    return bytes(signing_key.sign(message).signature)


@dataclass(frozen=True)
class AnnotationSigner:
    """Which of the signer's keys verified an annotation signature."""

    current: bool
    """True under the signer's current key, False under one the log retired (§14.1)."""
    admin: bool
    """Whether that key was an admin's (YGG1 1.15): it is now, or it was at the payload's epoch
    and the task's manifest version, or later. A migration needs an admin (§6.5)."""


def annotation_signer(
    state: LogState, a: AnnotationSignature, signature: BytesLike
) -> AnnotationSigner:
    """Verifies an annotation signature against a replayed log (§6.5): the message is rebuilt with
    the log's root (``a.root`` is ignored); the signer's keys are their current key, if they are a
    member, and the keys the log retired at an epoch at or after the payload's (``rejected`` when
    there is none); the signature must verify under one of them (``authentication-failed``)."""
    message = annotation_message(replace(a, root=state.root))
    keys: list[tuple[bytes, bool]] = []
    member = state.members.get(a.signer)
    if member is not None:
        keys.append((member.ed25519, True))
    keys.extend(
        (retired.ed25519, False)
        for retired in state.retired_keys.get(a.signer, ())
        if retired.until_epoch >= a.epoch
    )
    if not keys:
        raise _rejected("the log bound no key to the signer for the payload's epoch")
    raw = bytes(signature)
    verified = (pair for pair in keys if _signature_ok(pair[0], message, raw))
    found = next(verified, None) if len(raw) == SIGNATURE_BYTES else None
    if found is None:
        raise Ygg1Error("authentication-failed", "bad annotation signature")
    key, current = found
    version = int(str(a.context.task).rpartition("@")[2])
    admins = state.admin_keys(
        a.signer, lambda former: former.until_epoch >= a.epoch and former.until_manifest >= version
    )
    return AnnotationSigner(current, key in admins)


def verify_annotation(state: LogState, a: AnnotationSignature, signature: BytesLike) -> bool:
    """``annotation_signer``'s ``current``: True under the signer's current key, False under a
    retired one."""
    return annotation_signer(state, a, signature).current


# Processor claims (§6.6, YGG1 1.12): a processor proves to the server that it holds the keys of
# its registrations, so the server can hand it their tokens without anyone copying them.

_CLAIM_DOMAIN = b"YGG1-CLAIM"
_ORIGIN = re.compile(r"https?://([a-z0-9.-]+|\[[0-9a-f:]+\])(:[0-9]{1,5})?")
_MAX_TIME = 2**53 - 1


@dataclass(frozen=True)
class ProcessorClaim:
    """What a processor signs to collect the tokens of its registrations (§6.6)."""

    origin: str
    """The server's origin as the processor addresses it (``https://host[:port]``)."""
    x25519: bytes
    ed25519: bytes
    """The processor's Ed25519 public key, which signs the claim."""
    time: int
    """When the processor made the claim, in milliseconds since the Unix epoch."""


def encode_processor_claim(claim: ProcessorClaim) -> bytes:
    """The bytes of a processor claim (§6.6)."""
    origin = claim.origin
    if not isinstance(origin, str) or len(origin) > 255 or not _ORIGIN.fullmatch(origin):
        raise _invalid("an origin is http(s)://host[:port], lowercase, at most 255 bytes")
    if (
        not isinstance(claim.time, int)
        or isinstance(claim.time, bool)
        or not 0 <= claim.time <= _MAX_TIME
    ):
        raise _invalid("time out of range")
    return (
        _CLAIM_DOMAIN
        + bytes([_STATEMENT_VERSION, len(origin)])
        + origin.encode("ascii")
        + _require_bytes(claim.x25519, PUBLIC_KEY_BYTES, "X25519 public key")
        + _require_bytes(claim.ed25519, PUBLIC_KEY_BYTES, "Ed25519 public key")
        + claim.time.to_bytes(8, "big")
    )


def decode_processor_claim(data: BytesLike) -> ProcessorClaim:
    """Decodes a processor claim (§6.6); anything off the canonical encoding is ``malformed``."""
    r = _StatementReader(data)
    r.head(_CLAIM_DOMAIN)
    raw = r.take(r.u8())
    try:
        origin = raw.decode("ascii")
    except UnicodeDecodeError:
        raise _malformed("a bad origin") from None
    if not _ORIGIN.fullmatch(origin):
        raise _malformed("a bad origin")
    x25519, ed25519 = r.take(PUBLIC_KEY_BYTES), r.take(PUBLIC_KEY_BYTES)
    time = int.from_bytes(r.take(8), "big")
    if time > _MAX_TIME:
        raise _malformed("time out of range")
    r.end()
    return ProcessorClaim(origin, x25519, ed25519, time)


def sign_processor_claim(seed: bytes, claim: ProcessorClaim) -> tuple[bytes, bytes]:
    """Encodes and signs a processor claim with the processor's Ed25519 seed; returns the claim's
    bytes and the signature."""
    data = encode_processor_claim(claim)
    signing_key = SigningKey(_require_bytes(seed, KEY_BYTES, "Ed25519 seed"))
    return data, bytes(signing_key.sign(data).signature)


def verify_processor_claim(claim: BytesLike, signature: BytesLike) -> ProcessorClaim:
    """Verifies a processor claim (§6.6): it decodes (``malformed``) and its signature verifies
    under the Ed25519 key it names (``authentication-failed``). The origin and time are the
    server's to check. Returns the decoded claim."""
    data = bytes(claim)
    decoded = decode_processor_claim(data)
    if len(signature) != SIGNATURE_BYTES or not _signature_ok(
        decoded.ed25519, data, bytes(signature)
    ):
        raise Ygg1Error("authentication-failed", "bad claim signature")
    return decoded
