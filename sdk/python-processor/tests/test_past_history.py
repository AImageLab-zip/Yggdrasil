"""YGG1 1.15 from a processor's side: what an admin signed while they were one keeps verifying, and
an open project's log may go back (a restore from a backup); an end-to-end encrypted one never."""

from __future__ import annotations

import base64
import logging
from dataclasses import dataclass, field
from typing import Any

import pytest
from nacl.signing import SigningKey

from yggdrasil_processor import crypto
from yggdrasil_processor.trust import TrustError, check_member_signature, sync_log


@dataclass
class Person:
    id: str = field(default_factory=crypto.uuid7)
    seed: bytes = field(default_factory=crypto.random_object_key)

    @property
    def keys(self) -> dict[str, Any]:
        public = bytes(SigningKey(self.seed).verify_key)
        return {"x25519": crypto.public_key_of(self.seed), "ed25519": public}


class Log:
    """A project's log as the server serves it, written by its founder, or another ``signer``."""

    def __init__(self, *, open_: bool) -> None:
        self.project = crypto.uuid7()
        self.founder = Person()
        self.entries: list[tuple[bytes, bytes]] = []
        self.add("genesis", **self.founder.keys)
        if open_:
            self.add("escrow", x25519=crypto.public_key_of(crypto.random_object_key()))

    def add(self, kind: str, signer: Person | None = None, **fields: Any) -> None:
        signer = signer or self.founder
        previous = crypto.record_hash(self.entries[-1][0]) if self.entries else bytes(32)
        record = crypto.Record(
            kind, self.project, len(self.entries) + 1, previous, signer.id, fields
        )
        self.entries.append(crypto.sign_record(signer.seed, record))

    def admit(self, person: Person, role: str) -> None:
        invitation = crypto.uuid7()
        self.add("invitation", invitationId=invitation, email="p@example.org", role=role)
        self.add("member-key", userId=person.id, invitationId=invitation, **person.keys)

    def epoch(self, number: int) -> None:
        self.add("epoch", epoch=number, publicKey=crypto.random_object_key())

    def manifest(self, version: int) -> None:
        self.add("manifest", version=version, sha256=bytes(32))

    def served(self) -> list[dict[str, Any]]:
        return [
            {
                "seq": seq,
                "signed": {
                    "record": base64.b64encode(record).decode(),
                    "signature": base64.b64encode(signature).decode(),
                },
            }
            for seq, (record, signature) in enumerate(self.entries, start=1)
        ]

    @property
    def state(self) -> crypto.LogState:
        return crypto.replay_log(self.project, self.entries)


@pytest.mark.parametrize("goes_on", [False, True], ids=["shorter", "rewritten"])
@pytest.mark.parametrize("open_", [True, False], ids=["open", "end-to-end"])
def test_a_restored_log(open_: bool, goes_on: bool, caplog: pytest.LogCaptureFixture) -> None:
    project = Log(open_=open_)
    root = crypto.record_hash(project.entries[0][0])
    project.epoch(1)
    project.manifest(1)
    project.manifest(2)
    _, pin = sync_log(project.project, project.served(), None, root=root)

    del project.entries[-1]
    if goes_on:
        project.admit(Person(), "annotator")
    if not open_:
        with pytest.raises(TrustError, match="rewritten" if goes_on else "rolled back"):
            sync_log(project.project, project.served(), pin, root=root)
        return
    caplog.set_level(logging.WARNING)
    state, again = sync_log(project.project, project.served(), pin, root=root)
    assert state.head_seq == again.head_seq == len(project.entries)
    assert "pinned again" in caplog.text
    # From then on, as before.
    project.manifest(2)
    assert sync_log(project.project, project.served(), again, root=root)[0].manifest is not None
    # Another project under the same ID is still refused.
    other = Log(open_=True)
    other.project = project.project
    with pytest.raises(TrustError):
        sync_log(project.project, other.served(), again, root=root)


@pytest.mark.parametrize("change", ["demoted", "removed", "started-over"])
def test_annotations_an_admin_migrated_outlive_their_role(change: str) -> None:
    project = Log(open_=False)
    admin, reader = Person(), Person()
    project.admit(admin, "admin")
    project.admit(reader, "annotator")
    project.epoch(1)
    project.manifest(1)
    project.manifest(2)
    root = project.state.root
    annotation, series = crypto.uuid7(), crypto.uuid7()

    def migrated(task: str, epoch: int) -> dict[str, Any]:
        context = crypto.BoundContext.annotation_payload(project.project, "series", series, task)
        signature = crypto.sign_annotation(
            admin.seed,
            crypto.AnnotationSignature(
                root, admin.id, reader.id, annotation, 2, epoch, context, None, (), b"sealed"
            ),
        )
        return {
            "payload": base64.b64encode(b"sealed").decode(),
            "signedBy": {"user": admin.id, "signature": base64.b64encode(signature).decode()},
            "envelope": {
                "id": annotation,
                "revision": 2,
                "task": task,
                "target": {"kind": "series", "id": series},
                "provenance": {"actor": {"kind": "user", "id": reader.id}, "migratedBy": admin.id},
            },
        }

    done = migrated("finding@2", 1)
    check_member_signature(project.state, project.project, done, key_epoch=1)
    if change == "demoted":
        project.add("role-change", userId=admin.id, role="annotator")
    elif change == "removed":
        project.add("removal", subjectId=admin.id)
    else:
        project.add("member-key", userId=admin.id, invitationId=None, **Person().keys)
    project.epoch(2)
    project.manifest(3)
    check_member_signature(project.state, project.project, done, key_epoch=1)
    # What the same key signs for a later manifest or epoch was not an admin's.
    for task, epoch in (("finding@3", 1), ("finding@2", 2)):
        with pytest.raises(TrustError):
            late = migrated(task, epoch)
            check_member_signature(project.state, project.project, late, key_epoch=epoch)


@pytest.mark.parametrize("open_", [True, False], ids=["open", "end-to-end"])
def test_a_waiting_release_outlives_its_admin_in_an_open_project(open_: bool) -> None:
    project = Log(open_=open_)
    admin = Person()
    project.admit(admin, "admin")
    project.epoch(1)

    def verify(epoch: int, *, current: bool = False) -> None:
        parameters = crypto.StatementParameters(crypto.uuid7(), epoch, bytes(32))
        fields: dict[str, Any] = {
            "export_id": crypto.uuid7(),
            "worker_id": crypto.uuid7(),
            "destination": "host",
            "days": 7,
            "parameters": parameters,
        }
        data, signature = crypto.sign_export_statement(
            admin.seed, crypto.ExportStatement(root=project.state.root, signer=admin.id, **fields)
        )
        crypto.verify_export_statement(project.state, data, signature, **fields, current=current)

    verify(1)
    project.add("removal", subjectId=admin.id)
    project.epoch(2)
    if open_:
        verify(1)
    refused = [(2, False), (1, True)] if open_ else [(1, False), (2, False), (1, True)]
    for epoch, current in refused:
        with pytest.raises(crypto.Ygg1Error):
            verify(epoch, current=current)
