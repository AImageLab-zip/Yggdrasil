"""What the server starts by itself in open projects, and what it never does: data that arrived
before `projects.automatic_since` waits for a member (migration 0084), and a job worker without
the projects' key says so instead of starting nothing in silence."""

import copy
import json
import logging
import re
import uuid
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx2
import psycopg
import pytest
from conftest import ClientFactory
from fastapi import FastAPI
from psycopg import sql
from pydantic import SecretStr
from sqlalchemy import select, update
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401
from test_data import Data, data, meta  # noqa: F401
from test_derived_series import derive
from test_manifests import publication
from test_pipelines import open_data, publish_pipeline  # noqa: F401
from test_processors import THRESHOLD, Bench, Proc, bench, superadmin_of  # noqa: F401
from test_stacked_processors import STACKED, optional
from test_stacked_processors import manifest as stacked_manifest

from ygg_api import migrations
from ygg_api.auth.sessions import get_app_settings
from ygg_api.data.models import Series
from ygg_api.instance import project_keys
from ygg_api.instance.models import JobWorker
from ygg_api.processors import autorun, inputs
from ygg_api.processors.models import Job, JobTrigger
from ygg_api.projects.models import Project
from ygg_api.settings import Settings

OTHER_KEY = SecretStr("7" * 64)


@pytest.fixture
async def open_bench(
    open_data: Data,  # noqa: F811
    make_client: ClientFactory,
    sessionmaker: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[Bench]:
    """A bench on an open project whose `threshold` runs on upload and whose `stacked` waits for
    submitted findings. Its second admin annotates."""
    monkeypatch.setattr(autorun, "SETTLE", timedelta(0))
    monkeypatch.setattr(autorun, "_reported", frozenset())
    await superadmin_of(sessionmaker, open_data.admin)
    document = copy.deepcopy(stacked_manifest())
    document["manifestVersion"] = 2
    document["processors"][0]["trigger"] = "on-upload"
    published = await open_data.admin.post(
        f"{open_data.url}/manifests",
        json=publication(open_data.ring.setup, json.dumps(document)),
    )
    assert published.status_code == 201, published.text
    second = open_data.second_admin
    async with AsyncExitStack() as stack:
        yield Bench(
            Lab(open_data, second, second, second, second), make_client, sessionmaker, stack
        )


async def finding(bench: Bench, series: str) -> dict[str, Any]:  # noqa: F811
    draft = await bench.lab.annotate(bench.admin, "finding", "series", series, version=2)
    response = await bench.lab.status(bench.admin, draft, "submitted")
    assert response.status_code == 200, response.text
    result: dict[str, Any] = response.json()
    return result


async def goes_live(bench: Bench) -> None:  # noqa: F811
    """What migration 0084 does to a project that exists: from now on."""
    async with bench.sessionmaker() as db:
        await db.execute(
            update(Project)
            .where(Project.id == bench.ring.setup.id)
            .values(automatic_since=datetime.now(UTC))
        )
        await db.commit()


async def server_pass(bench: Bench, settings: Settings) -> set[tuple[str, str]]:  # noqa: F811
    """One pass of the server; every automatic job there is now, as (processor, target)."""
    async with bench.sessionmaker() as db:
        project = await db.get_one(Project, bench.ring.setup.id)
        await autorun.run_project(db, settings, project)
        await db.commit()
        rows = await db.scalars(select(Job).where(Job.trigger == JobTrigger.ON_UPLOAD))
        return {(str(job.processor_id), str(job.trigger_target_id)) for job in rows}


# --- No backlog -------------------------------------------------------------------------------


async def test_nothing_uploaded_before_the_release_starts_by_itself(
    open_bench: Bench, settings: Settings
) -> None:
    threshold = await open_bench.register()
    stacked = await open_bench.register("stacked", STACKED)
    old, old_assets = await open_bench.series_with_assets(1)
    annotated, _ = await open_bench.series_with_assets(1)
    await finding(open_bench, annotated)
    await goes_live(open_bench)

    assert await server_pass(open_bench, settings) == set()
    # Not later either: not once the older series gets the annotation the stacked one waits for.
    await finding(open_bench, old)
    assert await server_pass(open_bench, settings) == set()

    # What is uploaded from now on starts, with nobody's browser open.
    new, _ = await open_bench.series_with_assets(1)
    assert await server_pass(open_bench, settings) == {(threshold.id, new)}
    await finding(open_bench, new)
    expected = {(threshold.id, new), (stacked.id, new)}
    assert await server_pass(open_bench, settings) == expected

    # "Run on every series" does the older ones: a member's manual job.
    manual = await open_bench.create(open_bench.job(threshold, [old], [old, *old_assets]))
    assert manual.status_code == 201, manual.text
    assert manual.json()["trigger"] == "manual"
    assert await server_pass(open_bench, settings) == expected


async def test_a_processor_whose_inputs_are_optional_starts_on_new_data(
    open_bench: Bench, settings: Settings
) -> None:
    reads = await open_bench.register("stacked", optional())
    new, _ = await open_bench.series_with_assets(1)
    assert await server_pass(open_bench, settings) == {(reads.id, new)}
    # Once: an annotation that comes later does not start it again.
    await finding(open_bench, new)
    assert await server_pass(open_bench, settings) == {(reads.id, new)}


@pytest.mark.parametrize("level", ["study", "patient"])
async def test_a_study_or_patient_starts_once_it_gets_a_new_series(
    open_bench: Bench, settings: Settings, level: str
) -> None:
    descriptor = {**STACKED, "inputs": {**STACKED["inputs"], "level": level}}
    proc = await open_bench.register("stacked", descriptor)
    tree = await open_bench.lab.tree()
    await open_bench.lab.asset(tree.series[0])
    await finding(open_bench, tree.series[0])
    await goes_live(open_bench)
    assert await server_pass(open_bench, settings) == set()

    later = await open_bench.lab.data.post(
        "/series",
        {
            "id": str(uuid.uuid7()),
            "studyId": tree.studies[0],
            "modality": "ct",
            "plugin": "ygg.volume@1",
            "encMeta": meta(),
        },
    )
    await open_bench.lab.asset(later["id"])
    target = tree.studies[0] if level == "study" else tree.patient
    assert await server_pass(open_bench, settings) == {(proc.id, target)}


async def test_a_step_starts_only_on_the_modality_entry_of_the_task_it_writes(
    open_bench: Bench, settings: Settings
) -> None:
    """`ct` and `mri` share a plugin; `threshold` writes the `ct` task `mask`."""
    threshold = await open_bench.register()
    scan = (await open_bench.lab.tree()).series[0]
    other = (await open_bench.lab.tree(modality="mri")).series[0]
    for series in (scan, other):
        await open_bench.lab.asset(series)
    assert await server_pass(open_bench, settings) == {(threshold.id, scan)}

    # Bound to no task, it takes every series of the plugin.
    [step, *rest] = copy.deepcopy(stacked_manifest()["processors"])
    unbound = {k: v for k, v in step.items() if k != "outputs"} | {"trigger": "on-upload"}
    published = await publish_pipeline(open_bench.ring, 1, [unbound, *rest])
    assert published.status_code == 201, published.text
    expected = {(threshold.id, scan), (threshold.id, other)}
    assert await server_pass(open_bench, settings) == expected


async def test_a_study_starts_with_a_series_of_the_tasks_modality_entry(
    open_bench: Bench, settings: Settings
) -> None:
    descriptor = {**THRESHOLD, "inputs": {**THRESHOLD["inputs"], "level": "study"}}
    threshold = await open_bench.register("threshold", descriptor)
    scan, other = await open_bench.lab.tree(), await open_bench.lab.tree(modality="mri")
    for tree in (scan, other):
        await open_bench.lab.asset(tree.series[0])
    assert await server_pass(open_bench, settings) == {(threshold.id, scan.studies[0])}


async def test_a_processor_added_or_switched_to_automatic_later_starts_as_documented(
    open_bench: Bench, settings: Settings
) -> None:
    """Architecture §12: an automatic processor takes new series created after its registration,
    whenever its step was switched to run on upload; a stacked one each target with its inputs."""
    await goes_live(open_bench)
    before, _ = await open_bench.series_with_assets(1)
    await finding(open_bench, before)
    steps = copy.deepcopy(stacked_manifest()["processors"])
    steps[0]["trigger"] = "manual"
    published = await publish_pipeline(open_bench.ring, 1, steps)
    assert published.status_code == 201, published.text
    threshold = await open_bench.register()
    stacked = await open_bench.register("stacked", STACKED)
    after, _ = await open_bench.series_with_assets(1)
    assert await server_pass(open_bench, settings) == {(stacked.id, before)}

    automatic = [{**steps[0], "trigger": "on-upload"}, *steps[1:]]
    published = await publish_pipeline(open_bench.ring, 2, automatic)
    assert published.status_code == 201, published.text
    assert await server_pass(open_bench, settings) == {
        (stacked.id, before),
        (threshold.id, after),
    }


async def test_a_series_derived_by_an_older_job_is_not_new(
    bench: Bench,  # noqa: F811
) -> None:
    _, run, _, derived = await derive(bench)
    async with bench.sessionmaker() as db:
        moment = (await db.get_one(Job, uuid.UUID(run.job))).created_at

        async def arrived(since: datetime) -> bool:
            found = await db.scalars(select(Series.id).where(inputs.arrived_since(since)))
            return uuid.UUID(derived) in set(found)

        assert await arrived(moment)
        # The job was already there; the series it wrote came after.
        assert not await arrived(moment + timedelta(microseconds=1))


def test_the_migration_starts_existing_projects_from_its_own_moment(settings: Settings) -> None:
    name = f"ygg_test_{uuid.uuid4().hex[:12]}"
    url = make_url(settings.database_url).set(database=name).render_as_string(hide_password=False)
    with psycopg.connect(settings.database_url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    try:
        migrations.upgrade(url, "0083")
        user, project = uuid.uuid7(), uuid.uuid7()
        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute(
                "INSERT INTO users (id, email, status, is_superadmin, key_generation)"
                " VALUES (%s, 'a@example.org', 'active', false, 0)",
                (user,),
            )
            conn.execute(
                "INSERT INTO projects (id, slug, title, summary, status, quota_storage_bytes,"
                " quota_members, quota_processors, epoch, creator_id, created_at)"
                " VALUES (%s, 'old', 'Old', '', 'shell', 1, 1, 1, 0, %s,"
                " now() - interval '1 year')",
                (project, user),
            )
            before = conn.execute("SELECT clock_timestamp()").fetchone()
        migrations.upgrade(url)
        with psycopg.connect(url) as conn:
            stored = conn.execute("SELECT automatic_since FROM projects").fetchone()
        assert before is not None and stored is not None and stored[0] >= before[0]
    finally:
        with psycopg.connect(settings.database_url, autocommit=True) as conn:
            conn.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


# --- A worker without the key says so ----------------------------------------------------------


@pytest.mark.parametrize("held", [None, OTHER_KEY], ids=["no-key", "another-key"])
async def test_a_worker_without_the_key_logs_it_once(
    open_bench: Bench,
    settings: Settings,
    caplog: pytest.LogCaptureFixture,
    held: SecretStr | None,
) -> None:
    await open_bench.register()
    project_id = open_bench.ring.setup.id
    lacking = settings.model_copy(update={"open_projects_key": held})
    caplog.set_level(logging.INFO, logger=autorun.__name__)
    async with open_bench.sessionmaker() as db:
        for _ in range(3):
            assert await autorun._without_key(db, lacking) == {project_id}
        [line] = [r for r in caplog.records if r.name == autorun.__name__]
        assert line.levelno == logging.ERROR
        assert "YGG_OPEN_PROJECTS_KEY" in line.getMessage()
        assert line.__dict__["projects"] == [str(project_id)]
        assert await autorun._without_key(db, settings) == frozenset()


async def test_health_says_who_lacks_the_key(
    app: FastAPI,
    open_data: Data,  # noqa: F811
    superadmin: httpx2.AsyncClient,
    settings: Settings,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    async def keys(api: Settings, worker: Settings) -> dict[str, Any]:
        async with sessionmaker() as db:
            await project_keys.announce(db, worker)
        app.dependency_overrides[get_app_settings] = lambda: api
        try:
            response = await superadmin.get("/v1/admin/health")
        finally:
            app.dependency_overrides.pop(get_app_settings)
        assert response.status_code == 200, response.text
        found: dict[str, Any] = response.json()["projectKeys"]
        return found

    none = settings.model_copy(update={"open_projects_key": None})
    other = settings.model_copy(update={"open_projects_key": OTHER_KEY})
    assert await keys(settings, settings) == {
        "status": "ok",
        "api": "ok",
        "worker": "ok",
        "projects": 0,
    }
    # Production until this release: the API holds it, the worker does not.
    lacking = {"status": "missing", "api": "ok", "worker": "missing", "projects": 1}
    assert await keys(settings, none) == lacking
    assert await keys(settings, other) == lacking
    assert await keys(none, settings) == {
        "status": "missing",
        "api": "missing",
        "worker": "missing",
        "projects": 1,
    }
    # Both hold the same key, but not the one the project was opened with.
    assert (await keys(other, other))["api"] == "missing"
    async with sessionmaker() as db:
        assert (await db.scalars(select(JobWorker))).one().escrow_public is not None


async def test_health_needs_no_key_without_open_projects(
    superadmin: httpx2.AsyncClient,
    settings: Settings,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    none = settings.model_copy(update={"open_projects_key": None})
    async with sessionmaker() as db:
        await project_keys.announce(db, none)
        assert (await project_keys.check(db, none)).status == "ok"
        # The first open project would start nothing: said before there is one.
        assert (await project_keys.check(db, settings)).worker == "missing"


def test_compose_gives_the_api_and_the_worker_the_same_secrets() -> None:
    """The worker runs the API's code: what the API needs a secret for, the worker's jobs may
    too. Those only the API uses are named here."""
    compose = (Path(__file__).parents[3] / "deploy" / "compose.yml").read_text(encoding="utf-8")

    def service(name: str) -> str:
        found = re.search(rf"^  {name}:\n(?:    .*\n|\n|  +#.*\n)+", compose, re.MULTILINE)
        assert found is not None
        return found[0]

    def secrets(block: str) -> set[str]:
        found = re.search(r"^    secrets:\s*\[([^\]]*)\]", block, re.MULTILINE)
        assert found is not None
        return {name.strip() for name in found[1].split(",")}

    api, worker = service("api"), service("worker")
    api_only = {"metrics_token", "export_worker_token", "llm_api_key"}
    assert secrets(api) - secrets(worker) == api_only
    for block in (api, worker):
        assert "YGG_OPEN_PROJECTS_KEY_FILE: /run/secrets/open_projects_key\n" in block
