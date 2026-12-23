"""Which derived assets the sweeps take for orphans, and how the database looks for them: the
rule is `annotations.referenced`, read as one set instead of one search per asset."""

import json
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import Select, exists, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotation_sessions import _start
from test_annotations import Lab, lab  # noqa: F401
from test_data import (
    _bucket_configured,  # noqa: F401 (a session fixture)
    data,  # noqa: F401 (a fixture)
)
from test_processor_outputs import claimed, series_target
from test_processors import VERSION, Bench, bench  # noqa: F401

from ygg_api.annotations.models import Annotation
from ygg_api.annotations.service import named_assets, referenced, referenced_assets
from ygg_api.data.models import Asset
from ygg_api.instance import purge

CLONES = 300


async def test_the_sweep_takes_exactly_the_unreferenced(
    bench: Bench,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    lab = bench.lab  # noqa: F811
    http = lab.annotator.http
    assets: dict[str, str] = {}

    async def mask(name: str, **extra: Any) -> dict[str, Any]:
        """An annotation, on a series of its own, naming the new asset ``name``."""
        series = (await lab.tree()).series[0]
        assets[name] = await lab.asset(series, role="derived", http=http)
        return await lab.annotate(
            http, "mask", "series", series, version=VERSION, assets=[assets[name]], **extra
        )

    async def delete(annotation: dict[str, Any], **params: str) -> None:
        gone = await http.delete(f"{lab.url}/annotations/{annotation['id']}", params=params)
        assert gone.status_code == 204, gone.text

    await mask("current")
    revised = await lab.revise(http, await mask("old revision"), assets=[])
    assert revised.status_code == 201, revised.text
    await delete(await mask("deleted"))
    archived = await mask("archived")
    session = await _start(lab, http)
    await delete(await mask("restorable"), session=session)
    series = (await lab.tree()).series[0]
    assets["unreferenced"] = await lab.asset(series, role="derived", http=http)
    assets["recent"] = await lab.asset(series, role="derived", http=http)
    assets["source"] = await lab.asset(series)

    proc = await bench.register()
    run = await claimed(bench, proc, series, [series, assets["source"]])
    assets["job running"] = await run.upload(series_target(series))

    async with sessionmaker() as db:
        await db.execute(
            update(Asset)
            .where(Asset.id.in_([uuid.UUID(assets[name]) for name in assets if name != "recent"]))
            .values(created_at=datetime.now(UTC) - timedelta(days=2))
        )
        await db.execute(
            update(Annotation)
            .where(Annotation.id == uuid.UUID(archived["id"]))
            .values(deleted_at=datetime.now(UTC), archived_at=datetime.now(UTC), archived_version=1)
        )
        await db.commit()

    names = {uuid.UUID(asset_id): name for name, asset_id in assets.items()}

    async def found() -> set[str]:
        async with sessionmaker() as db:
            rows = (await db.execute(purge.orphans(datetime.now(UTC)))).all()
            # The set the sweep reads says of every asset what the rule for one says.
            one_by_one = set(await db.scalars(select(Asset.id).where(referenced(Asset.id))))
            named = referenced_assets()
            at_once = set(
                await db.scalars(select(Asset.id).where(exists().where(named.c.id == Asset.id)))
            )
        assert at_once == one_by_one
        return {names[row[0]] for row in rows}

    assert await found() == {"deleted", "unreferenced"}
    await run.proc.post(f"/jobs/{run.job}:complete", {"lease": run.lease["lease"]})
    assert await found() == {"deleted", "unreferenced", "job running"}

    async with sessionmaker() as db:
        assert await purge.tombstone_orphans(db) == 3
        gone = set(await db.scalars(select(Asset.id).where(Asset.deleted_at.is_not(None))))
    assert {names[asset_id] for asset_id in gone} == {"deleted", "unreferenced", "job running"}


def _nodes(plan: dict[str, Any]) -> Iterator[dict[str, Any]]:
    yield plan
    for child in plan.get("Plans", []):
        yield from _nodes(child)


async def test_the_sweeps_read_the_revisions_once(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    """The search ran once per derived asset, over every revision's array: ten minutes on a real
    database, while the emails waited."""
    series = (await lab.tree()).series[0]
    asset = await lab.asset(series, role="derived", http=lab.annotator.http)
    mask = await lab.annotate(lab.annotator.http, "mask", "series", series, assets=[asset])
    async with sessionmaker() as db:
        # Many assets, half of them each named by a revision of its own.
        await db.execute(
            text(
                "INSERT INTO assets SELECT (jsonb_populate_record(a, jsonb_build_object("
                " 'id', md5(n::text)::uuid, 'object_key', 'clone/' || n,"
                " 'created_at', now() - interval '2 days'))).*"
                " FROM assets a, generate_series(1, :n) n WHERE a.id = :id"
            ),
            {"n": CLONES, "id": asset},
        )
        await db.execute(
            text(
                "INSERT INTO annotation_revisions SELECT (jsonb_populate_record(r,"
                " jsonb_build_object('revision', n + 1,"
                "  'assets', jsonb_build_array(md5(n::text)::uuid)))).*"
                " FROM annotation_revisions r, generate_series(1, :n / 2) n"
                " WHERE r.annotation_id = :id AND r.revision = 1"
            ),
            {"n": CLONES, "id": mask["id"]},
        )
        await db.commit()
        for table in ("assets", "annotations", "annotation_revisions"):
            await db.execute(text(f"ANALYZE {table}"))
        await db.commit()

        moment = datetime.now(UTC)
        candidates = [row[0] for row in (await db.execute(purge.orphans(moment))).all()]
        assert len(candidates) == CLONES / 2
        named = named_assets()
        queries: dict[str, Select[*tuple[Any, ...]]] = {
            "sweep": purge.orphans(moment),
            "check under the lock": purge.orphans(moment, candidates),
            "retention": select(Asset.id).where(~exists().where(named.c.id == Asset.id)),
        }
        for name, query in queries.items():
            connection = await db.connection()
            sql = query.compile(
                dialect=connection.dialect, compile_kwargs={"render_postcompile": True}
            )
            explained = await connection.exec_driver_sql(
                f"EXPLAIN (ANALYZE, FORMAT JSON) {sql}", dict(sql.params)
            )
            plan = explained.scalar_one()
            root = (json.loads(plan) if isinstance(plan, str) else plan)[0]["Plan"]
            reads = [
                node["Actual Loops"]
                for node in _nodes(root)
                if node.get("Relation Name") == "annotation_revisions"
            ]
            assert reads == [1], name
            assert "@>" not in json.dumps(root), name
