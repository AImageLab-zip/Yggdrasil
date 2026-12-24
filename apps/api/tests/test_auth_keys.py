import base64
import hashlib
import os
import uuid
from typing import Any

import httpx2
import pytest
from conftest import SignIn
from signing import Identity
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ygg_api.settings import Settings
from yggdrasil_processor.crypto import (
    StoredKeys,
    StoredSlot,
    bundle_update_message,
    keys_digest,
)


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def keys(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "x25519": b64(os.urandom(32)),
        "ed25519": b64(os.urandom(32)),
        "bundle": b64(os.urandom(120)),
        "slots": [
            {"id": str(uuid.uuid7()), "kind": "device", "wrapped": b64(os.urandom(61))},
            {"id": str(uuid.uuid7()), "kind": "device", "wrapped": b64(os.urandom(61))},
            {"id": str(uuid.uuid7()), "kind": "password", "wrapped": b64(os.urandom(89))},
        ],
    }
    body.update(overrides)
    return body


def problem_type(response: httpx2.Response) -> str:
    slug: str = response.json()["type"]
    return slug.removeprefix("urn:ygg:problem:")


def identity_keys(identity: Identity, **overrides: Any) -> dict[str, Any]:
    return keys(x25519=b64(identity.x25519), ed25519=b64(identity.ed25519), **overrides)


def stored(user_id: str, body: dict[str, Any]) -> StoredKeys:
    """The keys of an API body (`Keys`), as specs/ygg1 §11.5 encodes them."""
    return StoredKeys(
        user_id,
        base64.b64decode(body["x25519"]),
        base64.b64decode(body["ed25519"]),
        base64.b64decode(body["bundle"]),
        [
            StoredSlot(
                slot["kind"],
                slot["id"],
                base64.b64decode(slot["wrapped"]),
                base64.b64decode(slot["credentialId"]) if slot.get("credentialId") else None,
            )
            for slot in body["slots"]
        ],
    )


def signed_change(
    identity: Identity, user_id: str, current: dict[str, Any], change: dict[str, Any]
) -> dict[str, Any]:
    """A `PUT /v1/me/keys` body changing the stored keys `current` (as `GET` returns them) to
    `change`, with `previous` and the identity's signature."""
    message = bundle_update_message(
        user_id, keys_digest(stored(user_id, current)), keys_digest(stored(user_id, change))
    )
    return {
        **change,
        "previous": current["updatedAt"],
        "signature": b64(identity.signing.sign(message).signature),
    }


async def test_bundle_round_trips(sign_in: SignIn) -> None:
    http, _ = await sign_in()
    assert problem_type(await http.get("/v1/me/keys")) == "keys-not-set"
    sent = keys()

    stored = await http.put("/v1/me/keys", json=sent)

    assert stored.status_code == 200, stored.text
    fetched = (await http.get("/v1/me/keys")).json()
    assert fetched["keyGeneration"] == 1
    assert {k: fetched[k] for k in ("x25519", "ed25519", "bundle")} == {
        k: sent[k] for k in ("x25519", "ed25519", "bundle")
    }
    assert sorted(fetched["slots"], key=lambda s: s["id"]) == sorted(
        [{"credentialId": None, "label": None, **slot} for slot in sent["slots"]],
        key=lambda s: s["id"],
    )
    me = (await http.get("/v1/me")).json()
    assert me["hasKeys"] is True
    assert me["keyGeneration"] == 1


async def test_slots_change_but_the_identity_does_not(sign_in: SignIn) -> None:
    http, body = await sign_in()
    user_id = body["user"]["id"]
    identity = Identity()
    first = identity_keys(identity)
    await http.put("/v1/me/keys", json=first)
    current = (await http.get("/v1/me/keys")).json()

    fewer = await http.put(
        "/v1/me/keys",
        json=signed_change(identity, user_id, current, {**first, "slots": first["slots"][:1]}),
    )
    assert fewer.status_code == 200, fewer.text
    assert fewer.json()["keyGeneration"] == 1
    current = (await http.get("/v1/me/keys")).json()
    assert len(current["slots"]) == 1

    other = await http.put(
        "/v1/me/keys", json=signed_change(identity, user_id, current, identity_keys(Identity()))
    )
    assert other.status_code == 409
    assert problem_type(other) == "identity-exists"
    assert (await http.get("/v1/me/keys")).json()["x25519"] == first["x25519"]


async def test_a_data_password_is_a_slot_added_and_changed_by_signed_updates(
    sign_in: SignIn,
) -> None:
    """YGG1 1.13: a `password` slot (version, salt, sealed bundle key: 90 bytes) is stored like
    any other, needs no credential ID, and changing the password replaces it in a signed update."""
    http, body = await sign_in()
    user_id = body["user"]["id"]
    identity = Identity()
    first = identity_keys(identity)
    first["slots"].pop()  # its password
    await http.put("/v1/me/keys", json=first)
    current = (await http.get("/v1/me/keys")).json()
    password = {"id": str(uuid.uuid7()), "kind": "password", "wrapped": b64(os.urandom(90))}

    added = await http.put(
        "/v1/me/keys",
        json=signed_change(
            identity, user_id, current, {**first, "slots": [*first["slots"], password]}
        ),
    )
    assert added.status_code == 200, added.text
    current = (await http.get("/v1/me/keys")).json()
    assert [s["kind"] for s in current["slots"]].count("password") == 1

    changed = {"id": str(uuid.uuid7()), "kind": "password", "wrapped": b64(os.urandom(90))}
    replaced = await http.put(
        "/v1/me/keys",
        json=signed_change(
            identity, user_id, current, {**first, "slots": [*first["slots"], changed]}
        ),
    )
    assert replaced.status_code == 200, replaced.text
    slots = (await http.get("/v1/me/keys")).json()["slots"]
    assert [s["id"] for s in slots if s["kind"] == "password"] == [changed["id"]]
    assert all(s["credentialId"] is None for s in slots if s["kind"] == "password")


async def test_device_slots_keep_a_plaintext_label(sign_in: SignIn) -> None:
    http, body = await sign_in()
    user_id = body["user"]["id"]
    identity = Identity()
    first = identity_keys(identity)
    first["slots"][0]["label"] = "Chrome · Linux"
    assert (await http.put("/v1/me/keys", json=first)).status_code == 200
    current = (await http.get("/v1/me/keys")).json()
    labels = {slot["id"]: slot["label"] for slot in current["slots"]}
    assert labels[first["slots"][0]["id"]] == "Chrome · Linux"
    assert labels[first["slots"][1]["id"]] is None

    # The label is not signed: renaming a slot is a change the identity signs like any other,
    # over the same bytes.
    renamed = {**first, "slots": [{**first["slots"][0], "label": "Firefox · macOS"}]}
    changed = await http.put("/v1/me/keys", json=signed_change(identity, user_id, current, renamed))
    assert changed.status_code == 200, changed.text
    slots = (await http.get("/v1/me/keys")).json()["slots"]
    assert [slot["label"] for slot in slots] == ["Firefox · macOS"]
    too_long = {**renamed, "slots": [{**renamed["slots"][0], "label": "x" * 65}]}
    assert (await http.put("/v1/me/keys", json=too_long)).status_code == 422


async def test_concurrent_slot_changes_do_not_overwrite_each_other(sign_in: SignIn) -> None:
    http, body = await sign_in()
    user_id = body["user"]["id"]
    identity = Identity()
    first = identity_keys(identity)
    created = await http.put("/v1/me/keys", json=first)
    assert created.status_code == 200, created.text
    seen = (await http.get("/v1/me/keys")).json()
    # Two tabs start from the same keys; the first to save wins.
    one = await http.put(
        "/v1/me/keys",
        json=signed_change(identity, user_id, seen, {**first, "slots": first["slots"][:1]}),
    )
    assert one.status_code == 200, one.text
    other = await http.put(
        "/v1/me/keys",
        json=signed_change(identity, user_id, seen, {**first, "slots": first["slots"][:2]}),
    )
    assert other.status_code == 409
    assert problem_type(other) == "keys-changed"
    assert len((await http.get("/v1/me/keys")).json()["slots"]) == 1
    # Started again from the latest keys, it goes through.
    latest = (await http.get("/v1/me/keys")).json()
    again = await http.put(
        "/v1/me/keys",
        json=signed_change(identity, user_id, latest, {**first, "slots": first["slots"][:2]}),
    )
    assert again.status_code == 200, again.text


async def test_an_email_code_session_cannot_replace_the_keys(sign_in: SignIn) -> None:
    """M1: a second session opened with an email code alone (a mailbox thief) cannot replace the
    bundle or its slots, even with the same public keys."""
    owner, body = await sign_in()
    identity = Identity()
    first = identity_keys(identity)
    assert (await owner.put("/v1/me/keys", json=first)).status_code == 200
    thief, _ = await sign_in(body["user"]["email"])
    seen = (await thief.get("/v1/me/keys")).json()
    junk = identity_keys(identity)

    unsigned = await thief.put("/v1/me/keys", json={**junk, "previous": seen["updatedAt"]})
    forged = await thief.put(
        "/v1/me/keys",
        json={**junk, "previous": seen["updatedAt"], "signature": b64(os.urandom(64))},
    )
    by_another = await thief.put(
        "/v1/me/keys", json=signed_change(Identity(), body["user"]["id"], seen, junk)
    )

    assert (unsigned.status_code, problem_type(unsigned)) == (422, "keys-proof-required")
    assert (forged.status_code, problem_type(forged)) == (403, "keys-proof-invalid")
    assert (by_another.status_code, problem_type(by_another)) == (403, "keys-proof-invalid")
    after = (await owner.get("/v1/me/keys")).json()
    assert {k: after[k] for k in ("bundle", "slots", "updatedAt")} == {
        k: seen[k] for k in ("bundle", "slots", "updatedAt")
    }


async def test_a_change_without_previous_is_refused(sign_in: SignIn) -> None:
    http, body = await sign_in()
    identity = Identity()
    first = identity_keys(identity)
    await http.put("/v1/me/keys", json=first)
    current = (await http.get("/v1/me/keys")).json()
    change = signed_change(identity, body["user"]["id"], current, first)

    for missing in ("previous", "signature"):
        refused = await http.put(
            "/v1/me/keys", json={k: v for k, v in change.items() if k != missing}
        )
        assert (refused.status_code, problem_type(refused)) == (422, "keys-proof-required")


async def test_a_signature_is_good_for_one_change_only(sign_in: SignIn) -> None:
    http, body = await sign_in()
    user_id = body["user"]["id"]
    identity = Identity()
    first = identity_keys(identity)
    await http.put("/v1/me/keys", json=first)
    start = (await http.get("/v1/me/keys")).json()
    fewer = signed_change(identity, user_id, start, {**first, "slots": first["slots"][:1]})
    assert (await http.put("/v1/me/keys", json=fewer)).status_code == 200
    after = (await http.get("/v1/me/keys")).json()

    # The same signed change again, now naming the latest keys: they are not the ones signed.
    replayed = await http.put("/v1/me/keys", json={**fewer, "previous": after["updatedAt"]})

    assert (replayed.status_code, problem_type(replayed)) == (403, "keys-proof-invalid")


async def test_signed_changes_keep_the_previous_keys(
    sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    from ygg_api.auth.keys import KEPT_VERSIONS
    from ygg_api.auth.models import KeyBundleVersion

    http, body = await sign_in()
    user_id = body["user"]["id"]
    identity = Identity()
    first = identity_keys(identity)
    await http.put("/v1/me/keys", json=first)
    versions = [(await http.get("/v1/me/keys")).json()]
    for _ in range(KEPT_VERSIONS + 2):
        change = identity_keys(identity)
        changed = await http.put(
            "/v1/me/keys", json=signed_change(identity, user_id, versions[-1], change)
        )
        assert changed.status_code == 200, changed.text
        versions.append((await http.get("/v1/me/keys")).json())

    async with sessionmaker() as db:
        kept = list(
            await db.scalars(
                select(KeyBundleVersion.key_bundle)
                .where(KeyBundleVersion.user_id == uuid.UUID(user_id))
                .order_by(KeyBundleVersion.id.desc())
            )
        )
    # The last few, newest first, without the current keys.
    assert [b64(bundle) for bundle in kept] == [
        v["bundle"] for v in reversed(versions[-KEPT_VERSIONS - 1 : -1])
    ]


async def test_public_keys_without_the_bundle(sign_in: SignIn) -> None:
    owner, body = await sign_in()
    user_id = body["user"]["id"]
    assert (await owner.get(f"/v1/users/{user_id}/public-keys")).status_code == 404
    sent = keys()
    await owner.put("/v1/me/keys", json=sent)

    # Co-members and invitees read them too (test_requests_users.py); here, the owner.
    public = (await owner.get(f"/v1/users/{user_id}/public-keys")).json()

    raw = base64.b64decode(sent["x25519"]) + base64.b64decode(sent["ed25519"])
    assert public == {
        "userId": user_id,
        "x25519": sent["x25519"],
        "ed25519": sent["ed25519"],
        "fingerprint": hashlib.sha256(raw).hexdigest(),
        "keyGeneration": 1,
    }
    assert (await owner.get(f"/v1/users/{uuid.uuid7()}/public-keys")).status_code == 404


@pytest.mark.parametrize(
    ("change", "pointer"),
    [
        ({"x25519": b64(bytes(31))}, "/body/x25519"),
        ({"ed25519": "not base64!"}, "/body/ed25519"),
        ({"slots": []}, "/body/slots"),
        ({"slots": [{"id": str(uuid.uuid4()), "kind": "device", "wrapped": "AA=="}]}, "/body"),
        ({"slots": [{"id": str(uuid.uuid7()), "kind": "passkey-prf", "wrapped": "AA=="}]}, "/body"),
        ({"slots": [{"id": str(uuid.uuid7()), "kind": "magic", "wrapped": "AA=="}]}, "/body"),
        (
            {
                "slots": [
                    {
                        "id": str(uuid.uuid7()),
                        "kind": "password",
                        "wrapped": "AA==",
                        "credentialId": "AA==",
                    }
                ]
            },
            "/body",
        ),
    ],
)
async def test_malformed_keys_are_rejected(
    sign_in: SignIn, change: dict[str, Any], pointer: str
) -> None:
    http, _ = await sign_in()
    response = await http.put("/v1/me/keys", json=keys(**change))
    assert response.status_code == 422
    assert response.json()["errors"][0]["pointer"].startswith(pointer)


async def test_duplicate_slot_ids_are_rejected(sign_in: SignIn) -> None:
    http, _ = await sign_in()
    slot = {"id": str(uuid.uuid7()), "kind": "device", "wrapped": "AA=="}
    assert (await http.put("/v1/me/keys", json=keys(slots=[slot, slot]))).status_code == 422


async def test_keys_need_a_session(client: httpx2.AsyncClient) -> None:
    assert (await client.get("/v1/me/keys")).status_code == 401
    assert (await client.put("/v1/me/keys", json=keys())).status_code == 401
    assert (await client.get(f"/v1/users/{uuid.uuid7()}/public-keys")).status_code == 401


async def test_restore_keys_brings_back_the_previous_keys(
    sign_in: SignIn, settings: Settings, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    from ygg_api.admin import restore_account_keys
    from ygg_api.audit import AuditEvent

    http, body = await sign_in()
    user_id = body["user"]["id"]
    identity = Identity()
    await http.put("/v1/me/keys", json=identity_keys(identity))
    before = (await http.get("/v1/me/keys")).json()
    lost = identity_keys(identity)  # a device the person lost
    assert (
        await http.put("/v1/me/keys", json=signed_change(identity, user_id, before, lost))
    ).status_code == 200

    await restore_account_keys(settings, body["user"]["email"].upper())

    restored = (await http.get("/v1/me/keys")).json()
    assert {k: restored[k] for k in ("x25519", "ed25519", "bundle", "keyGeneration")} == {
        k: before[k] for k in ("x25519", "ed25519", "bundle", "keyGeneration")
    }
    assert sorted(restored["slots"], key=lambda s: s["id"]) == sorted(
        before["slots"], key=lambda s: s["id"]
    )
    assert restored["updatedAt"] > before["updatedAt"]
    # Restoring again goes back to the keys it replaced.
    await restore_account_keys(settings, body["user"]["email"])
    assert (await http.get("/v1/me/keys")).json()["bundle"] == lost["bundle"]
    async with sessionmaker() as db:
        events = list(
            await db.scalars(
                select(AuditEvent).where(
                    AuditEvent.action == "user.keys-restore",
                    AuditEvent.object_id == uuid.UUID(user_id),
                )
            )
        )
    assert len(events) == 2
    assert all(event.actor_id is None and event.project_id is None for event in events)


async def test_restore_keys_needs_kept_keys(sign_in: SignIn, settings: Settings) -> None:
    from ygg_api.admin import restore_account_keys
    from ygg_api.errors import ProblemError

    http, body = await sign_in()
    with pytest.raises(ProblemError) as no_keys:
        await restore_account_keys(settings, body["user"]["email"])
    assert no_keys.value.slug == "no-kept-keys"
    await http.put("/v1/me/keys", json=identity_keys(Identity()))
    with pytest.raises(ProblemError) as nothing_kept:
        await restore_account_keys(settings, body["user"]["email"])
    assert nothing_kept.value.slug == "no-kept-keys"
    with pytest.raises(ProblemError) as unknown:
        await restore_account_keys(settings, "nobody@example.org")
    assert unknown.value.slug == "not-found"
