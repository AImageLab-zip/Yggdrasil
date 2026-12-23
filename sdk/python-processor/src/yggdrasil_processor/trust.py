"""What a processor checks before it decrypts or seals anything (processor API §2.2, specs/ygg1
§14): the project's signed log, its own registration in it, and the current epoch record.

The log is replayed from ``seq`` 1 on every sync, against a **trust anchor** an admin handed
over out of band (specs/ygg1 §14.2): the project's root, the genesis record's hash, which the
registration dialog shows. A log with another root is refused, so a server cannot show a newly
registered processor a forged log at first contact (review finding H2). Trust on first use
without an anchor is only the operator's explicit opt-in (``tofu``).

Every sync pins the root and the head it reached, in a small state file next to the keys. A later
sync must keep the root, and must pass through the pinned head: a server that rewrites or rolls
back the log is refused, except in an open project (YGG1 1.15), as is one that changes the
processor's registration. A pinned root that
differs from the configured one is an error, never a reason to re-pin.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .crypto import (
    ROOT_BYTES,
    AnnotationSignature,
    BoundContext,
    EpochEntry,
    LogState,
    Output,
    ProcessorEntry,
    Ygg1Error,
    annotation_signer,
    record_hash,
    replay_log,
    verify_epoch_record,
    verify_output,
)
from .keys import ProcessorKeys

__all__ = [
    "Pin",
    "TrustError",
    "Verified",
    "check_context",
    "check_manifest",
    "check_member_signature",
    "check_written_by",
    "parse_root",
    "sync_log",
]

log = logging.getLogger("yggdrasil_processor")

_FORMAT = "yggdrasil-processor-trust"


class TrustError(Exception):
    """The log, the registration or the epoch does not verify. Do not process anything."""


def _unb64(text: str) -> bytes:
    return base64.b64decode(text, validate=True)


def check_written_by(
    state: LogState,
    obj: dict[str, Any],
    output_type: str,
    object_id: str,
    content: bytes,
    revision: int,
) -> None:
    """Another processor's output among the inputs: its signature (YGG1 §6.2) must verify
    against a processor of the replayed log, over the key the writer sealed and ``content`` (an
    asset's header, an annotation's sealed payload). Anyone can seal a key to the epoch key, the
    server included (§2.3), and a member's grant replaces the sealed key, so neither proves who
    wrote the object.

    The sealed key is the lease's own (full-project access) or, for a granted key (per-job
    access, exports), the one ``writtenBy`` repeats (contracts 1.27.0, YGG1 §6.3 "Processors'
    outputs under a grant"): once the signature verifies, opening the signed content with the
    granted key shows that the member granted the key the processor sealed, since only that key
    authenticates what the processor wrote (threat-model limit 20, closed)."""
    access = obj["key"]
    written = obj.get("writtenBy")
    if not isinstance(written, dict):
        raise TrustError(f"{output_type} {object_id}: a processor's output without its signature")
    sealed = access.get("sealedKey") if "grant" not in access else written.get("sealedKey")
    if not isinstance(sealed, str):
        raise TrustError(
            f"{output_type} {object_id}: a processor's output without the key it signed"
        )
    statement = written.get("statementHash")
    try:
        verify_output(
            state,
            Output(
                processor_id=str(written["processor"]),
                type=output_type,
                object_id=object_id,
                epoch=int(access["epoch"]),
                sealed_key=_unb64(sealed),
                content=content,
                revision=revision,
                statement_hash=None if statement is None else _unb64(statement),
            ),
            _unb64(written["signature"]),
        )
    except Ygg1Error as error:
        raise TrustError(
            f"{output_type} {object_id}: no processor of the signed log signed it ({error.code})"
        ) from None


def check_derivation(obj: dict[str, Any], meta: Any, signed: bool) -> None:
    """A series' metadata names a derivation (`derivedFrom`, YGG1 1.8) exactly when its
    processor signed it, and then the source the lease states and the processor that signed:
    the server cannot pass a member's series off as derived, nor a derived series off as a
    member's or as derived from another source (architecture §39)."""
    if obj.get("kind") != "series":
        return
    named = meta.get("derivedFrom") if isinstance(meta, dict) else None
    if not signed:
        if named is not None:
            raise TrustError(f"series {obj['id']} names a derivation that no processor signed")
        return
    written = obj.get("writtenBy") or {}
    if (
        not isinstance(named, dict)
        or named.get("series") != obj.get("derivedFrom")
        or named.get("processor") != written.get("processor")
    ):
        raise TrustError(f"series {obj['id']}: its derivation is not the one the lease states")


def check_member_signature(
    state: LogState, project: str, obj: dict[str, Any], *, key_epoch: int
) -> None:
    """A member's annotation revision must carry the annotation signature (YGG1 1.7 §6.5) of who
    the envelope says wrote it (``migratedBy``, an admin of the log when they signed (1.15), else
    the author; anyone for a consensus), verified against the replayed log, so the server cannot
    pass one member's annotation off as another's, or one of its own making as a member's."""
    envelope = obj["envelope"]
    annotation_id = str(envelope["id"])
    signed = obj.get("signedBy")
    if not isinstance(signed, dict):
        raise TrustError(f"annotation {annotation_id} carries no member's signature")
    provenance = envelope["provenance"]
    signer = str(signed["user"])
    author = str(provenance["actor"]["id"])
    migrated_by = provenance.get("migratedBy")
    expected = str(migrated_by or author)
    if envelope.get("consensus") is None and signer != expected:
        raise TrustError(
            f"annotation {annotation_id} is signed by {signer}, not by its writer {expected}"
        )
    target = envelope["target"]
    try:
        verified = annotation_signer(
            state,
            AnnotationSignature(
                state.root,
                signer,
                author,
                annotation_id,
                int(envelope["revision"]),
                key_epoch,
                BoundContext.annotation_payload(
                    project, target["kind"], target["id"], envelope["task"]
                ),
                envelope.get("consensus"),
                tuple(str(item) for item in provenance.get("derivedFrom", ())),
                _unb64(obj["payload"]),
            ),
            _unb64(signed["signature"]),
        )
    except Ygg1Error as error:
        raise TrustError(
            f"the signature of annotation {annotation_id} does not verify ({error.code})"
        ) from None
    if migrated_by is not None and not verified.admin:
        raise TrustError(f"annotation {annotation_id} was migrated by someone not an admin then")


@dataclass(frozen=True)
class Pin:
    """What earlier syncs established: the project, its root and the furthest head seen."""

    project: str
    root: bytes
    head_seq: int
    head_hash: bytes

    def to_json(self) -> dict[str, Any]:
        return {
            "format": _FORMAT,
            "version": 1,
            "project": self.project,
            "root": self.root.hex(),
            "head": {"seq": self.head_seq, "hash": self.head_hash.hex()},
        }

    @classmethod
    def from_json(cls, document: Any) -> Pin:
        try:
            if document["format"] != _FORMAT or document["version"] != 1:
                raise ValueError("not a trust file")
            head = document["head"]
            return cls(
                str(document["project"]),
                bytes.fromhex(document["root"]),
                int(head["seq"]),
                bytes.fromhex(head["hash"]),
            )
        except (KeyError, TypeError, ValueError) as error:
            raise TrustError(f"unreadable trust state: {error}") from None

    @classmethod
    def load(cls, path: Path) -> Pin | None:
        try:
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return None
        except OSError as error:
            raise TrustError(f"cannot read {path}: {error.strerror}") from None
        try:
            return cls.from_json(json.loads(text))
        except ValueError:
            raise TrustError(f"{path} is not JSON") from None

    def save(self, path: Path) -> None:
        temporary = path.with_name(path.name + ".tmp")
        temporary.write_text(json.dumps(self.to_json(), indent=2) + "\n", encoding="utf-8")
        os.replace(temporary, path)


def _pairs(entries: list[dict[str, Any]]) -> list[tuple[bytes, bytes]]:
    pairs = []
    for expected, entry in enumerate(entries, start=1):
        if entry.get("seq") != expected:
            raise TrustError(f"the log skips or repeats seq {expected}")
        signed = entry["signed"]
        pairs.append((base64.b64decode(signed["record"]), base64.b64decode(signed["signature"])))
    return pairs


def parse_root(text: str) -> bytes:
    """A root anchor as the registration dialog shows it: 64 hexadecimal digits."""
    try:
        root = bytes.fromhex(text.strip())
    except ValueError:
        root = b""
    if len(root) != ROOT_BYTES:
        raise ValueError("the root is 64 hexadecimal digits (the registration dialog shows it)")
    return root


def sync_log(
    project: str,
    entries: list[dict[str, Any]],
    pin: Pin | None,
    *,
    root: bytes | None = None,
    tofu: bool = False,
) -> tuple[LogState, Pin]:
    """Replays the whole log against the anchor ``root`` and the pin. Returns the state and the
    pin to store.

    Without ``root`` the log is trusted on first use only when ``tofu`` says the operator opted
    in; a pin from an earlier sync then stands in for the anchor."""
    if root is None and not tofu:
        raise TrustError(
            "no trust anchor: configure the project's root (--root or YGG_PROCESSOR_ROOT, shown "
            "in the registration dialog), or opt in to trust on first use with --tofu"
        )
    if pin is not None and pin.project != project:
        raise TrustError(f"the trust state belongs to project {pin.project}, not {project}")
    if root is not None and pin is not None and pin.root != root:
        raise TrustError(
            f"the trust state pins root {pin.root.hex()}, not the configured root {root.hex()}"
        )
    pairs = _pairs(entries)
    if root is not None and pairs and record_hash(pairs[0][0]) != root:
        raise TrustError(
            f"the log's root {record_hash(pairs[0][0]).hex()} is not the configured root "
            f"{root.hex()}: this is not the history of the project the processor was registered in"
        )
    try:
        if pin is None:
            state = replay_log(project, pairs, root=root)
            if root is None:
                log.warning(
                    "trust on first use (--tofu): pinned the root %s of project %s without an "
                    "anchor; a server could have shown a forged log. Compare it with the root "
                    "the registration dialog shows",
                    state.root.hex(),
                    project,
                )
        else:
            known = replay_log(project, pairs[: pin.head_seq], root=pin.root)
            state = replay_log(project, pairs[pin.head_seq :], state=known)
            if len(pairs) < pin.head_seq:
                changed = f"rolled back: {len(pairs)} records, {pin.head_seq} seen before"
            elif known.head_hash != pin.head_hash:
                changed = f"rewritten before seq {pin.head_seq}"
            else:
                changed = None
            if changed is not None:
                # An open project after a restore from a backup (YGG1 1.15 §14.2): the server
                # holds its key and answers for its history. Its own admin said so before the
                # first epoch, which no server can add to an end-to-end encrypted log.
                if state.escrow is None:
                    raise TrustError(f"the log was {changed}")
                log.warning("the log of open project %s was %s: pinned again", project, changed)
    except Ygg1Error as error:
        raise TrustError(f"the log does not verify: {error}") from None
    return state, Pin(project, state.root, state.head_seq, state.head_hash)


@dataclass(frozen=True)
class Verified:
    """A context that passed :func:`check_context`."""

    project: str
    registration: ProcessorEntry
    epoch: int
    epoch_entry: EpochEntry
    epoch_public_key: bytes
    """The key outputs are sealed to."""
    manifest_version: int
    manifest: dict[str, Any]
    """The current manifest, parsed from the bytes the signed log publishes."""
    pipeline: dict[str, Any] | None = None
    """The current pipeline (YGG1 1.14), parsed from the bytes the signed log publishes; None
    while the log has no ``pipeline`` record (the manifest's ``processors`` play its role)."""

    def step(self) -> dict[str, Any]:
        """This processor's step: of the pipeline, or of the manifest before the first pipeline
        version. Empty when neither has it."""
        steps = (self.pipeline or {}).get("steps") if self.pipeline else None
        if steps is None:
            steps = self.manifest.get("processors", [])
        entry_id = self.registration.entry_id
        return next((s for s in steps if isinstance(s, dict) and s.get("id") == entry_id), {})


def _no_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def check_manifest(state: LogState, version: int, served: Any) -> dict[str, Any]:
    """The manifest ``version`` as the server served it (``{version, text, document}``),
    checked against the signed log (review finding G2-M6): the SHA-256 of ``text``'s UTF-8 bytes
    must be the one the admin signed in the ``manifest`` record of that version. Returns the
    document parsed from those exact bytes; the served ``document`` is not used."""
    expected = state.manifests.get(version)
    if expected is None:
        raise TrustError(f"the signed log publishes no manifest version {version}")
    if not isinstance(served, dict) or served.get("version") != version:
        raise TrustError(f"the server answered another manifest than version {version}")
    text = served.get("text")
    if not isinstance(text, str):
        raise TrustError(
            f"the server did not serve manifest version {version}'s exact text, so it cannot be "
            "checked against the signed log"
        )
    if hashlib.sha256(text.encode("utf-8")).digest() != expected:
        raise TrustError(
            f"manifest version {version} is not the one the signed log publishes: its SHA-256 "
            "differs from the admin's manifest record"
        )
    try:
        document = json.loads(text, parse_constant=_no_constant)
    except ValueError:
        raise TrustError(f"manifest version {version} is not JSON") from None
    if not isinstance(document, dict) or document.get("manifestVersion") != version:
        raise TrustError(f"manifest version {version} names another version")
    return document


def check_context(
    context: dict[str, Any],
    state: LogState,
    keys: ProcessorKeys,
    processor_id: str,
    descriptor: bytes,
) -> Verified:
    """Checks the context against the replayed log: this processor's registration (keys, entry,
    access and the SHA-256 of ``descriptor``, the exact descriptor bytes it runs with), the
    current manifest (the log's latest version, its exact text) and the current epoch's record
    and public key."""
    processor = context["processor"]
    registration = state.processors.get(processor_id)
    if registration is None:
        raise TrustError(f"processor {processor_id} is not registered in the signed log")
    if not registration.active:
        raise TrustError(f"processor {processor_id} was removed from the project")
    if registration.x25519 != keys.x25519 or registration.ed25519 != keys.ed25519:
        raise TrustError("the signed registration names other public keys than this processor's")
    if registration.descriptor_sha256 != hashlib.sha256(descriptor).digest():
        raise TrustError(
            "the signed registration is for another descriptor: its SHA-256 differs from the "
            "descriptor file's"
        )
    if processor.get("id") != processor_id or processor.get("project") != state.project_id:
        raise TrustError("the context describes another processor or project")
    if processor.get("processor") != registration.entry_id:
        raise TrustError("the context names another manifest entry than the signed registration")
    if processor.get("access") != registration.access:
        raise TrustError("the context names another access than the signed registration")
    parsed = json.loads(descriptor)
    if processor.get("descriptor") != {"id": parsed.get("id"), "version": parsed.get("version")}:
        raise TrustError("the context names another descriptor than the descriptor file")
    if processor.get("status") != "active":
        raise TrustError(f"processor {processor_id} is {processor.get('status')}")

    epoch = context["epoch"]
    try:
        entry = verify_epoch_record(state, base64.b64decode(epoch["signed"]["record"]))
    except Ygg1Error as error:
        raise TrustError(f"the context's epoch record does not verify: {error}") from None
    public_key = base64.b64decode(epoch["publicKey"])
    if epoch.get("epoch") != state.epoch or entry.public_key != public_key:
        raise TrustError("the context's epoch key is not the current one of the signed log")

    if state.manifest is None:
        raise TrustError("the signed log publishes no manifest")
    version = state.manifest[0]
    served = context.get("manifest")
    if not isinstance(served, dict) or served.get("version") != version:
        raise TrustError(
            f"the context's manifest is not the current version {version} of the signed log"
        )
    manifest = check_manifest(state, version, served)
    pipeline = None
    if state.pipeline is not None:
        pipeline = check_pipeline(state, state.pipeline[0], context.get("pipeline"))
    return Verified(
        state.project_id,
        registration,
        state.epoch,
        entry,
        public_key,
        version,
        manifest,
        pipeline,
    )


def check_pipeline(state: LogState, version: int, served: Any) -> dict[str, Any]:
    """The pipeline ``version`` as the server served it (``{version, text}``), checked against
    the signed log as the manifest is (YGG1 1.14): the SHA-256 of ``text``'s UTF-8 bytes must be
    the one the admin signed in the ``pipeline`` record of that version. Returns the document
    parsed from those exact bytes."""
    expected = state.pipelines.get(version)
    if expected is None:
        raise TrustError(f"the signed log publishes no pipeline version {version}")
    if not isinstance(served, dict) or served.get("version") != version:
        raise TrustError(
            f"the context's pipeline is not the current version {version} of the signed log"
        )
    text = served.get("text")
    if not isinstance(text, str):
        raise TrustError(f"the server did not serve pipeline version {version}'s exact text")
    if hashlib.sha256(text.encode("utf-8")).digest() != expected:
        raise TrustError(
            f"pipeline version {version} is not the one the signed log publishes: its SHA-256 "
            "differs from the admin's pipeline record"
        )
    try:
        document = json.loads(text, parse_constant=_no_constant)
    except ValueError:
        raise TrustError(f"pipeline version {version} is not JSON") from None
    if not isinstance(document, dict) or document.get("pipelineVersion") != version:
        raise TrustError(f"pipeline version {version} names another version")
    return document
