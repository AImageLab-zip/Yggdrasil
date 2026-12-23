"""The claim loop: claim a job, decrypt its inputs, run the processor's function, seal and upload
what it produced, post the results and complete the job (processor API §3, §4).

``jobs`` jobs run at a time in one process (1 by default), each with its own lease and
heartbeats, every ``heartbeatSeconds`` while it runs; within a job, ``transfers`` downloads or
uploads go at once. A dropped download resumes with a Range request. A cancelled job, or a lost
lease, stops the job: the function's outputs are discarded. Shutdown is graceful:
:meth:`Runner.stop` (the first SIGINT or SIGTERM under ``ygg-processor run``) stops claiming and
lets the current jobs finish.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import inspect
import json
import logging
import os
import sys
import tempfile
import threading
import time
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Coroutine,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx2
import jsonschema

from .client import ApiError, Backoff, ProcessorApi, Storage
from .crypto import (
    CHUNK_SIZE,
    HEADER_BYTES,
    NO_PARAMETERS_HASH,
    AssetDecryptor,
    AssetHeader,
    BoundContext,
    ChainEntry,
    EpochKey,
    EpochWrap,
    LogState,
    Output,
    StatementGrant,
    StatementTarget,
    Ygg1Error,
    check_key_mode,
    derive_object_key,
    encrypt_asset,
    epoch_secret,
    grants_digest,
    open_bound_object,
    open_epoch_chain,
    open_key,
    open_session_message,
    parameters_hash,
    random_object_key,
    seal_bound_object,
    seal_key,
    seal_session_message,
    session_key,
    sign_output,
    statement_hash,
    statement_parameters,
    uuid7,
    verify_job_statement,
)
from .job import (
    METADATA_ONLY,
    Annotation,
    Asset,
    Entity,
    Job,
    JobCancelled,
    OutputAsset,
    input_suffix,
    missing_labels,
)
from .keys import ProcessorKeys
from .session import (
    MAX_MESSAGE_BYTES,
    Message,
    MessageError,
    Session,
    SessionHandler,
    SessionSocket,
    error_message,
)
from .trust import (
    Pin,
    TrustError,
    Verified,
    check_context,
    check_derivation,
    check_member_signature,
    check_written_by,
    sync_log,
)

__all__ = ["Connector", "ProcessorFunction", "Runner", "StopJob", "websocket_connect"]

log = logging.getLogger("yggdrasil_processor")

ProcessorFunction = Callable[[Job], None] | Callable[[Job], Awaitable[None]]
Connector = Callable[[str, dict[str, str]], contextlib.AbstractAsyncContextManager[SessionSocket]]
"""Opens a session's WebSocket: the URL and the headers (the token)."""
_SEALED_OVERHEAD = 1 + 24 + 16
"""What sealing adds to a session message (YGG1 §4.1)."""
_WAITING_MESSAGES = 1024
"""How many messages may wait while the handler answers one: over four minutes of dictated audio.
Beyond that the connection stops reading, both sides' pings go unanswered and the session ends."""


@contextlib.asynccontextmanager
async def websocket_connect(url: str, headers: dict[str, str]) -> AsyncIterator[SessionSocket]:
    """The session's WebSocket, with ``websockets``."""
    from websockets.asyncio.client import connect

    async with connect(
        url,
        additional_headers=headers,
        max_size=MAX_MESSAGE_BYTES,
        max_queue=_WAITING_MESSAGES,
        open_timeout=30,
    ) as socket:
        yield socket


_PARENT_KIND = {"study": "patient", "series": "study"}
_ENTITY_KINDS = frozenset({"patient", "study", "series"})
"""Kinds only members write (specs/ygg1 §2.3): their keys are ``derived``, never ``sealed``.
Assets and annotations have either writer: the lease says which (a source asset carries
metadata, an annotation's envelope names its author), and a processor's output must carry a
signature that verifies (§6.2) before its ``sealed`` key is used (YGG1 1.3; R1-M3)."""

_BATCH = 50
_BATCH_SERIES = 100
"""Derived series per request (the API's limit)."""
"""Assets per upload request and annotations per results request."""
_LOG_FLUSH_SECONDS = 2.0
_EPOCH_RETRIES = 3
MAX_JOBS = 64
MAX_TRANSFERS = 64


class StopJob(Exception):
    """The job must stop without failing it: it was cancelled or its lease was lost."""


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _unb64(value: str) -> bytes:
    return base64.b64decode(value)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def check_bindings(outputs: Sequence[Mapping[str, Any]], entry: Mapping[str, Any]) -> None:
    """A lease's output bindings (its ``outputs``) against the processor's verified step: each
    output it binds to a task or modality entry is bound there by the signed step. The server
    makes the lease from that step, so a difference means it altered the binding; the job then
    writes nothing (a pipeline changed after the context was loaded is reloaded beforehand)."""
    # An output may be bound to several tasks (one processor's caption into two text tasks): a
    # lease's binding must be one of them.
    signed = {
        (str(b.get("output")), b.get("task"), b.get("modality"))
        for b in entry.get("outputs", [])
        if isinstance(b, Mapping)
    }
    for binding in outputs:
        task = binding.get("task")
        leased = (
            str(binding.get("output")),
            str(task).rsplit("@", 1)[0] if task is not None else None,
            binding.get("modality"),
        )
        if leased not in signed:
            raise TrustError(
                f"the lease binds output {binding.get('output')!r} otherwise than the processor's "
                "step in the signed pipeline"
            )


@dataclass
class Context:
    """The verified context: what outputs are sealed to and the epoch keys of full access."""

    raw: dict[str, Any]
    verified: Verified
    state: LogState
    epoch_keys: dict[int, EpochKey]
    processor_id: str
    signing_seed: bytes
    """The processor's Ed25519 seed: every output is signed (YGG1 1.1 §6.2)."""

    @property
    def epoch(self) -> int:
        return self.verified.epoch

    @property
    def project(self) -> str:
        return self.verified.project

    @property
    def manifest_version(self) -> int:
        return self.verified.manifest_version

    @property
    def manifest(self) -> dict[str, Any]:
        """The current manifest as the signed log publishes it (checked by its SHA-256)."""
        return self.verified.manifest

    @property
    def pipeline_version(self) -> int | None:
        """The verified pipeline's version; None before the project's first (YGG1 1.14)."""
        return self.verified.pipeline["pipelineVersion"] if self.verified.pipeline else None

    def seal(
        self,
        object_id: str,
        plaintext: bytes,
        context: BoundContext,
        revision: int = 0,
        *,
        statement: bytes | None,
    ) -> dict[str, Any]:
        """A signed ``SealedPayload``: a context-bound small object (YGG1 1.1 §4.1, version 2)
        under a fresh key sealed to the epoch key, with the processor's output signature over
        the sealed key and the ciphertext (§6.2). ``context`` is a ``job-log`` (log lines,
        failure details) or ``annotation-payload`` context. ``statement`` is the hash of the
        verified job or export statement (YGG1 1.3: a version 2 signature); None only for the
        failure details of one refused before its statement verified (version 1)."""
        key = random_object_key()
        sealed_key = self.seal_key(object_id, key)
        ciphertext = seal_bound_object(
            key, plaintext, context, object_id=object_id, revision=revision
        )
        signature = self.sign(
            context.type, object_id, sealed_key, ciphertext, revision, statement=statement
        )
        return {
            "epoch": self.epoch,
            "sealedKey": _b64(sealed_key),
            "ciphertext": _b64(ciphertext),
            "signature": _b64(signature),
        }

    def seal_key(self, object_id: str, key: bytes) -> bytes:
        return seal_key(
            self.verified.epoch_public_key,
            key,
            purpose="object-key",
            subject_id=object_id,
            epoch=self.epoch,
        )

    def sign(
        self,
        output_type: str,
        object_id: str,
        sealed_key: bytes,
        content: bytes,
        revision: int = 0,
        *,
        statement: bytes | None,
    ) -> bytes:
        """The output signature (§6.2) under the verified root: ``content`` is an asset's
        37-byte container header or a sealed small object; ``statement`` the hash of the job's
        or export's statement (version 2, YGG1 1.3), None for version 1."""
        return sign_output(
            self.signing_seed,
            self.state.root,
            Output(
                processor_id=self.processor_id,
                type=output_type,
                object_id=object_id,
                epoch=self.epoch,
                sealed_key=sealed_key,
                content=content,
                revision=revision,
                statement_hash=statement,
            ),
        )


def _with_defaults(schema: Any, values: Any) -> Any:
    if not isinstance(schema, dict) or not isinstance(values, dict):
        return values
    out = dict(values)
    for name, prop in (schema.get("properties") or {}).items():
        if name not in out and isinstance(prop, dict) and "default" in prop:
            out[name] = prop["default"]
    return out


@dataclass
class _Sealed:
    """An output asset sealed into a ciphertext file."""

    asset: OutputAsset
    path: Path
    size: int
    sha256: str
    sealed_key: str
    epoch: int
    signature: str
    meta: str | None = None
    """An asset of a derived series: its sealed metadata (YGG1 1.8)."""
    meta_signature: str | None = None


@dataclass
class _Run:
    """One lease being worked on."""

    runner: Runner
    lease: dict[str, Any]
    work: Path
    stopped: threading.Event = field(default_factory=threading.Event)
    reason: str = ""
    lines: list[tuple[int, dict[str, Any]]] = field(default_factory=list)
    lines_lock: threading.Lock = field(default_factory=threading.Lock)
    seq: int = field(default_factory=lambda: time.time_ns() // 1000)
    statement: bytes | None = None
    """The hash of the job's statement once it verified (YGG1 1.3 §6.3): every output's
    signature binds it (§6.2, version 2)."""
    parameters_key: bytes | None = None
    """The key of the job's parameters once opened: an interactive session's key derives from
    it (YGG1 1.5 §4.4)."""

    @property
    def job_id(self) -> str:
        return str(self.lease["job"])

    @property
    def lease_id(self) -> str:
        return str(self.lease["lease"])

    @property
    def api(self) -> ProcessorApi:
        return self.runner.api

    def stop(self, reason: str) -> None:
        if not self.stopped.is_set():
            self.reason = reason
            self.stopped.set()
            log.warning("job %s stops: %s", self.job_id, reason)

    def check(self) -> None:
        if self.stopped.is_set():
            raise StopJob(self.reason)

    def guard(self, error: ApiError) -> None:
        """Turns a lost lease into :class:`StopJob`."""
        if error.slug == "lease-lost":
            self.stop("the lease was lost")
            raise StopJob(self.reason) from error

    # --- Logs ---------------------------------------------------------------------------------

    def add_line(self, entry: dict[str, Any]) -> None:
        """Queues a log line; seq numbers start from the lease's claim time in microseconds, so
        lines of a later lease of the same job are never taken for repeats."""
        with self.lines_lock:
            self.lines.append((self.seq, entry))
            self.seq += 1

    async def flush(self) -> None:
        with self.lines_lock:
            pending, self.lines = self.lines, []
        for start in range(0, len(pending), 1000):
            batch = pending[start : start + 1000]
            for attempt in range(_EPOCH_RETRIES):
                context = self.runner.context
                entries = []
                for seq, entry in batch:
                    line_id = uuid7()
                    content = json.dumps(entry, separators=(",", ":")).encode()
                    entries.append(
                        {
                            "id": line_id,
                            "seq": seq,
                            "time": _now(),
                            "content": context.seal(
                                line_id,
                                content,
                                BoundContext.job_log(context.project, self.job_id),
                                statement=self.statement,
                            ),
                        }
                    )
                try:
                    await self.api.logs(self.job_id, self.lease_id, entries)
                    break
                except ApiError as error:
                    self.guard(error)
                    if error.slug == "epoch-mismatch" and attempt + 1 < _EPOCH_RETRIES:
                        await self.runner.refresh()
                        continue
                    log.warning("job %s: log lines dropped: %s", self.job_id, error)
                    break

    async def flusher(self) -> None:
        while True:
            await asyncio.sleep(_LOG_FLUSH_SECONDS)
            with contextlib.suppress(ApiError, httpx2.TransportError):
                await self.flush()

    async def start(self) -> None:
        """Reports the job running (complete needs it), which is also the first heartbeat."""
        try:
            beat = await self.api.heartbeat(self.job_id, self.lease_id, "running")
        except ApiError as error:
            self.guard(error)
            raise
        if beat.get("status") == "cancelled":
            self.stop("the job was cancelled")
            raise StopJob(self.reason)

    async def heartbeats(self) -> None:
        interval = max(1, int(self.lease["heartbeatSeconds"]))
        while not self.stopped.is_set():
            await asyncio.sleep(interval)
            try:
                beat = await self.api.heartbeat(self.job_id, self.lease_id)
                if beat.get("status") == "cancelled":
                    self.stop("the job was cancelled")
                    return
            except ApiError as error:
                if error.slug == "lease-lost":
                    self.stop("the lease was lost")
                    return
                log.warning("job %s: heartbeat failed: %s", self.job_id, error)
            except httpx2.TransportError as error:
                log.warning("job %s: heartbeat failed: %s", self.job_id, error)

    # --- The statement ------------------------------------------------------------------------

    def _check_statement(self) -> bytes:
        signed = self.lease.get("statement")
        if not isinstance(signed, dict):
            raise TrustError(
                f"job {self.job_id} carries no signed statement (created before YGG1 1.3, or not "
                "by a member's client): trigger it again"
            )
        state = self.runner.context.state
        granted = self.lease.get("parameters")
        per_job = self.runner.context.verified.registration.access == "per-job"
        grants = None
        if per_job:
            grants = grants_digest(
                StatementGrant(
                    str(obj["envelope"]["id"] if obj["kind"] == "annotation" else obj["id"]),
                    int(obj["key"]["epoch"]),
                    _unb64(obj["key"]["grant"]),
                )
                for obj in self.lease["objects"]
                if "grant" in obj["key"]
            )
        data = _unb64(signed["statement"])
        try:
            verify_job_statement(
                state,
                data,
                _unb64(signed["signature"]),
                job_id=self.job_id,
                processor_id=self.runner.processor_id,
                targets=[StatementTarget(t["kind"], str(t["id"])) for t in self.lease["targets"]],
                parameters=None
                if granted is None
                else statement_parameters(
                    str(granted["id"]), int(granted["epoch"]), _unb64(granted["ciphertext"])
                ),
                grants=grants,
            )
        except Ygg1Error as error:
            raise TrustError(
                f"the statement of job {self.job_id} does not verify: no member of the signed log "
                f"asked for it as the lease states it ({error.code}: {error})"
            ) from None
        return statement_hash(data)

    async def check_statement(self) -> None:
        """The job statement (YGG1 1.3 §6.3; review finding R1-M3): signed by a member of the log
        this processor replayed, for this job, this processor, the lease's targets, the exact
        parameters and (per-job access) exactly the lease's grants. Grants and bound parameters
        say which job a key belongs to, never who asked: without this check, a server could make
        up a job, its inputs and its parameters under keys of its own. Checked before any key is
        opened; a signer this replay does not know yet makes it read the log again once."""
        try:
            self.statement = self._check_statement()
        except TrustError:
            await self.runner.refresh()
            self.statement = self._check_statement()

    # --- Inputs -------------------------------------------------------------------------------

    def open_grant(self, object_id: str, sealed: bytes, epoch: int) -> bytes:
        """A key a member granted for this job (YGG1 1.1 §6.1): bound to the root of the log
        this processor replayed against its anchor, so a grant made for the real project does
        not open under a forged log, nor one made under a forged log under the real one."""
        try:
            return open_key(
                self.runner.keys.x25519_private,
                sealed,
                purpose="bound-object-key-grant",
                subject_id=object_id,
                epoch=epoch,
                root=self.runner.context.state.root,
            )
        except Ygg1Error as error:
            raise TrustError(
                f"the key granted for {object_id} does not open under this project's root "
                f"({error.code})"
            ) from None

    def object_key(
        self, object_id: str, access: dict[str, Any], kind: str, writer: str = "member"
    ) -> bytes:
        """An input's key: granted for this job (per-job access, covered by the statement), or
        derived or opened under the epoch key (full-project access), in the key mode its kind
        and writer admit (YGG1 §2.3; for every member-written kind since 1.3, review finding
        R1-M3). A processor's ``sealed`` output is used only once its signature verifies
        (:meth:`check_written_by`).

        A grant is accepted only under per-job access, whose job statement digests the lease's
        grants; under full-project access the statement covers none (u8(0)), so a granted input
        is refused before it is opened, whatever its kind (review finding R2-M1: otherwise the
        server could hand a full-project processor inputs under keys of its own beneath a
        member's genuine statement). An ungranted input under per-job access is refused too."""
        epoch = int(access["epoch"])
        per_job = self.runner.context.verified.registration.access == "per-job"
        if "grant" in access:
            if not per_job:
                raise TrustError(
                    f"{kind} {object_id} comes with a granted key, but this processor has "
                    "full-project access: its job statement covers no grants (YGG1 §6.3)"
                )
            return self.open_grant(object_id, _unb64(access["grant"]), epoch)
        if per_job:
            raise TrustError(
                f"{kind} {object_id} comes without a grant, but this processor has per-job "
                "access: every input it opens is granted for the job (YGG1 §6.3)"
            )
        epoch_key = self.runner.context.epoch_keys.get(epoch)
        if epoch_key is None:
            raise TrustError(f"no key of epoch {epoch}: this processor holds no project key")
        try:
            check_key_mode(kind, writer, str(access.get("mode")))
        except Ygg1Error as error:
            raise TrustError(f"{kind} {object_id}: {error}") from None
        if access.get("mode") == "derived":
            return derive_object_key(epoch_secret(self.runner.project, epoch_key), object_id)
        return open_key(
            epoch_key.private_key,
            _unb64(access["sealedKey"]),
            purpose="object-key",
            subject_id=object_id,
            epoch=epoch,
        )

    def check_written_by(
        self, obj: dict[str, Any], output_type: str, object_id: str, content: bytes, revision: int
    ) -> None:
        """Another processor's output among the inputs, under any key: its signature (§6.2)
        must verify against a processor of the replayed log, over the key the writer sealed
        (the lease's, or under a grant the one ``writtenBy`` repeats) and ``content`` (an
        asset's header, an annotation's payload). Anyone can seal a key to the epoch key, the
        server included (YGG1 §2.2, §2.3), and a grant says only that a member passed a key on
        (``trust.check_written_by``; per-job access too, threat-model limit 20)."""
        check_written_by(self.runner.context.state, obj, output_type, object_id, content, revision)

    def check_meta_signature(self, obj: dict[str, Any]) -> None:
        """A derived series' metadata, or one of its assets', must carry its processor's
        `entity-meta` signature (YGG1 1.8 §6.2), under the key the processor sealed (the
        container's, for an asset)."""
        written = dict(obj.get("writtenBy") or {})
        if obj["kind"] == "asset":
            signature = written.get("metaSignature")
            if signature is None:
                raise TrustError(
                    f"asset {obj['id']}: a derived series' asset without its signature"
                )
            written["signature"] = signature
        self.check_written_by(
            {**obj, "writtenBy": written},
            "entity-meta",
            str(obj["id"]),
            _unb64(obj["meta"]),
            int(obj.get("metaRevision", 0)),
        )

    def parameters(self) -> tuple[dict[str, Any], str]:
        granted = self.lease.get("parameters")
        plaintext = b""
        hashed = NO_PARAMETERS_HASH
        if granted is not None:
            key = self.open_grant(granted["id"], _unb64(granted["key"]), int(granted["epoch"]))
            self.parameters_key = key
            # Bound to this job (YGG1 1.2 §4.2, review finding G2-L3): parameters the server
            # took from another job, or a version 1 `job-parameters` object, do not open.
            try:
                plaintext = open_bound_object(
                    key,
                    _unb64(granted["ciphertext"]),
                    BoundContext.job_parameters(self.runner.project, self.job_id),
                    object_id=granted["id"],
                )
            except Ygg1Error as error:
                raise TrustError(
                    f"the parameters are not bound to job {self.job_id} ({error.code})"
                ) from None
            # An HMAC under the parameters' key, not a plain SHA-256: the server stores it in
            # plaintext (YGG1 §4.2, review finding L20).
            hashed = parameters_hash(key, plaintext)
        values = json.loads(plaintext) if plaintext else {}
        schema = self.runner.descriptor.get("parameters")
        if schema is not None:
            jsonschema.Draft202012Validator(schema).validate(values)
            values = _with_defaults(schema, values)
        return values, hashed

    def open_meta(self, key: bytes, obj: dict[str, Any]) -> bytes:
        """An input's ``enc_meta`` (YGG1 1.1): bound to the project, the object's kind, the
        parent the lease names for it and its metadata revision, so a row the server moved to
        another parent, or metadata of another row, does not open."""
        kind, object_id = obj["kind"], obj["id"]
        parent = obj.get("parent")
        try:
            context = BoundContext.entity_meta(self.runner.project, kind, parent)
            return open_bound_object(
                key,
                _unb64(obj["meta"]),
                context,
                object_id=object_id,
                revision=int(obj.get("metaRevision", 0)),
            )
        except Ygg1Error as error:
            raise TrustError(
                f"the metadata of {kind} {object_id} could not be opened with the granted key "
                f"(wrong key, or not stored under parent {parent}: {error.code})"
            ) from None

    def open_payload(self, key: bytes, envelope: dict[str, Any], sealed: bytes) -> bytes:
        """An input annotation's payload (YGG1 1.1, version 2), bound to the target and task ref
        the envelope names: members' and processors' alike."""
        annotation_id, revision = envelope["id"], int(envelope["revision"])
        try:
            target = envelope["target"]
            context = BoundContext.annotation_payload(
                self.runner.project, target["kind"], target["id"], envelope["task"]
            )
            return open_bound_object(
                key, sealed, context, object_id=annotation_id, revision=revision
            )
        except Ygg1Error as error:
            raise TrustError(
                f"the payload of annotation {annotation_id} does not verify for its target and "
                f"task ({error.code})"
            ) from None

    async def download(self, obj: dict[str, Any], key: bytes, path: Path) -> None:
        """Streams an input asset's ciphertext through the decryptor into ``path``. A dropped
        connection (or a transient storage answer) resumes with a Range request from the last
        byte received, at most ``download_retries`` times: the decryptor keeps its state, so
        every YGG1 chunk is still authenticated whole, and the SHA-256 covers every byte."""
        access = obj["key"]
        asset_id = obj["id"]
        total = int(obj["size"])

        def header_ok(header: AssetHeader) -> None:
            if header.epoch != int(access["epoch"]):
                raise TrustError(f"asset {asset_id} is sealed to another epoch than its key")
            mode = access.get("mode")
            if mode is not None and header.key_mode != mode:
                raise TrustError(f"asset {asset_id} has another key mode than its key")
            if header.key_mode == "sealed":
                # A processor's output (the key mode every chunk's AAD binds), granted or not:
                # trusted only with its signature over this header.
                self.check_written_by(obj, "asset", asset_id, header.raw, 0)

        def fresh() -> tuple[Any, AssetDecryptor]:
            return hashlib.sha256(), AssetDecryptor(
                key, asset_id, length=total, on_header=header_ok
            )

        digest, decryptor = fresh()
        received = 0
        resumes = 0
        backoff = Backoff(0.5, 30.0)
        with path.open("wb") as out:
            while True:
                self.check()
                try:
                    async with self.runner.storage.download(obj["url"], received) as response:
                        if received and response.status_code == 200:
                            # Storage ignored the range: start again from the first byte.
                            digest, decryptor = fresh()
                            received = 0
                            out.seek(0)
                            out.truncate()
                        # As received, so a drop loses no bytes already read.
                        async for block in response.aiter_bytes():
                            if received + len(block) > total:
                                raise TrustError(f"asset {asset_id} is longer than the lease says")
                            digest.update(block)
                            received += len(block)
                            for part in decryptor.update(block):
                                out.write(part)
                    if received < total:
                        raise httpx2.RemoteProtocolError(
                            f"the download ended at byte {received} of {total}"
                        )
                    break
                except (ApiError, httpx2.TransportError) as error:
                    if (isinstance(error, ApiError) and not error.retryable) or (
                        resumes >= self.runner.download_retries
                    ):
                        raise
                    resumes += 1
                    delay = backoff.next()
                    log.warning(
                        "job %s: downloading asset %s stopped at byte %d of %d (%s); resuming "
                        "in %.1f s (%d of %d)",
                        self.job_id,
                        asset_id,
                        received,
                        total,
                        error,
                        delay,
                        resumes,
                        self.runner.download_retries,
                    )
                    await asyncio.sleep(delay)
        decryptor.finish()
        if digest.hexdigest() != obj["sha256"]:
            raise TrustError(f"asset {asset_id} does not have the SHA-256 the lease states")

    async def prepare(self) -> Job:
        # The statement first: nothing is opened for a job no member asked for.
        await self.check_statement()
        context = self.runner.context
        # Parameters next: invalid ones fail the job before anything is downloaded.
        parameters, parameters_hash = self.parameters()
        # Then the bound tasks: one that lacks labels an output writes fails the job here,
        # before anything is downloaded or run, rather than after the inference.
        bound = {o["output"]: o["task"] for o in self.lease["outputs"] if "task" in o}
        # This processor's step, from the pipeline (or manifest) the signed log publishes.
        entry = context.verified.step()
        # The lease's bindings are the server's word: each must be the signed step's, so the
        # label mappings applied below are the ones the admin signed for that very task.
        check_bindings(self.lease["outputs"], entry)
        output_labels = {
            str(b["output"]): dict(b["labels"]) for b in entry.get("outputs", []) if b.get("labels")
        }
        lacking = missing_labels(self.runner.descriptor, context.manifest, bound, output_labels)
        if lacking:
            raise ValueError(
                "; ".join(
                    f"output {output!r} writes labels that its task {task!r} lacks: "
                    f"{', '.join(labels)} (map them to the task's labels in the project's "
                    "pipeline, add them to the task, or bind the output to a task that has them)"
                    for output, (task, labels) in sorted(lacking.items())
                )
            )
        entities: dict[str, Entity] = {}
        assets: dict[str, Asset] = {}
        annotations: list[Annotation] = []
        downloads: list[Coroutine[Any, Any, None]] = []
        # A function that reads metadata only (`metadata_only`) gets no asset's bytes.
        metadata = bool(getattr(self.runner.function, METADATA_ONLY, False))
        inputs = self.work / "inputs"
        inputs.mkdir()
        for obj in self.lease["objects"]:
            kind = obj["kind"]
            if kind == "annotation":
                envelope = obj["envelope"]
                actor = (envelope.get("provenance") or {}).get("actor") or {}
                writer = "processor" if actor.get("kind") == "processor" else "member"
                key = self.object_key(envelope["id"], obj["key"], kind, writer)
                sealed = _unb64(obj["payload"])
                if writer == "processor":
                    self.check_written_by(
                        obj, "annotation-payload", envelope["id"], sealed, int(envelope["revision"])
                    )
                else:
                    # Its author's signature (YGG1 1.7 §6.5): the server cannot pass an
                    # annotation of its own, or another member's, off as this author's.
                    check_member_signature(
                        self.runner.context.state,
                        self.runner.project,
                        obj,
                        key_epoch=int(obj["key"]["epoch"]),
                    )
                payload = self.open_payload(key, envelope, sealed)
                annotations.append(Annotation(envelope, json.loads(payload)))
                continue
            # A source asset carries its metadata (members write it); a derived asset, a
            # processor's output, does not. A derived series and its assets (YGG1 1.8) are a
            # processor's, with signed metadata.
            found = obj.get("writtenBy")
            written: dict[str, Any] = found if isinstance(found, dict) else {}
            derived_meta = (kind in _ENTITY_KINDS and bool(written)) or (
                kind == "asset" and "metaSignature" in written
            )
            writer = (
                "processor"
                if derived_meta or not (kind in _ENTITY_KINDS or obj.get("meta"))
                else "member"
            )
            key = self.object_key(obj["id"], obj["key"], kind, writer)
            meta = None
            if obj.get("meta"):
                if derived_meta:
                    self.check_meta_signature(obj)
                meta = json.loads(self.open_meta(key, obj))
                check_derivation(obj, meta, derived_meta)
            if kind == "asset":
                path = inputs / f"{obj['id']}{input_suffix(meta)}"
                assets[obj["id"]] = Asset(
                    obj["id"], obj["parent"], path, meta, downloaded=not metadata
                )
                if not metadata:
                    downloads.append(self.download(obj, key, path))
            else:
                entities[obj["id"]] = Entity(
                    kind, obj["id"], obj.get("parent"), meta or {}, obj.get("modality")
                )
        for entity in entities.values():
            parent = entities.get(entity.parent) if entity.parent else None
            if parent is not None:
                if parent.kind != _PARENT_KIND.get(entity.kind):
                    raise TrustError(f"{entity.kind} {entity.id} names a {parent.kind} as parent")
                parent.children.append(entity)
        for asset in assets.values():
            series = entities.get(asset.series)
            if series is not None and series.kind != "series":
                raise TrustError(f"asset {asset.id} names a {series.kind} as parent")
            if series is not None:
                series.assets.append(asset)
        await self.parallel(downloads)
        outputs = {o["output"]: o["task"] for o in self.lease["outputs"] if "task" in o}
        series_outputs = {
            o["output"]: (str(o["modality"]), str(o["plugin"]))
            for o in self.lease["outputs"]
            if "modality" in o
        }
        # The tasks the step binds the descriptor's inputs to (contracts 1.34.0), and the label
        # mappings on the way in (contracts 1.63.0).
        input_tasks = {str(b["input"]): str(b["task"]) for b in entry.get("inputs", [])}
        input_labels = {
            str(b["task"]): dict(b["labels"]) for b in entry.get("inputs", []) if b.get("labels")
        }
        scratch = self.work / "scratch"
        scratch.mkdir()
        return Job(
            id=self.job_id,
            project=self.runner.project,
            targets=[dict(t) for t in self.lease["targets"]],
            parameters=parameters,
            parameters_hash=parameters_hash,
            outputs=outputs,
            series_outputs=series_outputs,
            descriptor=self.runner.descriptor,
            manifest=context.manifest,
            entities=entities,
            assets=assets,
            annotations=annotations,
            work_dir=scratch,
            cancelled=self.stopped,
            logger=self.add_line,
            input_tasks=input_tasks,
            output_labels=output_labels,
            input_labels=input_labels,
        )

    # --- Outputs ------------------------------------------------------------------------------

    def seal_asset(self, asset: OutputAsset, context: Context) -> _Sealed:
        """Encrypts an output into a ciphertext file under a fresh key sealed to the epoch; an
        asset of a derived series also gets its metadata sealed under that key, bound to the
        series, and signed (YGG1 1.8)."""
        key = random_object_key()
        path = self.work / "outputs" / f"{asset.id}.ygg1"
        path.parent.mkdir(exist_ok=True)
        blocks: Iterator[bytes]
        if isinstance(asset.source, Path):
            file_path = asset.source
            length = file_path.stat().st_size

            def source() -> Iterator[bytes]:
                with file_path.open("rb") as file:
                    while block := file.read(1 << 20):
                        yield block

            blocks = source()
        else:
            length = len(asset.source)
            blocks = iter([asset.source])
        digest = hashlib.sha256()
        size = 0
        header = b""
        with path.open("wb") as out:
            for part in encrypt_asset(
                key,
                asset.id,
                epoch=context.epoch,
                key_mode="sealed",
                plaintext_length=length,
                source=blocks,
            ):
                if len(header) < HEADER_BYTES:
                    header += part[: HEADER_BYTES - len(header)]
                digest.update(part)
                size += len(part)
                out.write(part)
        sealed_key = context.seal_key(asset.id, key)
        meta = meta_signature = None
        if asset.meta is not None:
            sealed_meta = seal_bound_object(
                key,
                json.dumps(asset.meta, separators=(",", ":")).encode(),
                BoundContext.entity_meta(context.project, "asset", asset.target["id"]),
                object_id=asset.id,
                revision=0,
            )
            meta = _b64(sealed_meta)
            meta_signature = _b64(
                context.sign(
                    "entity-meta", asset.id, sealed_key, sealed_meta, statement=self.statement
                )
            )
        return _Sealed(
            asset,
            path,
            size,
            digest.hexdigest(),
            _b64(sealed_key),
            context.epoch,
            # The header's hash is bound into every chunk under this key (§3.2, §6.2).
            _b64(context.sign("asset", asset.id, sealed_key, header, statement=self.statement)),
            meta,
            meta_signature,
        )

    async def upload(self, assets: list[OutputAsset]) -> None:
        for start in range(0, len(assets), _BATCH):
            batch = assets[start : start + _BATCH]
            for attempt in range(_EPOCH_RETRIES):
                context = self.runner.context
                sealed = await asyncio.gather(
                    *(asyncio.to_thread(self.seal_asset, a, context) for a in batch)
                )
                request = [
                    {
                        "id": s.asset.id,
                        "target": s.asset.target,
                        "size": s.size,
                        "sha256": s.sha256,
                        "chunkSize": CHUNK_SIZE,
                        "epoch": s.epoch,
                        "sealedKey": s.sealed_key,
                        "signature": s.signature,
                        **(
                            {"meta": s.meta, "metaSignature": s.meta_signature}
                            if s.meta is not None
                            else {}
                        ),
                    }
                    for s in sealed
                ]
                try:
                    slots = await self.api.uploads(self.job_id, self.lease_id, request)
                    break
                except ApiError as error:
                    self.guard(error)
                    if error.slug == "epoch-mismatch" and attempt + 1 < _EPOCH_RETRIES:
                        await self.runner.refresh()
                        continue
                    raise
            await self.parallel(
                [
                    put
                    for item, slot in zip(sealed, slots["slots"], strict=True)
                    for put in self.puts(item, slot)
                ]
            )
            try:
                await self.api.uploads_complete(
                    self.job_id, self.lease_id, [s.asset.id for s in sealed]
                )
            except ApiError as error:
                self.guard(error)
                raise
            for item in sealed:
                item.path.unlink(missing_ok=True)

    def puts(self, item: _Sealed, slot: dict[str, Any]) -> list[Coroutine[Any, Any, None]]:
        """One PUT per object, or per part of a multipart slot; each reads its bytes only when
        it starts, so at most ``transfers`` parts are in memory."""
        storage = self.runner.storage
        if slot["mode"] == "put":

            async def whole() -> None:
                content = await asyncio.to_thread(item.path.read_bytes)
                await storage.put(slot["url"], content, slot.get("headers"))

            return [whole()]
        size = int(slot["partSize"])

        async def part(url: str, offset: int) -> None:
            def read() -> bytes:
                with item.path.open("rb") as file:
                    file.seek(offset)
                    return file.read(size)

            await storage.put(url, await asyncio.to_thread(read))

        return [part(p["url"], (int(p["number"]) - 1) * size) for p in slot["parts"]]

    async def parallel(self, transfers: list[Coroutine[Any, Any, None]]) -> None:
        """Runs downloads or uploads at most ``Runner.transfers`` at a time; the first failure
        cancels the others."""
        limit = asyncio.Semaphore(self.runner.transfers)

        async def bounded(transfer: Coroutine[Any, Any, None]) -> None:
            started = False
            try:
                async with limit:
                    self.check()
                    started = True
                    await transfer
            finally:
                if not started:
                    transfer.close()

        tasks = [asyncio.ensure_future(bounded(t)) for t in transfers]
        try:
            await asyncio.gather(*tasks)
        except BaseException:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            raise

    async def post_series(self, job: Job) -> None:
        """Creates the job's derived series (architecture §39), before their assets are
        uploaded: each one's metadata, with ``derivedFrom``, sealed under a fresh key bound to
        the source's study and signed. Sealed again after an epoch change, under the same IDs."""
        series = job.output_series
        for start in range(0, len(series), _BATCH_SERIES):
            batch = series[start : start + _BATCH_SERIES]
            for attempt in range(_EPOCH_RETRIES):
                context = self.runner.context
                body = []
                for s in batch:
                    document = {
                        "kind": "series",
                        **s.meta,
                        "derivedFrom": {
                            "series": s.source.id,
                            "processor": context.processor_id,
                            "job": self.job_id,
                        },
                    }
                    sealed = context.seal(
                        s.id,
                        json.dumps(document, separators=(",", ":")).encode(),
                        BoundContext.entity_meta(context.project, "series", str(s.source.parent)),
                        statement=self.statement,
                    )
                    body.append(
                        {
                            "id": s.id,
                            "output": s.output,
                            "source": s.source.id,
                            "meta": sealed["ciphertext"],
                            "epoch": sealed["epoch"],
                            "sealedKey": sealed["sealedKey"],
                            "signature": sealed["signature"],
                        }
                    )
                try:
                    await self.api.series(self.job_id, self.lease_id, body)
                    break
                except ApiError as error:
                    self.guard(error)
                    if error.slug == "epoch-mismatch" and attempt + 1 < _EPOCH_RETRIES:
                        await self.runner.refresh()
                        continue
                    raise

    async def post_results(self, job: Job) -> None:
        annotations = job.output_annotations
        for start in range(0, len(annotations), _BATCH):
            batch = annotations[start : start + _BATCH]
            for attempt in range(_EPOCH_RETRIES):
                context = self.runner.context
                body = []
                for a in batch:
                    item: dict[str, Any] = {
                        "id": a.id,
                        "task": job.output_tasks[a.output],
                        "type": job.output_type(a.output),
                        "target": a.target,
                        "method": a.method,
                        "parametersHash": job.parameters_hash,
                        "payload": context.seal(
                            a.id,
                            json.dumps(a.payload, separators=(",", ":")).encode(),
                            BoundContext.annotation_payload(
                                context.project,
                                a.target["kind"],
                                a.target["id"],
                                job.output_tasks[a.output],
                            ),
                            revision=1,
                            statement=self.statement,
                        ),
                    }
                    if a.assets:
                        item["assets"] = a.assets
                    if a.derived_from:
                        item["derivedFrom"] = a.derived_from
                    if a.frame is not None:
                        item["frame"] = a.frame
                    body.append(item)
                try:
                    await self.api.results(self.job_id, self.lease_id, body)
                    break
                except ApiError as error:
                    self.guard(error)
                    if error.slug == "epoch-mismatch" and attempt + 1 < _EPOCH_RETRIES:
                        await self.runner.refresh()
                        continue
                    raise

    async def fail(self, message: str) -> None:
        entry = {"level": "error", "message": message[:10_000]}
        for attempt in range(_EPOCH_RETRIES):
            error_id = uuid7()
            content = json.dumps(entry, separators=(",", ":")).encode()
            context = self.runner.context
            details = {
                "id": error_id,
                "content": context.seal(
                    error_id,
                    content,
                    BoundContext.job_log(context.project, self.job_id),
                    statement=self.statement,
                ),
            }
            try:
                await self.api.fail(self.job_id, self.lease_id, details)
                return
            except ApiError as error:
                self.guard(error)
                if error.slug == "epoch-mismatch" and attempt + 1 < _EPOCH_RETRIES:
                    await self.runner.refresh()
                    continue
                raise


class Runner:
    """Claims and runs jobs for one registered processor."""

    def __init__(
        self,
        function: ProcessorFunction | None,
        *,
        processor_id: str,
        token: str,
        keys: ProcessorKeys,
        descriptor: bytes,
        state_path: Path,
        api: httpx2.AsyncClient,
        root: bytes | None = None,
        tofu: bool = False,
        storage: httpx2.AsyncClient | None = None,
        work_dir: Path | None = None,
        wait: int = 30,
        jobs: int = 1,
        transfers: int = 4,
        download_retries: int = 5,
        session_handler: SessionHandler | None = None,
        connect: Connector | None = None,
    ) -> None:
        if not 1 <= jobs <= MAX_JOBS:
            raise ValueError(f"jobs is 1 to {MAX_JOBS}")
        if not 1 <= transfers <= MAX_TRANSFERS:
            raise ValueError(f"transfers is 1 to {MAX_TRANSFERS}")
        if download_retries < 0:
            raise ValueError("download_retries is not negative")
        if (function is None) == (session_handler is None):
            raise ValueError("give a processor function (run) or a session handler (serve)")
        self.function = function
        self.session_handler = session_handler
        """Serve interactive sessions with this handler instead of running jobs."""
        self.connect: Connector = connect or websocket_connect
        self.processor_id = processor_id
        self.keys = keys
        self.descriptor_bytes = descriptor
        self.descriptor: dict[str, Any] = json.loads(descriptor)
        self.state_path = state_path
        self.root = root
        """The trust anchor: the project's root, from the registration dialog."""
        self.tofu = tofu
        """Trust the log on first use without an anchor: the operator's explicit opt-in."""
        self.api = ProcessorApi(api, processor_id, token)
        self.storage = Storage(storage or api)
        self.work_dir = work_dir
        self.wait = wait
        self.jobs = jobs
        """Jobs run at once in this process, each under its own lease."""
        self.transfers = transfers
        """Downloads or uploads at once within one job."""
        self.download_retries = download_retries
        """Resumes of one input's download after a dropped connection."""
        self._refreshing = asyncio.Lock()
        self._stopping = asyncio.Event()
        self._context: Context | None = None
        self._running: set[asyncio.Task[None]] = set()
        self.jobs_done = 0
        self.finishing = False
        """Claim nothing more, but take the answer of the claim that waits: unlike :meth:`stop`,
        which drops that claim, no job handed out meanwhile is lost."""
        self.active_at = time.monotonic()
        """When a job last ended here (or the runner was made)."""

    @property
    def context(self) -> Context:
        if self._context is None:
            raise RuntimeError("call refresh() first")
        return self._context

    @property
    def project(self) -> str:
        return self.context.verified.project

    def stop(self) -> None:
        """Stop claiming; the current job, if any, finishes first."""
        self._stopping.set()

    @property
    def busy(self) -> bool:
        """Whether a job or session runs now."""
        return any(not task.done() for task in self._running)

    def _state_writable(self) -> bool:
        directory = self.state_path.parent
        return directory.is_dir() and os.access(directory, os.W_OK)

    async def refresh(self) -> Context:
        """Reads the context and the signed log, and verifies them (see :mod:`.trust`). Jobs
        running at once refresh one at a time, so the trust file is written by one."""
        async with self._refreshing:
            return await self._refresh()

    async def _refresh(self) -> Context:
        if self.root is None and not self.tofu:
            raise TrustError(
                "no trust anchor: configure the project's root (--root or YGG_PROCESSOR_ROOT, "
                "shown in the registration dialog), or opt in to trust on first use with --tofu"
            )
        writable = self._state_writable()
        if self.root is None and not writable:
            # Without an anchor the pin is all the processor trusts: losing it on a restart
            # would trust whatever log the server shows next.
            raise TrustError(
                f"the trust state's directory {self.state_path.parent} is not writable: mount "
                "a volume there (the Docker template's /state), or configure --root"
            )
        raw = await self.api.context()
        project = str(raw["processor"]["project"])
        entries = await self.api.log()
        pin = Pin.load(self.state_path)
        state, pin = sync_log(project, entries, pin, root=self.root, tofu=self.tofu)
        served = raw.get("manifest")
        if (
            state.manifest is not None
            and isinstance(served, dict)
            and isinstance(served.get("version"), int)
            and served["version"] < state.manifest[0]
        ):
            # A version published between the two reads: the log is newer than the context.
            raw = await self.api.context()
        verified = check_context(raw, state, self.keys, self.processor_id, self.descriptor_bytes)
        if writable:
            pin.save(self.state_path)
        else:
            log.info("the trust state is not kept (%s is not writable)", self.state_path.parent)
        epoch_keys: dict[int, EpochKey] = {}
        wrap = raw.get("wrap")
        if verified.registration.access == "full-project":
            if wrap is None:
                log.warning("full-project access, but no epoch key was shared with this processor")
            else:
                # Bound to the root (YGG1 1.1 §6.1): a wrap made for another history does not open.
                try:
                    epoch_keys = open_epoch_chain(
                        project,
                        self.keys.x25519_private,
                        EpochWrap(
                            int(wrap["epoch"]),
                            _unb64(wrap["key"]),
                            [ChainEntry(int(c["epoch"]), _unb64(c["key"])) for c in wrap["chain"]],
                        ),
                        state.epochs,
                        root=state.root,
                    )
                except Ygg1Error as error:
                    raise TrustError(
                        f"the project key shared with this processor does not open under this "
                        f"project's root ({error.code})"
                    ) from None
        self._context = Context(
            raw, verified, state, epoch_keys, self.processor_id, self.keys.ed25519_seed
        )
        log.info(
            "processor %s verified: project %s, epoch %d, manifest version %d",
            self.processor_id,
            project,
            verified.epoch,
            self._context.manifest_version,
        )
        return self._context

    async def run(self, *, max_jobs: int | None = None) -> None:
        """Claims and runs jobs, up to ``jobs`` at once, until :meth:`stop` or ``finishing``, or
        until ``max_jobs`` were claimed and handled. A job that raises (a trust failure) stops
        claiming; the others finish, then the error is raised."""
        await self.refresh()
        backoff = Backoff()
        running = self._running
        claimed = 0
        try:
            while (
                not self._stopping.is_set()
                and not self.finishing
                and (max_jobs is None or claimed < max_jobs)
            ):
                if len(running) >= self.jobs:
                    done, _ = await asyncio.wait(running, return_when=asyncio.FIRST_COMPLETED)
                    running -= done
                    for task in done:
                        task.result()
                    continue
                try:
                    lease = await self._claim()
                    backoff.reset()
                except (ApiError, httpx2.TransportError) as error:
                    if isinstance(error, ApiError) and error.status in (401, 403):
                        raise
                    delay = backoff.next()
                    log.warning("claiming failed (%s); retrying in %.0f s", error, delay)
                    with contextlib.suppress(asyncio.TimeoutError):
                        await asyncio.wait_for(self._stopping.wait(), delay)
                    continue
                if lease is None:
                    continue
                claimed += 1
                running.add(asyncio.ensure_future(self._handled(lease)))
                # Reap finished jobs, so an error surfaces before the next claim.
                for task in [t for t in running if t.done()]:
                    running.discard(task)
                    task.result()
        except asyncio.CancelledError:
            # Stopping now (a second signal): jobs in progress return to the queue.
            for task in running:
                task.cancel()
            raise
        finally:
            if running:
                results = await asyncio.gather(*running, return_exceptions=True)
                errors = [r for r in results if isinstance(r, BaseException)]
                if errors and sys.exc_info()[1] is None:
                    raise errors[0]

    async def _handled(self, lease: dict[str, Any]) -> None:
        try:
            await self.handle(lease)
            self.jobs_done += 1
        finally:
            self.active_at = time.monotonic()

    async def _claim(self) -> dict[str, Any] | None:
        claim = asyncio.ensure_future(
            self.api.claim(self.wait, session=self.session_handler is not None)
        )
        stopping = asyncio.ensure_future(self._stopping.wait())
        done, _ = await asyncio.wait({claim, stopping}, return_when=asyncio.FIRST_COMPLETED)
        stopping.cancel()
        if claim in done:
            return claim.result()
        # Stopping while a claim waits: a job handed out at that very moment is still run.
        claim.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            return await claim
        return None

    async def handle(self, lease: dict[str, Any]) -> None:
        """Runs one claimed job to its end: completed, failed, or stopped."""
        context = self.context
        # A newer pipeline (contracts 1.64.0) may bind the outputs elsewhere or map their labels
        # anew: the job runs under the one the lease was made from.
        if (
            lease["epoch"] != context.epoch
            or lease["manifestVersion"] != context.manifest_version
            or lease.get("pipelineVersion", context.pipeline_version) != context.pipeline_version
        ):
            await self.refresh()
        with tempfile.TemporaryDirectory(prefix="ygg-job-", dir=self.work_dir) as work:
            run = _Run(self, lease, Path(work))
            log.info("job %s claimed", run.job_id)
            beats = asyncio.ensure_future(run.heartbeats())
            flusher = asyncio.ensure_future(run.flusher())
            try:
                await run.start()
                await self._work(run)
            except StopJob:
                log.warning("job %s stopped: %s", run.job_id, run.reason)
            except (ApiError, httpx2.TransportError) as error:
                # The lease expires and the job returns to the queue.
                log.error("job %s abandoned: %s", run.job_id, error)
            finally:
                flusher.cancel()
                beats.cancel()
                await asyncio.gather(beats, flusher, return_exceptions=True)

    async def _work(self, run: _Run) -> None:
        try:
            job = await run.prepare()
            if self.session_handler is not None:
                await self._serve(run, job, self.session_handler)
            else:
                await self._call(job)
            run.check()
            # The server cannot read payloads: nothing is uploaded unless every one is valid.
            job.check_outputs()
            # A derived series' files are assets too (architecture §39).
            uploads = [*job.output_assets, *(a for s in job.output_series for a in s.assets)]
            series = f"{len(job.output_series)} derived series, " if job.output_series else ""
            run.add_line(
                {
                    "level": "info",
                    "message": f"uploading {series}{len(uploads)} assets and "
                    f"{len(job.output_annotations)} results",
                }
            )
            await run.post_series(job)
            await run.upload(uploads)
            await run.post_results(job)
            run.check()
        except StopJob:
            raise
        except JobCancelled as error:
            run.stop(str(error))
            raise StopJob(run.reason) from error
        except Exception as error:
            if run.stopped.is_set():
                raise StopJob(run.reason) from error
            log.exception("job %s failed", run.job_id)
            await self._flush(run)
            message = f"{type(error).__name__}: {error}"
            try:
                await run.fail(message)
            except ApiError as failure:
                log.error("job %s: could not report the failure: %s", run.job_id, failure)
            return
        await self._flush(run)
        try:
            await self.api.complete(run.job_id, run.lease_id)
        except ApiError as error:
            run.guard(error)
            raise
        log.info("job %s succeeded", run.job_id)

    async def _flush(self, run: _Run) -> None:
        with contextlib.suppress(ApiError, httpx2.TransportError):
            await run.flush()

    async def _call(self, job: Job) -> None:
        function = self.function
        if function is None:
            raise RuntimeError("no processor function")
        if inspect.iscoroutinefunction(function):
            await function(job)
            return
        result = await asyncio.to_thread(function, job)
        if inspect.isawaitable(result):
            await result

    # --- Interactive sessions ---------------------------------------------------------

    async def _serve(self, run: _Run, job: Job, handler: SessionHandler) -> None:
        """Serves the session of ``run``'s job until it ends (`api-v1.md` §6): connects, says
        ``ready``, and answers each member message with what the handler returns, every message
        sealed under the session key (YGG1 1.5 §4.4). Any message that does not open ends it."""
        if not run.lease.get("session"):
            raise TrustError(f"job {run.job_id} is not an interactive session")
        if run.parameters_key is None:
            raise TrustError(f"session {run.job_id} has no parameters to derive its key from")
        key = session_key(run.parameters_key, run.job_id)
        project = self.project
        session = Session(job)
        url = self.api.session_url(run.job_id, run.lease_id)
        async with self.connect(url, self.api.headers) as socket:
            sent = 0

            async def send(message: Message) -> None:
                nonlocal sent
                plaintext = message.encode()
                if len(plaintext) + _SEALED_OVERHEAD > MAX_MESSAGE_BYTES:
                    plaintext = error_message(
                        "the answer is larger than a session message may be",
                        message.header.get("id")
                        if isinstance(message.header.get("id"), int)
                        else None,
                    ).encode()
                sealed = seal_session_message(
                    key,
                    plaintext,
                    project_id=project,
                    job_id=run.job_id,
                    sender="processor",
                    seq=sent,
                )
                sent += 1
                await socket.send(sealed)

            await send(Message.of("ready"))
            log.info("session %s ready", run.job_id)
            received = 0
            while True:
                frame = await self._receive(socket, run)
                if frame is None:
                    return
                if isinstance(frame, str):
                    try:
                        event = json.loads(frame)
                    except ValueError:
                        continue
                    if isinstance(event, dict) and event.get("event") == "ended":
                        log.info("session %s ended: %s", run.job_id, event.get("reason"))
                        return
                    continue
                try:
                    plaintext = open_session_message(
                        key,
                        frame,
                        project_id=project,
                        job_id=run.job_id,
                        sender="member",
                        seq=received,
                    )
                except Ygg1Error as error:
                    log.warning(
                        "session %s: message %d does not open (%s); ending the session",
                        run.job_id,
                        received,
                        error.code,
                    )
                    return
                received += 1
                try:
                    message = Message.decode(plaintext)
                except MessageError as error:
                    await send(error_message(str(error)))
                    continue
                request = message.header.get("id")
                request = request if isinstance(request, int) else None
                try:
                    replies = await self._answer(handler, session, message)
                except Exception as error:  # the handler's failure answers this message only
                    log.exception("session %s: the handler failed", run.job_id)
                    await send(error_message(f"{type(error).__name__}: {error}", request))
                    continue
                for reply in replies:
                    await send(reply)

    async def _receive(self, socket: SessionSocket, run: _Run) -> bytes | str | None:
        """The next frame, or None once the socket closed or the job stopped (cancelled, lease
        lost)."""
        receiving = asyncio.ensure_future(socket.recv())
        try:
            while not receiving.done():
                if run.stopped.is_set():
                    return None
                await asyncio.wait({receiving}, timeout=0.5)
            return receiving.result()
        except Exception as error:  # the connection closed
            log.info("session %s: the connection closed (%s)", run.job_id, error)
            return None
        finally:
            if not receiving.done():
                receiving.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await receiving

    async def _answer(
        self, handler: SessionHandler, session: Session, message: Message
    ) -> list[Message]:
        if inspect.iscoroutinefunction(handler):
            result = await handler(session, message)
        else:
            result = await asyncio.to_thread(handler, session, message)
            if inspect.isawaitable(result):
                result = await result
        if result is None:
            return []
        if isinstance(result, Message):
            return [result]
        if isinstance(result, Iterable):
            replies = list(result)
            if all(isinstance(reply, Message) for reply in replies):
                return replies
        raise TypeError("a session handler returns a Message, messages or None")
