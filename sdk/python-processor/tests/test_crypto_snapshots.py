"""The signed snapshot statements of YGG1 1.6 (specs/ygg1 §6.4), from the shared vectors
``snapshot-statements.json``: what the server checks when an admin freezes a snapshot."""

from __future__ import annotations

import dataclasses
from typing import Any

import pytest
from ygg1_vectors import by_name, load

from yggdrasil_processor import crypto

V = load("snapshot-statements.json")
LOG = load("keys-log.json")
STATE = crypto.replay_log(
    LOG["projectId"],
    [(bytes.fromhex(e["record"]), bytes.fromhex(e["signature"])) for e in LOG["entries"]],
)
ROOT = bytes.fromhex(V["root"])


def _ids(vectors: list[dict[str, Any]]) -> list[str]:
    return [v["name"] for v in vectors]


def _error(run: Any) -> str:
    try:
        run()
    except crypto.Ygg1Error as error:
        return error.code
    return "no error"


def _digest(raw: dict[str, Any]) -> crypto.EntriesDigest:
    return crypto.EntriesDigest(raw["count"], bytes.fromhex(raw["sha256"]))


def _entries(raw: list[dict[str, Any]]) -> list[crypto.SnapshotEntry]:
    return [crypto.SnapshotEntry(e["kind"], e["id"], e["revision"]) for e in raw]


def _statement(f: dict[str, Any]) -> crypto.SnapshotStatement:
    return crypto.SnapshotStatement(
        ROOT,
        f["snapshotId"],
        f["signer"],
        f["manifestVersion"],
        f["consensus"],
        _digest(f["entries"]),
        bytes.fromhex(f["notes"]),
    )


def _verify(state: crypto.LogState, f: dict[str, Any], statement: str, signature: str) -> Any:
    return crypto.verify_snapshot_statement(
        state,
        bytes.fromhex(statement),
        bytes.fromhex(signature),
        snapshot_id=f["snapshotId"],
        manifest_version=f["manifestVersion"],
        consensus=f["consensus"],
        entries=_digest(f["entries"]),
        notes=bytes.fromhex(f["notes"]),
    )


def test_the_entries_digest_ignores_their_order() -> None:
    for entries in (V["entries"], list(reversed(V["entries"]))):
        assert crypto.entries_digest(_entries(entries)) == _digest(V["entriesDigest"])


@pytest.mark.parametrize("vector", V["positive"], ids=_ids(V["positive"]))
def test_positive(vector: dict[str, Any]) -> None:
    fields = _statement(vector["fields"])
    assert crypto.encode_snapshot_statement(fields).hex() == vector["statement"]
    data, signature = crypto.sign_snapshot_statement(bytes.fromhex(vector["seed"]), fields)
    assert (data.hex(), signature.hex()) == (vector["statement"], vector["signature"])
    decoded = crypto.decode_snapshot_statement(bytes.fromhex(vector["statement"]))
    assert decoded == fields
    verified = _verify(STATE, vector["fields"], vector["statement"], vector["signature"])
    assert verified.signer == vector["fields"]["signer"]


@pytest.mark.parametrize(
    "name", ["signer-demoted-since", "signer-replaced-the-key-since", "opinions"]
)
def test_a_server_takes_a_new_snapshot_only_under_the_keys_of_now(name: str) -> None:
    vector = by_name(V["positive"], name)
    f = vector["fields"]

    def verify() -> None:
        crypto.verify_snapshot_statement(
            STATE,
            bytes.fromhex(vector["statement"]),
            bytes.fromhex(vector["signature"]),
            snapshot_id=f["snapshotId"],
            manifest_version=f["manifestVersion"],
            consensus=f["consensus"],
            entries=_digest(f["entries"]),
            notes=bytes.fromhex(f["notes"]),
            current=True,
        )

    assert (_error(verify) == "no error") is (name == "opinions")


@pytest.mark.parametrize("vector", V["negative"], ids=_ids(V["negative"]))
def test_negative(vector: dict[str, Any]) -> None:
    base = by_name(V["positive"], vector["base"])
    fields = {**base["fields"], **vector.get("expected", {})}
    state = STATE
    if "root" in vector:
        state = dataclasses.replace(STATE, root=bytes.fromhex(vector["root"]))
    statement = vector.get("statement", base["statement"])
    signature = vector.get("signature", base["signature"])
    assert _error(lambda: _verify(state, fields, statement, signature)) == vector["error"]


@pytest.mark.parametrize("vector", V["invalid"]["statement"], ids=_ids(V["invalid"]["statement"]))
def test_invalid_statement(vector: dict[str, Any]) -> None:
    fields = {**V["positive"][0]["fields"], **vector["fields"]}
    assert _error(lambda: crypto.encode_snapshot_statement(_statement(fields))) == (
        "invalid-argument"
    )


@pytest.mark.parametrize("vector", V["invalid"]["entries"], ids=_ids(V["invalid"]["entries"]))
def test_invalid_entries(vector: dict[str, Any]) -> None:
    assert _error(lambda: crypto.entries_digest(_entries(vector["entries"]))) == (
        "invalid-argument"
    )
