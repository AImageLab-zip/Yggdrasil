"""Manifest versions: schema and rule validation, signed records, exact bytes."""

import copy
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
from conftest import NewProject, ProjectSetup
from signing import Identity
from test_projects import problem_type

from ygg_api import contracts
from ygg_api.projects.manifests import rule_problems, schema_problems

REPOSITORY = Path(__file__).resolve().parents[3]
SPECS = REPOSITORY / "specs"
BRAIN = json.loads((SPECS / "templates/brain-tumour-mri.json").read_text(encoding="utf-8"))
# The spec §11 excerpt is schema-valid but names `ygg.mri@1`, which no built-in plugin provides.
SPEC_EXCERPT = SPECS / "fixtures/manifest/v1/valid/spec-11-excerpt.json"
VALID = [
    *sorted(SPECS.glob("templates/*.json")),
    *sorted(p for p in SPECS.glob("fixtures/manifest/v1/valid/*.json") if p != SPEC_EXCERPT),
    REPOSITORY / "scripts/seed/manifest.json",
]


def manifest(version: int = 1, **changes: Any) -> dict[str, Any]:
    document: dict[str, Any] = copy.deepcopy(BRAIN)
    document["manifestVersion"] = version
    document.update(changes)
    return document


def publication(
    setup: ProjectSetup,
    text: str,
    *,
    version: int | None = None,
    digest: bytes | None = None,
    identity: Identity | None = None,
    advance: bool = True,
) -> dict[str, Any]:
    record = setup.log.sign(
        identity or setup.identity,
        setup.admin_id,
        "manifest",
        advance=advance,
        version=version if version is not None else json.loads(text)["manifestVersion"],
        sha256=digest if digest is not None else hashlib.sha256(text.encode()).digest(),
    )
    return {"manifest": text, "record": record}


@pytest.mark.parametrize("path", VALID, ids=[str(p.relative_to(REPOSITORY)) for p in VALID])
def test_rules_accept_the_templates_the_seed_and_valid_fixtures(path: Path) -> None:
    document = json.loads(path.read_text(encoding="utf-8"))
    latest = document["manifestVersion"] - 1
    assert rule_problems(document, latest_version=latest, epoch=2**32 - 1) == []


def test_rules_reject_unknown_builtin_plugins() -> None:
    document = json.loads(SPEC_EXCERPT.read_text(encoding="utf-8"))
    found = {(p.pointer, p.code) for p in rule_problems(document, latest_version=2, epoch=1)}
    assert found == {("/manifest/modalities/0/plugin", "unknown-plugin")}


def test_builtin_descriptors_load_and_name_builtin_types() -> None:
    descriptors = contracts.modality_descriptors()
    assert sorted(descriptors) == [
        "ygg.forms@1",
        "ygg.image2d@1",
        "ygg.mesh@1",
        "ygg.signal@1",
        "ygg.slide@1",
        "ygg.ultrasound@1",
        "ygg.video@1",
        "ygg.volume@1",
    ]
    for descriptor in descriptors.values():
        assert all(contracts.builtin_annotation_type(t) for t in descriptor["annotationTypes"])
    assert not contracts.builtin_annotation_type("ygg.value.number@2")


RULE_FIXTURES = sorted(SPECS.glob("fixtures/manifest-rules/*.json"))


@pytest.mark.parametrize("path", RULE_FIXTURES, ids=[p.name for p in RULE_FIXTURES])
def test_rules_beyond_json_schema(path: Path) -> None:
    """The shared rule fixtures, which specs/tests/rules.test.ts runs against the TS rules."""
    fixture = json.loads(path.read_text(encoding="utf-8"))
    assert path.name.startswith(f"{fixture['rule']}-")
    assert schema_problems(fixture["manifest"]) == []
    # `previous`: the latest published version, for rule 3's withdrawn types.
    previous = fixture.get("previous")
    assert previous is None or schema_problems(previous) == []
    found = {
        (p.pointer.removeprefix("/manifest"), p.code)
        for p in rule_problems(
            fixture["manifest"],
            latest_version=fixture["latestVersion"],
            epoch=fixture["epoch"],
            previous=previous,
        )
    }
    assert found == {(p["pointer"], p["code"]) for p in fixture["problems"]}


async def test_the_first_version_needs_a_site(new_project: NewProject) -> None:
    setup = await new_project(site=False)
    text = json.dumps(manifest(1))
    refused = await setup.admin.post(
        f"{setup.url}/manifests", json=publication(setup, text, advance=False)
    )
    assert (refused.status_code, problem_type(refused)) == (409, "site-required")
    # The refusal appended nothing: the same record goes through once a site exists.
    assert [e["type"] for e in (await setup.admin.get(f"{setup.url}/log")).json()] == ["genesis"]
    assert (await setup.admin.post(f"{setup.url}/sites", json={"name": "Modena"})).is_success
    published = await setup.admin.post(f"{setup.url}/manifests", json=publication(setup, text))
    assert published.status_code == 201, published.text


async def test_a_dry_run_finds_what_publishing_refuses_and_writes_nothing(
    new_project: NewProject,
) -> None:
    setup = await new_project(site=False)
    check = f"{setup.url}/manifests/check"

    async def problems(text: str) -> set[tuple[str, str]]:
        answer = await setup.admin.post(check, json={"manifest": text})
        assert answer.status_code == 200, answer.text
        return {(p["pointer"], p["code"]) for p in answer.json()["problems"]}

    # The first version needs a site, as publishing does.
    assert await problems(json.dumps(manifest(1))) == {("/manifest", "site-required")}
    assert (await setup.admin.post(f"{setup.url}/sites", json={"name": "Modena"})).is_success
    assert await problems(json.dumps(manifest(1))) == set()
    # Duplicate members, which a browser's JSON.parse lets through.
    assert await problems('{"manifestVersion": 1, "manifestVersion": 1}') == {("/manifest", "json")}
    # The schema: a built-in type's config (every built-in type's, since contracts 1.72.0).
    angle = {
        "id": "angle",
        "name": "Angle",
        "type": "ygg.geometry.angle@1",
        "level": "series",
        "modality": "mri",
        "config": {"labels": [], "options": []},
    }
    found = await problems(json.dumps(manifest(1, tasks=[*BRAIN["tasks"], angle])))
    assert ("/manifest/tasks/2/config", "additionalProperties") in found
    # The rules, against the latest version.
    assert await problems(json.dumps(manifest(2))) == {("/manifest/manifestVersion", "version")}
    # Nothing was written: no log record, no version.
    assert [e["type"] for e in (await setup.admin.get(f"{setup.url}/log")).json()] == ["genesis"]
    assert (await setup.admin.get(f"{setup.url}/manifests")).json() == []


async def test_publish_versions_with_exact_bytes(new_project: NewProject) -> None:
    setup = await new_project()
    # Odd whitespace and non-ASCII text survive byte for byte.
    text = json.dumps(
        manifest(1, settings={"ethicsReference": "Comitato Etico — 2026/42"}), indent=3
    )
    text += "\n"
    published = await setup.admin.post(f"{setup.url}/manifests", json=publication(setup, text))
    assert published.status_code == 201, published.text
    info = published.json()
    assert info["version"] == 1 and info["logSeq"] == 2
    assert info["sha256"] == hashlib.sha256(text.encode()).hexdigest()
    assert info["signer"] == str(setup.admin_id)

    stored = (await setup.admin.get(f"{setup.url}/manifests/1")).json()
    assert stored["manifest"] == text
    assert (await setup.admin.get(f"{setup.url}/manifests/2")).status_code == 404
    assert (await setup.admin.get(setup.url)).json()["manifestVersion"] == 1

    second = json.dumps(manifest(2), separators=(",", ":"))
    assert (
        await setup.admin.post(f"{setup.url}/manifests", json=publication(setup, second))
    ).status_code == 201
    listed = (await setup.admin.get(f"{setup.url}/manifests")).json()
    assert [(m["version"], m["logSeq"]) for m in listed] == [(1, 2), (2, 3)]
    log = (await setup.admin.get(f"{setup.url}/log")).json()
    assert [entry["type"] for entry in log] == ["genesis", "manifest", "manifest"]
    assert [e["type"] for e in (await setup.admin.get(f"{setup.url}/log?after=2")).json()] == [
        "manifest"
    ]
    actions = [e["action"] for e in (await setup.admin.get(f"{setup.url}/audit")).json()]
    assert actions[-2:] == ["manifest.publish", "manifest.publish"]


async def test_schema_errors_carry_pointers_and_schema_paths(new_project: NewProject) -> None:
    setup = await new_project()
    document = manifest()
    del document["tasks"][0]["modality"]
    document["tasks"][1]["readers"] = 0
    response = await setup.admin.post(
        f"{setup.url}/manifests", json=publication(setup, json.dumps(document), advance=False)
    )
    assert response.status_code == 422 and problem_type(response) == "manifest-invalid"
    errors = {(e["pointer"], e["code"]): e["schemaPath"] for e in response.json()["errors"]}
    assert errors == {
        ("/manifest/tasks/0", "required"): "/properties/tasks/items/allOf/0/then/required",
        ("/manifest/tasks/1/readers", "minimum"): (
            "/properties/tasks/items/properties/readers/minimum"
        ),
    }
    # Nothing was appended.
    assert len((await setup.admin.get(f"{setup.url}/log")).json()) == 1


@pytest.mark.parametrize(
    "text",
    ['{"manifestVersion": 1, "manifestVersion": 1}', '{"manifestVersion": NaN}', "{]", "[1,"],
)
async def test_rejects_text_that_is_not_plain_json(new_project: NewProject, text: str) -> None:
    setup = await new_project()
    response = await setup.admin.post(
        f"{setup.url}/manifests", json=publication(setup, text, version=1, advance=False)
    )
    assert response.status_code == 422
    assert [(e["pointer"], e["code"]) for e in response.json()["errors"]] == [("/manifest", "json")]


async def test_rule_errors_are_problems(new_project: NewProject) -> None:
    setup = await new_project()
    document = manifest(1)
    document["tasks"][1]["id"] = "tumor-seg"
    text = json.dumps(document)
    url = f"{setup.url}/manifests"
    response = await setup.admin.post(url, json=publication(setup, text, advance=False))
    assert response.status_code == 422
    assert response.json()["errors"] == [
        {
            "pointer": "/manifest/tasks/1/id",
            "detail": "Duplicate task ID 'tumor-seg'.",
            "code": "duplicate-id",
        }
    ]
    # The refused record was not kept: the same seq is free for the next attempt.
    document["tasks"][1]["id"] = "grade"
    retry = publication(setup, json.dumps(document))
    assert (await setup.admin.post(url, json=retry)).status_code == 201


async def test_records_must_match_the_manifest(new_project: NewProject) -> None:
    setup = await new_project()
    text = json.dumps(manifest(1))
    url = f"{setup.url}/manifests"

    async def refused(body: dict[str, Any]) -> str:
        response = await setup.admin.post(url, json=body)
        assert response.status_code in (409, 422), response.text
        return problem_type(response)

    assert await refused(publication(setup, text, version=2, advance=False)) == "record-rejected"
    wrong_hash = publication(setup, text, digest=bytes(32), advance=False)
    assert await refused(wrong_hash) == "record-rejected"
    # Signed with a key that is not the admin's: the log refuses it.
    forged = publication(setup, text, identity=Identity(), advance=False)
    assert await refused(forged) == "record-signature"
    # Another signer field than the caller.
    other = publication(setup, text, advance=False)
    other["record"]["signer"] = "01900000-0000-7000-8000-000000000000"
    assert await refused(other) == "record-rejected"
    not_manifest = setup.log.sign(
        setup.identity, setup.admin_id, "epoch", advance=False, epoch=1, publicKey=bytes(32)
    )
    assert await refused({"manifest": text, "record": not_manifest}) == "record-rejected"

    # A record that does not continue the head is a conflict.
    stale = publication(setup, text, advance=False)
    assert (await setup.admin.post(url, json=publication(setup, text))).status_code == 201
    response = await setup.admin.post(url, json=stale)
    assert response.status_code == 409 and problem_type(response) == "log-conflict"


async def test_manifest_needs_a_genesis(new_project: NewProject) -> None:
    setup = await new_project(genesis=False)
    response = await setup.admin.post(
        f"{setup.url}/manifests", json=publication(setup, json.dumps(manifest(1)))
    )
    assert response.status_code == 422 and problem_type(response) == "record-rejected"
