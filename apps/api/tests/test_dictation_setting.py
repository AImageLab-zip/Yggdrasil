"""The installation's dictation processor (`instance.installation`): one catalog entry that
transcribes, chosen in the console, marked in the catalog and never added to a project by the
server; and the migration that drops the external endpoint it replaces."""

import importlib
import json
import uuid
from typing import Any

import httpx2
import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from conftest import SignIn
from signing import Identity
from sqlalchemy import create_engine, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401
from test_catalog import ADMIN, add, b64
from test_data import data  # noqa: F401
from test_manifests import publication
from test_processors import Bench, bench, signed_claim  # noqa: F401
from test_projects import problem_type
from test_requests_users import instance_actions
from test_sessions import TRANSCRIBE, captions_manifest

from ygg_api.processors.models import CatalogEntry
from ygg_api.settings import Settings

URL = "/v1/admin/settings/dictation"
SPEECH = json.dumps(TRANSCRIBE).encode()
"""The bytes a registration of `TRANSCRIBE` commits to, so its projects count."""


def public(keys: Identity) -> dict[str, str]:
    return {"x25519": b64(keys.x25519), "ed25519": b64(keys.ed25519)}


async def setting(superadmin: httpx2.AsyncClient) -> Any:
    return (await superadmin.get("/v1/admin/settings")).json()["dictation"]


async def marked(http: httpx2.AsyncClient) -> list[str]:
    offered = (await http.get("/v1/processor-catalog")).json()
    return [entry["id"] for entry in offered if entry["dictation"]]


async def test_one_catalog_processor_that_transcribes_is_chosen(
    superadmin: httpx2.AsyncClient, sign_in: SignIn
) -> None:
    member, _ = await sign_in()
    assert await setting(superadmin) == {
        "processor": None,
        "choices": [],
        "changed": None,
        "undoable": False,
    }
    segmenter = await add(superadmin, publicKeys=public(Identity()))
    entry = await add(superadmin, SPEECH, publicKeys=public(Identity()))
    unkeyed = await add(superadmin, json.dumps({**TRANSCRIBE, "name": "A copy"}).encode())
    choices = (await setting(superadmin))["choices"]
    assert [(c["entry"], c["state"]) for c in choices] == [
        (unkeyed["id"], "not-run-here"),
        (entry["id"], "offered"),
    ]
    assert await marked(member) == []

    # Not one that segments, one nobody here runs, or an unknown one.
    for refused in (segmenter["id"], unkeyed["id"], str(uuid.uuid7())):
        response = await superadmin.put(URL, json={"entry": refused})
        assert response.status_code == 422, refused
        assert problem_type(response) == "not-a-dictation-processor"
    assert (await member.put(URL, json={"entry": entry["id"]})).status_code == 403

    chosen = await superadmin.put(URL, json={"entry": entry["id"]})
    assert chosen.status_code == 200, chosen.text
    assert chosen.json()["processor"] == {
        "entry": entry["id"],
        "name": TRANSCRIBE["name"],
        "version": TRANSCRIBE["version"],
        "state": "offered",
        "projects": 0,
        "lastSeenAt": None,
    }
    assert chosen.json()["changed"]["by"]["name"]
    assert await marked(member) == [entry["id"]]

    none = await superadmin.put(URL, json={"entry": None})
    assert none.json()["processor"] is None
    assert await marked(member) == []
    undone = await superadmin.post(f"{URL}/undo")
    assert undone.json()["processor"]["entry"] == entry["id"]
    again = await superadmin.post(f"{URL}/undo")
    assert again.status_code == 409 and problem_type(again) == "nothing-to-undo"
    actions = [action for action, _ in await instance_actions(superadmin)]
    assert [action for action in actions if action.startswith("setting.")] == [
        "setting.apply",
        "setting.apply",
        "setting.undo",
    ]


@pytest.mark.parametrize("deleted", [False, True])
async def test_a_withdrawn_choice_is_named_and_offered_to_nobody(
    superadmin: httpx2.AsyncClient, sign_in: SignIn, deleted: bool
) -> None:
    member, _ = await sign_in()
    entry = await add(superadmin, SPEECH, publicKeys=public(Identity()))
    await superadmin.put(URL, json={"entry": entry["id"]})
    await superadmin.post(f"{ADMIN}/{entry['id']}/withdraw")
    if deleted:
        assert (await superadmin.delete(f"{ADMIN}/{entry['id']}")).status_code == 204
    now = await setting(superadmin)
    assert now["processor"]["state"] == "withdrawn"
    assert now["processor"]["name"] == TRANSCRIBE["name"]
    assert now["choices"] == []
    assert await marked(member) == []
    # It cannot be chosen again, and none can.
    assert (await superadmin.put(URL, json={"entry": entry["id"]})).status_code == 422
    assert (await superadmin.put(URL, json={"entry": None})).json()["processor"] is None


async def test_it_says_where_it_is_used_and_whether_it_runs(
    bench: Bench,  # noqa: F811
    superadmin: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    keys = Identity()
    entry = await add(superadmin, SPEECH, publicKeys=public(keys))
    await superadmin.put(URL, json={"entry": entry["id"]})
    # Running before any project uses it: it asks for its registrations. Other keys, and a claim
    # that does not verify, leave no trace.
    http = (await bench.register()).http
    stranger = await http.post("/v1/processors/claims", json=signed_claim(Identity()))
    forged = {**signed_claim(keys), "signature": b64(bytes(64))}
    assert stranger.status_code == 200
    assert (await http.post("/v1/processors/claims", json=forged)).status_code == 401
    assert (await setting(superadmin))["processor"]["lastSeenAt"] is None

    async def offered() -> Any:
        """The entry as a project's admin sees it offered."""
        listed = (await bench.admin.get("/v1/processor-catalog")).json()
        return next(item for item in listed if item["id"] == entry["id"])

    assert (await offered())["lastSeenAt"] is None
    claimed = await http.post("/v1/processors/claims", json=signed_claim(keys))
    assert claimed.json() == {"registrations": [], "active": []}
    now = (await setting(superadmin))["processor"]
    assert now["lastSeenAt"] is not None and now["projects"] == 0
    assert (await offered())["lastSeenAt"] == now["lastSeenAt"]
    async with sessionmaker() as db:
        row = await db.scalar(select(CatalogEntry).where(CatalogEntry.id == uuid.UUID(entry["id"])))
        assert row is not None and row.updated_at == row.created_at

    # Choosing it added it to no project; an admin's registration does, and it counts.
    published = await bench.admin.post(
        f"{bench.url}/manifests", json=publication(bench.ring.setup, captions_manifest(4, None))
    )
    assert published.status_code == 201, published.text
    listed = (await bench.admin.get(f"{bench.url}/processors")).json()
    assert "captions" not in [p["processor"] for p in listed]
    await bench.register("captions", TRANSCRIBE, keys=keys)
    assert (await setting(superadmin))["processor"]["projects"] == 1


def test_the_migration_drops_the_stored_endpoint(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    module = importlib.import_module("ygg_api.migrations.versions.0085_dictation_processor")
    engine = create_engine(make_url(settings.database_url).set(drivername="postgresql+psycopg"))
    try:
        with engine.connect() as connection, connection.begin() as transaction:
            monkeypatch.setattr(module, "op", Operations(MigrationContext.configure(connection)))
            module.downgrade()
            connection.execute(
                text(
                    "INSERT INTO instance_settings (name, value, secret) VALUES "
                    "('speech-to-text', '{\"baseUrl\": \"http://whisper:8000/v1\"}', 'sealed'), "
                    "('llm', '{\"provider\": null}', NULL)"
                )
            )
            module.upgrade()
            left = connection.execute(text("SELECT name FROM instance_settings")).scalars().all()
            assert left == ["llm"]
            transaction.rollback()
    finally:
        engine.dispose()
