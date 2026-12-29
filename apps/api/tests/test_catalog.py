"""The installation's processor catalog and institution name, against the compose
services."""

import base64
import hashlib
import json
import uuid
from pathlib import Path
from typing import Any

import httpx2
from conftest import SignIn
from fastapi import FastAPI
from mail_pages import parts
from test_projects import problem_type
from test_requests_users import instance_actions

from ygg_api import mail
from ygg_api.auth.sessions import get_app_settings
from ygg_api.settings import Settings

THRESHOLD = (
    Path(__file__).parents[3] / "sdk/python-processor/examples/threshold/descriptor.json"
).read_bytes()
ADMIN = "/v1/admin/processor-catalog"
IMAGE = "ghcr.io/aimagelab/ygg-threshold:1.0.0@sha256:" + "ab" * 32


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


async def add(superadmin: httpx2.AsyncClient, data: bytes = THRESHOLD, **fields: Any) -> Any:
    response = await superadmin.post(ADMIN, json={"descriptorBytes": b64(data), **fields})
    assert response.status_code == 201, response.text
    return response.json()


async def test_superadmins_add_edit_and_withdraw_entries(
    superadmin: httpx2.AsyncClient, sign_in: SignIn
) -> None:
    me = (await superadmin.get("/v1/me")).json()
    entry = await add(superadmin, image=IMAGE, note="  Run by AImageLab on request.  ")
    assert entry["descriptor"] == json.loads(THRESHOLD)
    assert base64.b64decode(entry["descriptorBytes"]) == THRESHOLD
    assert base64.b64decode(entry["descriptorSha256"]) == hashlib.sha256(THRESHOLD).digest()
    assert (entry["image"], entry["note"]) == (IMAGE, "Run by AImageLab on request.")
    assert (entry["createdBy"], entry["createdByEmail"]) == (me["id"], me["email"])
    assert entry["withdrawnAt"] is None

    # Members list what is on offer, without who added it.
    member, _ = await sign_in()
    offered = (await member.get("/v1/processor-catalog")).json()
    assert [item["id"] for item in offered] == [entry["id"]]
    assert "createdBy" not in offered[0] and "withdrawnAt" not in offered[0]
    assert offered[0]["descriptorBytes"] == entry["descriptorBytes"]

    # One entry on offer per descriptor file.
    again = await superadmin.post(ADMIN, json={"descriptorBytes": b64(THRESHOLD)})
    assert (again.status_code, problem_type(again)) == (409, "catalog-duplicate")

    # The note and image change, or clear with null; the descriptor stays.
    url = f"{ADMIN}/{entry['id']}"
    changed = await superadmin.patch(url, json={"note": "Ask yggdrasil@example.org."})
    assert changed.status_code == 200, changed.text
    assert (changed.json()["note"], changed.json()["image"]) == (
        "Ask yggdrasil@example.org.",
        IMAGE,
    )
    cleared = await superadmin.patch(url, json={"image": None})
    assert (cleared.json()["note"], cleared.json()["image"]) == ("Ask yggdrasil@example.org.", None)
    unchanged = await superadmin.patch(url, json={"note": "Ask yggdrasil@example.org."})
    assert unchanged.status_code == 200
    assert (await superadmin.patch(url, json={"descriptor": {}})).status_code == 422

    withdrawn = await superadmin.post(f"{url}/withdraw")
    assert withdrawn.status_code == 200, withdrawn.text
    assert withdrawn.json()["withdrawnAt"] is not None
    assert (await superadmin.post(f"{url}/withdraw")).json() == withdrawn.json()
    assert (await member.get("/v1/processor-catalog")).json() == []
    listed = (await superadmin.get(ADMIN)).json()
    assert [(item["id"], item["withdrawnAt"]) for item in listed] == [
        (entry["id"], withdrawn.json()["withdrawnAt"])
    ]
    late = await superadmin.patch(url, json={"note": "Too late."})
    assert (late.status_code, problem_type(late)) == (409, "catalog-withdrawn")

    # A withdrawn file may be offered again, as a new entry.
    renewed = await add(superadmin)
    assert renewed["id"] != entry["id"]
    assert [item["id"] for item in (await member.get("/v1/processor-catalog")).json()] == [
        renewed["id"]
    ]
    missing = await superadmin.patch(f"{ADMIN}/{uuid.uuid7()}", json={"note": "x"})
    assert (missing.status_code, problem_type(missing)) == (404, "not-found")

    # Every change is on the instance chain; edits that change nothing are not.
    events = [
        event for event in await instance_actions(superadmin) if event[0].startswith("processor-")
    ]
    assert events == [
        ("processor-catalog.add", entry["id"]),
        ("processor-catalog.update", entry["id"]),
        ("processor-catalog.update", entry["id"]),
        ("processor-catalog.withdraw", entry["id"]),
        ("processor-catalog.add", renewed["id"]),
    ]


async def test_withdrawn_entries_are_deleted_for_good(
    superadmin: httpx2.AsyncClient, sign_in: SignIn
) -> None:
    unused = await add(superadmin)
    assert unused["usedBy"] == 0
    # No project uses it: deleted at once, without withdrawing it first.
    deleted = await superadmin.delete(f"{ADMIN}/{unused['id']}")
    assert deleted.status_code == 204, deleted.text
    entry = await add(superadmin)
    url = f"{ADMIN}/{entry['id']}"
    assert (await superadmin.post(f"{url}/withdraw")).status_code == 200
    deleted = await superadmin.delete(url)
    assert deleted.status_code == 204, deleted.text
    assert (await superadmin.get(ADMIN)).json() == []
    again = await superadmin.delete(url)
    assert (again.status_code, problem_type(again)) == (404, "not-found")
    member, _ = await sign_in()
    assert (await member.get("/v1/processor-catalog")).json() == []
    # The file may be offered again.
    await add(superadmin)
    events = [
        event for event in await instance_actions(superadmin) if event[0].startswith("processor-")
    ]
    assert events[:5] == [
        ("processor-catalog.add", unused["id"]),
        ("processor-catalog.delete", unused["id"]),
        ("processor-catalog.add", entry["id"]),
        ("processor-catalog.withdraw", entry["id"]),
        ("processor-catalog.delete", entry["id"]),
    ]


async def test_invalid_descriptors_and_images_are_refused(superadmin: httpx2.AsyncClient) -> None:
    async def refused(data: bytes, **fields: Any) -> httpx2.Response:
        response = await superadmin.post(ADMIN, json={"descriptorBytes": b64(data), **fields})
        assert response.status_code == 422, response.text
        return response

    not_json = await refused(b"{not json")
    assert problem_type(not_json) == "descriptor-invalid"
    assert not_json.json()["errors"][0]["pointer"] == "/body/descriptorBytes"
    assert problem_type(await refused(b"[1, 2]")) == "descriptor-invalid"
    assert problem_type(await refused(b"\xff\xfe")) == "descriptor-invalid"

    broken = json.loads(THRESHOLD)
    broken["access"] = "everything"
    del broken["outputs"]
    invalid = await refused(json.dumps(broken).encode())
    assert problem_type(invalid) == "descriptor-invalid"
    pointers = {error["pointer"] for error in invalid.json()["errors"]}
    assert pointers == {"/body/descriptorBytes", "/body/descriptorBytes/access"}

    # Images are pinned by digest.
    for image in ("ghcr.io/aimagelab/ygg-threshold:1.0.0", "x@sha256:" + "AB" * 32, "x@sha256:1"):
        assert problem_type(await refused(THRESHOLD, image=image)) == "validation"
    assert problem_type(await refused(b"")) == "validation"
    assert problem_type(await refused(b" " * 65537)) == "validation"
    assert problem_type(await refused(THRESHOLD, note="x" * 2001)) == "validation"
    assert (await superadmin.get(ADMIN)).json() == []


async def test_only_superadmins_manage_the_catalog(
    superadmin: httpx2.AsyncClient, sign_in: SignIn, client: httpx2.AsyncClient
) -> None:
    entry = await add(superadmin)
    member, _ = await sign_in()
    url = f"{ADMIN}/{entry['id']}"
    for method, path, body in (
        ("GET", ADMIN, None),
        ("POST", ADMIN, {"descriptorBytes": b64(THRESHOLD + b" ")}),
        ("PATCH", url, {"note": "Mine now."}),
        ("POST", f"{url}/withdraw", None),
        ("DELETE", url, None),
    ):
        response = await member.request(method, path, json=body)
        assert (response.status_code, problem_type(response)) == (403, "forbidden"), path
        anonymous = await client.request(method, path, json=body)
        assert anonymous.status_code == 401, path
    assert (await client.get("/v1/processor-catalog")).status_code == 401
    listed = (await superadmin.get(ADMIN)).json()
    assert [(item["note"], item["withdrawnAt"]) for item in listed] == [(None, None)]


async def test_the_instance_names_its_institution(
    app: FastAPI, client: httpx2.AsyncClient, settings: Settings
) -> None:
    assert (await client.get("/v1/instance")).json()["institutionName"] is None
    named = Settings.model_validate(
        {**settings.model_dump(), "institution_name": "  AImageLab,\n University of Modena  "}
    )
    assert named.institution_name == "AImageLab, University of Modena"
    assert (
        Settings.model_validate({**settings.model_dump(), "institution_name": " "}).institution_name
        is None
    )
    app.dependency_overrides[get_app_settings] = lambda: named
    try:
        info = (await client.get("/v1/instance")).json()
    finally:
        app.dependency_overrides.pop(get_app_settings)
    assert info["institutionName"] == "AImageLab, University of Modena"

    # Emails end with it; without one, they name no institution.
    msg = mail.message(
        named, to="a@example.org", subject="S", headline="H", text="Body\n", html="<p>Body</p>"
    )
    text_part, html_part = parts(msg)
    assert text_part.endswith("Body\n\n-- \nYggdrasil at AImageLab, University of Modena\n")
    assert "Yggdrasil at AImageLab, University of Modena · <a " in html_part
    # In the email's language.
    italian = mail.message(
        named,
        to="a@example.org",
        subject="S",
        headline="H",
        text="Corpo\n",
        html="<p>C</p>",
        locale="it",
    )
    assert "Yggdrasil presso AImageLab, University of Modena" in parts(italian)[1]
    plain = mail.message(
        settings, to="a@example.org", subject="S", headline="H", text="Body\n", html="<p>B</p>"
    )
    assert parts(plain)[0] == "H\n\nBody\n"
    assert "AImageLab" not in plain.as_string()
    button = mail.button("https://example.org/?a=1&b=<2>", "Open <it>")
    assert 'href="https://example.org/?a=1&amp;b=&lt;2&gt;"' in button
    assert ">Open &lt;it&gt;</a>" in button


async def test_entries_name_the_installations_processor_keys(
    superadmin: httpx2.AsyncClient, sign_in: SignIn
) -> None:
    keys = {"x25519": b64(bytes(range(32))), "ed25519": b64(bytes(range(32, 64)))}
    entry = await add(superadmin, publicKeys=keys)
    assert entry["publicKeys"] == keys
    member, _ = await sign_in()
    offered = (await member.get("/v1/processor-catalog")).json()
    assert offered[0]["publicKeys"] == keys

    url = f"{ADMIN}/{entry['id']}"
    other = {"x25519": b64(bytes(32)), "ed25519": b64(bytes(range(32, 64)))}
    changed = await superadmin.patch(url, json={"publicKeys": other})
    assert changed.json()["publicKeys"] == other
    cleared = await superadmin.patch(url, json={"publicKeys": None})
    assert cleared.json()["publicKeys"] is None
    short = await superadmin.patch(
        url, json={"publicKeys": {"x25519": b64(bytes(31)), "ed25519": keys["ed25519"]}}
    )
    assert short.status_code == 422
    updates = [
        a
        for a in await instance_actions(superadmin)
        if a == ("processor-catalog.update", entry["id"])
    ]
    assert len(updates) == 2
