"""Jobs that wait while the member who asked for them starts over or leaves. In an open project the
server signs their statement again, so the processor still takes them (YGG1 1.14 §6.3); in an
end-to-end encrypted one it cannot, and the processor refuses them as before."""

import base64
import uuid
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack
from typing import Any

import pytest
from conftest import ClientFactory
from signing import Identity
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401
from test_data import Data, data  # noqa: F401
from test_pipelines import open_data  # noqa: F401
from test_processors import Bench, bench, superadmin_of  # noqa: F401

from ygg_api.projects import log
from ygg_api.projects.models import Project
from yggdrasil_processor.crypto import (
    Ygg1Error,
    decode_job_statement,
    decode_record,
    verify_job_statement,
)


@pytest.fixture
async def open_bench(
    open_data: Data,  # noqa: F811
    make_client: ClientFactory,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> AsyncIterator[Bench]:
    await superadmin_of(sessionmaker, open_data.admin)
    second = open_data.second_admin
    async with AsyncExitStack() as stack:
        open_lab = Lab(open_data, second, second, second, second)
        yield Bench(open_lab, make_client, sessionmaker, stack)


async def waiting(bench: Bench) -> tuple[Any, str]:  # noqa: F811
    """A processor and a job the second admin queued for it."""
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    second = bench.lab.data.second_admin
    body = bench.job(proc, [series], [series, *assets], signer=second)
    created = await bench.create(body, second.http)
    assert created.status_code == 201, created.text
    return proc, created.json()["id"]


async def signer_of(bench: Bench, lease: dict[str, Any]) -> str:  # noqa: F811
    """Who signed the lease's statement, verified as the processor does on its own replay."""
    statement = base64.b64decode(lease["statement"]["statement"])
    s = decode_job_statement(statement)
    verified = verify_job_statement(
        await bench.ring.state(),
        statement,
        base64.b64decode(lease["statement"]["signature"]),
        job_id=lease["job"],
        processor_id=s.processor_id,
        targets=s.targets,
        parameters=s.parameters,
        grants=s.grants,
    )
    return verified.signer


@pytest.mark.parametrize("change", ["nothing", "started-over", "left"])
async def test_a_queued_job_outlives_its_member_in_an_open_project(
    open_bench: Bench, change: str
) -> None:
    ring, second = open_bench.ring, open_bench.lab.data.second_admin
    proc, job = await waiting(open_bench)
    if change == "started-over":
        keys = Identity()
        record = ring.sign(
            "member-key",
            userId=str(second.id),
            invitationId=None,
            x25519=keys.x25519,
            ed25519=keys.ed25519,
        )
        await append(open_bench, record)
    elif change == "left":
        record = ring.sign("removal", subjectId=str(second.id))
        removed = await ring.admin.post(f"{ring.url}/removals", json={"record": record})
        assert removed.status_code == 200, removed.text

    lease = await proc.claim()
    assert lease is not None and lease["job"] == job
    # Its own signature while it verifies; the server's once it does not.
    expected = str(second.id) if change == "nothing" else str(ring.setup.id)
    assert await signer_of(open_bench, lease) == expected
    # Who asked for it stays on record.
    row = (await open_bench.admin.get(f"{open_bench.url}/jobs/{job}")).json()
    assert row["createdBy"] == str(second.id)


async def append(bench: Bench, signed: dict[str, Any]) -> None:  # noqa: F811
    """Appends a record to the log as the routes do, without what they do besides."""
    body = log.SignedRecord.model_validate(signed)
    async with bench.sessionmaker() as db:
        project = await db.get_one(Project, bench.ring.setup.id)
        await log.append(db, project, body, decode_record(body.record))
        await db.commit()


async def test_an_end_to_end_project_keeps_refusing_it(
    bench: Bench,  # noqa: F811
) -> None:
    ring, second = bench.ring, bench.lab.data.second_admin
    proc, _ = await waiting(bench)
    record = ring.sign("removal", subjectId=str(second.id))
    del ring.recipients[uuid.UUID(str(second.id))]
    removed = await ring.admin.post(
        f"{ring.url}/removals", json={"record": record, "rotation": ring.rotation()}
    )
    assert removed.status_code == 200, removed.text
    lease = await proc.claim()
    assert lease is not None
    with pytest.raises(Ygg1Error):
        await signer_of(bench, lease)
