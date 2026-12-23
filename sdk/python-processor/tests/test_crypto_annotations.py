"""The annotation signatures of YGG1 1.7 (specs/ygg1 §6.5), from the shared vectors
``annotation-signatures.json``: what the server and export workers check of a member's
annotation revision, and the keys replay retires."""

from __future__ import annotations

import dataclasses
from typing import Any

import pytest
from ygg1_vectors import by_name, load

from yggdrasil_processor import crypto

V = load("annotation-signatures.json")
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


def _signed(f: dict[str, Any], root: bytes = ROOT) -> crypto.AnnotationSignature:
    c = f["context"]
    return crypto.AnnotationSignature(
        root,
        f["signer"],
        f["author"],
        f["annotationId"],
        f["revision"],
        f["epoch"],
        crypto.BoundContext.annotation_payload(
            c["projectId"], c["targetKind"], c["targetId"], c["task"]
        ),
        f["consensus"],
        tuple(f["derivedFrom"]),
        bytes.fromhex(f["payload"]),
    )


def test_replay_retires_replaced_and_removed_keys() -> None:
    people = LOG["people"]
    bob, carol = people["bob"], people["carol"]
    assert STATE.retired_keys[bob["userId"]] == (
        crypto.RetiredKey(bytes.fromhex(bob["ed25519"]), 2),
    )
    assert STATE.retired_keys[carol["userId"]] == (
        crypto.RetiredKey(bytes.fromhex(carol["ed25519"]), 1),
    )
    assert people["alice"]["userId"] not in STATE.retired_keys


def test_replay_keeps_former_admins() -> None:
    alice, bob = LOG["people"]["alice"], LOG["people"]["bob"]
    assert dict(STATE.former_admins) == {
        person["userId"]: (crypto.FormerAdmin(bytes.fromhex(person["ed25519"]), 2, 2),)
        for person in (alice, bob)
    }


@pytest.mark.parametrize("v", V["positive"], ids=_ids(V["positive"]))
def test_positive(v: dict[str, Any]) -> None:
    a = _signed(v["fields"])
    assert crypto.annotation_message(a).hex() == v["message"]
    assert crypto.sign_annotation(bytes.fromhex(v["seed"]), a).hex() == v["signature"]
    signature = bytes.fromhex(v["signature"])
    assert crypto.verify_annotation(STATE, a, signature) is v["current"]
    assert crypto.annotation_signer(STATE, a, signature).admin is v["admin"]


@pytest.mark.parametrize("n", V["negative"], ids=_ids(V["negative"]))
def test_negative(n: dict[str, Any]) -> None:
    base = by_name(V["positive"], n["base"])
    fields = {**base["fields"], **n.get("fields", {})}
    state = STATE
    if "root" in n:
        state = dataclasses.replace(STATE, root=bytes.fromhex(n["root"]))
    signature = bytes.fromhex(n.get("signature", base["signature"]))
    assert _error(lambda: crypto.verify_annotation(state, _signed(fields), signature)) == n["error"]


@pytest.mark.parametrize("n", V["invalid"], ids=_ids(V["invalid"]))
def test_encoder_refuses(n: dict[str, Any]) -> None:
    fields = {**V["positive"][0]["fields"], **n["fields"]}
    assert _error(lambda: crypto.annotation_message(_signed(fields))) == "invalid-argument"
