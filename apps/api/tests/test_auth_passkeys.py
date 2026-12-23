import base64
import os
import uuid
from typing import Any

import httpx2
from conftest import WEB_ORIGIN, ClientFactory, CodeReader, SignIn
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from webauthn_soft import SoftAuthenticator, b64url

from ygg_api.auth.models import KeyBundleVersion, KeySlot, User, UserStatus


def problem_type(response: httpx2.Response) -> str:
    slug: str = response.json()["type"]
    return slug.removeprefix("urn:ygg:problem:")


async def register(
    http: httpx2.AsyncClient, authenticator: SoftAuthenticator, **kwargs: Any
) -> httpx2.Response:
    started = (await http.post("/v1/me/passkeys/options")).json()
    return await http.post(
        "/v1/me/passkeys",
        json={
            "challengeId": started["challengeId"],
            "credential": authenticator.register(started["options"], **kwargs),
            "name": "Laptop",
        },
    )


async def passkey_sign_in(
    http: httpx2.AsyncClient, authenticator: SoftAuthenticator, **kwargs: Any
) -> httpx2.Response:
    started = (await http.post("/v1/auth/passkey/options")).json()
    return await http.post(
        "/v1/auth/passkey/verify",
        json={
            "challengeId": started["challengeId"],
            "credential": authenticator.authenticate(started["options"], **kwargs),
        },
    )


async def test_register_then_sign_in_with_a_passkey(
    sign_in: SignIn, make_client: ClientFactory
) -> None:
    http, body = await sign_in()
    authenticator = SoftAuthenticator(WEB_ORIGIN)

    options = (await http.post("/v1/me/passkeys/options")).json()["options"]
    assert options["rp"] == {"id": "localhost", "name": "Yggdrasil"}
    assert options["authenticatorSelection"]["residentKey"] == "required"
    assert options["authenticatorSelection"]["userVerification"] == "required"
    registered = await register(http, authenticator)
    assert registered.status_code == 201, registered.text
    passkey = registered.json()
    assert passkey["prf"] is True
    assert passkey["backedUp"] is True
    assert passkey["name"] == "Laptop"
    assert passkey["aaguid"] == "00000000-0000-0000-0000-000000000000"

    again = (await http.post("/v1/me/passkeys/options")).json()["options"]
    assert [c["id"] for c in again["excludeCredentials"]] == [b64url(authenticator.credential_id)]

    async with make_client() as fresh:
        signed_in = await passkey_sign_in(fresh, authenticator)
        assert signed_in.status_code == 200, signed_in.text
        assert signed_in.json()["email"] == body["user"]["email"]
        sessions = (await fresh.get("/v1/me/sessions")).json()
        assert next(s for s in sessions if s["current"])["method"] == "passkey"
        listed = (await fresh.get("/v1/me/passkeys")).json()
    assert len(listed) == 1
    assert listed[0]["lastUsedAt"] is not None
    assert base64.b64decode(listed[0]["credentialId"]) == authenticator.credential_id


async def test_prf_support_is_recorded_as_reported(sign_in: SignIn) -> None:
    http, _ = await sign_in()
    registered = await register(http, SoftAuthenticator(WEB_ORIGIN, synced=False), prf=False)
    assert registered.status_code == 201
    assert registered.json()["prf"] is False
    assert registered.json()["backedUp"] is False


async def test_rejects_wrong_origin_replayed_challenge_and_unknown_credentials(
    sign_in: SignIn, make_client: ClientFactory
) -> None:
    http, _ = await sign_in()
    authenticator = SoftAuthenticator(WEB_ORIGIN)

    wrong_origin = await register(http, authenticator, origin="https://evil.example")
    assert wrong_origin.status_code == 400
    assert problem_type(wrong_origin) == "passkey-invalid"

    started = (await http.post("/v1/me/passkeys/options")).json()
    credential = authenticator.register(started["options"])
    payload = {"challengeId": started["challengeId"], "credential": credential}
    assert (await http.post("/v1/me/passkeys", json=payload)).status_code == 201
    replayed = await http.post("/v1/me/passkeys", json=payload)
    assert replayed.status_code == 400

    async with make_client() as fresh:
        stranger = await passkey_sign_in(fresh, SoftAuthenticator(WEB_ORIGIN))
        assert stranger.status_code == 400
        assert (await fresh.get("/v1/me")).status_code == 401

        started = (await fresh.post("/v1/auth/passkey/options")).json()
        assertion = authenticator.authenticate(started["options"])
        payload = {"challengeId": started["challengeId"], "credential": assertion}
        assert (await fresh.post("/v1/auth/passkey/verify", json=payload)).status_code == 200
        assert (await fresh.post("/v1/auth/passkey/verify", json=payload)).status_code == 400


async def test_passkeys_can_be_deleted_only_by_their_owner(
    sign_in: SignIn, make_client: ClientFactory
) -> None:
    owner, _ = await sign_in()
    stranger, _ = await sign_in()
    authenticator = SoftAuthenticator(WEB_ORIGIN)
    passkey = (await register(owner, authenticator)).json()
    other = SoftAuthenticator(WEB_ORIGIN)
    assert (await register(stranger, other)).status_code == 201

    async with make_client() as by_owner, make_client() as by_stranger:
        assert (await passkey_sign_in(by_owner, authenticator)).status_code == 200
        assert (await passkey_sign_in(by_stranger, other)).status_code == 200
        url = f"/v1/me/passkeys/{passkey['id']}"
        assert (await by_stranger.delete(url)).status_code == 404
        assert (await by_owner.delete(url)).status_code == 204
    assert (await owner.get("/v1/me/passkeys")).json() == []


def _id_of(listed: list[dict[str, Any]], authenticator: SoftAuthenticator) -> str:
    credential_id = base64.b64encode(authenticator.credential_id).decode()
    return next(str(p["id"]) for p in listed if p["credentialId"] == credential_id)


async def test_an_email_code_session_cannot_delete_passkeys(
    sign_in: SignIn, make_client: ClientFactory
) -> None:
    """Review finding G2-L5: a mailbox alone must not take away the account's passkeys. It may
    register one of its own and sign in with it, but that passkey holds no key slot (adding one
    needs the identity's signature), so it can delete only itself."""
    from test_auth_keys import b64, keys

    otp, _ = await sign_in()
    unlocks = SoftAuthenticator(WEB_ORIGIN)
    signs_in = SoftAuthenticator(WEB_ORIGIN)
    thief = SoftAuthenticator(WEB_ORIGIN)
    for authenticator in (unlocks, signs_in):
        assert (await register(otp, authenticator)).status_code == 201
    slot = {
        "id": str(uuid.uuid7()),
        "kind": "passkey-prf",
        "wrapped": b64(os.urandom(72)),
        "credentialId": b64(unlocks.credential_id),
    }
    assert (await otp.put("/v1/me/keys", json=keys(slots=[slot]))).status_code == 200
    listed = (await otp.get("/v1/me/passkeys")).json()
    unlocks_id, signs_in_id = _id_of(listed, unlocks), _id_of(listed, signs_in)
    assert [p["removable"] for p in listed] == [False, False]

    for passkey_id in (unlocks_id, signs_in_id):
        refused = await otp.delete(f"/v1/me/passkeys/{passkey_id}")
        assert refused.status_code == 403
        assert problem_type(refused) == "passkey-session-required"

    # The mailbox's own passkey: it signs in, deletes nothing but itself.
    assert (await register(otp, thief)).status_code == 201
    async with make_client() as by_thief:
        assert (await passkey_sign_in(by_thief, thief)).status_code == 200
        listed = (await by_thief.get("/v1/me/passkeys")).json()
        thief_id = _id_of(listed, thief)
        assert {p["id"]: p["removable"] for p in listed} == {
            unlocks_id: False,
            signs_in_id: False,
            thief_id: True,
        }
        for passkey_id in (unlocks_id, signs_in_id):
            refused = await by_thief.delete(f"/v1/me/passkeys/{passkey_id}")
            assert refused.status_code == 403
            assert problem_type(refused) == "passkey-session-required"
        assert (await by_thief.delete(f"/v1/me/passkeys/{thief_id}")).status_code == 204
        assert (await by_thief.get("/v1/me")).status_code == 401

    # A sign-in-only passkey cannot delete the one that unlocks; that one can delete it.
    async with make_client() as by_signs_in, make_client() as by_unlocks:
        assert (await passkey_sign_in(by_signs_in, signs_in)).status_code == 200
        refused = await by_signs_in.delete(f"/v1/me/passkeys/{unlocks_id}")
        assert refused.status_code == 403
        assert (await passkey_sign_in(by_unlocks, unlocks)).status_code == 200
        assert all(p["removable"] for p in (await by_unlocks.get("/v1/me/passkeys")).json())
        assert (await by_unlocks.delete(f"/v1/me/passkeys/{signs_in_id}")).status_code == 204
    assert [p["id"] for p in (await otp.get("/v1/me/passkeys")).json()] == [unlocks_id]


async def test_a_slots_credential_id_cannot_be_registered_again(
    sign_in: SignIn, make_client: ClientFactory, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """Review finding R1-L4: a slot outlives its passkey (deleted while the keys are locked, or
    by a superadmin). A mailbox that read the slot's credential ID from `GET /v1/me/keys` must
    not register a credential under it: it would pass for the passkey that unlocks, and delete
    the account's other passkeys (G2-L5)."""
    from test_auth_keys import b64, keys

    otp, body = await sign_in()
    unlocks = SoftAuthenticator(WEB_ORIGIN)
    other = SoftAuthenticator(WEB_ORIGIN)
    for authenticator in (unlocks, other):
        assert (await register(otp, authenticator)).status_code == 201
    slot = {
        "id": str(uuid.uuid7()),
        "kind": "passkey-prf",
        "wrapped": b64(os.urandom(72)),
        "credentialId": b64(unlocks.credential_id),
    }
    assert (await otp.put("/v1/me/keys", json=keys(slots=[slot]))).status_code == 200
    listed = (await otp.get("/v1/me/passkeys")).json()
    unlocks_id, other_id = _id_of(listed, unlocks), _id_of(listed, other)
    started = (await otp.post("/v1/me/passkeys/options")).json()
    # Deleted from a session it opened while the keys were locked: its slot stays.
    async with make_client() as by_unlocks:
        assert (await passkey_sign_in(by_unlocks, unlocks)).status_code == 200
        assert (await by_unlocks.delete(f"/v1/me/passkeys/{unlocks_id}")).status_code == 204
    stored = (await otp.get("/v1/me/keys")).json()
    dangling = [base64.b64decode(s["credentialId"]) for s in stored["slots"] if s["credentialId"]]
    assert dangling == [unlocks.credential_id]

    thief = SoftAuthenticator(WEB_ORIGIN)
    thief.credential_id = dangling[0]
    # Making a passkey again would replace the one that opens the keys: not while they are locked.
    refused = await otp.post("/v1/me/passkeys/options")
    assert (refused.status_code, problem_type(refused)) == (409, "unlock-first")
    # Nor does it get in with options from before.
    refused = await otp.post(
        "/v1/me/passkeys",
        json={
            "challengeId": started["challengeId"],
            "credential": thief.register(started["options"]),
        },
    )
    assert refused.status_code == 409
    assert problem_type(refused) == "passkey-exists"
    async with make_client() as by_thief:
        assert (await passkey_sign_in(by_thief, thief)).status_code == 400
    assert [p["id"] for p in (await otp.get("/v1/me/passkeys")).json()] == [other_id]

    # Nor a credential ID named only by keys kept for `ygg-admin restore-keys`.
    kept = SoftAuthenticator(WEB_ORIGIN)
    async with sessionmaker() as db:
        user_id = await db.scalar(select(User.id).where(User.email == body["user"]["email"]))
        assert user_id is not None
        db.add(
            KeyBundleVersion(
                id=uuid.uuid7(),
                user_id=user_id,
                x25519_public=os.urandom(32),
                ed25519_public=os.urandom(32),
                key_bundle=os.urandom(120),
                slots=[{**slot, "credentialId": b64(kept.credential_id)}],
            )
        )
        await db.execute(delete(KeySlot).where(KeySlot.user_id == user_id))
        await db.commit()
    refused = await register(otp, kept)
    assert refused.status_code == 409
    assert problem_type(refused) == "passkey-exists"


async def test_without_unlocking_passkeys_any_passkey_session_deletes(
    sign_in: SignIn, make_client: ClientFactory
) -> None:
    otp, _ = await sign_in()
    first, second = SoftAuthenticator(WEB_ORIGIN), SoftAuthenticator(WEB_ORIGIN)
    for authenticator in (first, second):
        assert (await register(otp, authenticator)).status_code == 201
    first_id = _id_of((await otp.get("/v1/me/passkeys")).json(), first)
    async with make_client() as by_second:
        assert (await passkey_sign_in(by_second, second)).status_code == 200
        assert (await by_second.delete(f"/v1/me/passkeys/{first_id}")).status_code == 204


async def test_suspended_account_cannot_sign_in_with_a_passkey(
    sign_in: SignIn, make_client: ClientFactory, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    http, body = await sign_in()
    authenticator = SoftAuthenticator(WEB_ORIGIN)
    await register(http, authenticator)
    async with sessionmaker() as db:
        await db.execute(
            update(User)
            .where(User.email == body["user"]["email"])
            .values(status=UserStatus.SUSPENDED)
        )
        await db.commit()

    async with make_client() as fresh:
        refused = await passkey_sign_in(fresh, authenticator)
    assert refused.status_code == 403
    assert problem_type(refused) == "account-suspended"


async def test_superadmin_signs_in_by_email_code_with_or_without_a_passkey(
    sign_in: SignIn,
    make_client: ClientFactory,
    queued_code: CodeReader,
) -> None:
    """Owner decision of 27 Nov 2026: a passkey is optional for superadmins too, since the
    command line cannot use one."""
    http, body = await sign_in(is_superadmin=True)
    email = body["user"]["email"]
    assert body["user"]["isSuperadmin"] is True
    assert "passkeyRequired" not in body["user"]
    assert (await http.get("/v1/me/sessions")).status_code == 200
    assert (await http.get("/v1/admin/users")).status_code == 200
    authenticator = SoftAuthenticator(WEB_ORIGIN)
    assert (await register(http, authenticator)).status_code == 201

    # A passkey does not take the email code away.
    async with make_client() as other:
        await other.post("/v1/auth/otp", json={"email": email, "purpose": "sign-in"})
        signed_in = await other.post(
            "/v1/auth/otp/verify",
            json={"email": email, "purpose": "sign-in", "code": await queued_code(email)},
        )
        assert signed_in.status_code == 200
        assert (await other.get("/v1/admin/users")).status_code == 200


async def test_a_passkey_is_renamed_by_its_owner_only(sign_in: SignIn) -> None:
    owner, _ = await sign_in()
    stranger, _ = await sign_in()
    passkey = (await register(owner, SoftAuthenticator(WEB_ORIGIN))).json()
    url = f"/v1/me/passkeys/{passkey['id']}"
    renamed = await owner.patch(url, json={"name": "  Work phone "})
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "Work phone"
    assert (await owner.get("/v1/me/passkeys")).json()[0]["name"] == "Work phone"
    assert (await owner.patch(url, json={"name": " "})).status_code == 422
    assert (await stranger.patch(url, json={"name": "Mine"})).status_code == 404
