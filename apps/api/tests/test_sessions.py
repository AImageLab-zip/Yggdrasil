"""Interactive sessions (`specs/processor/api-v1.md` §6): session jobs, the member's and
the processor's WebSockets, the relay between them, how sessions end, and their expiry.

The sockets are driven in-process through the ASGI WebSocket protocol (``Socket``): the relay
runs over PostgreSQL's ``LISTEN``/``NOTIFY``, as between the API's worker processes.
"""

import asyncio
import json
import os
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
import pytest
from asgi_ws import Socket, member_headers
from fastapi import FastAPI
from signing import Identity
from sqlalchemy import select, update
from test_annotations import TASKS, Lab, lab, member  # noqa: F401
from test_data import data  # noqa: F401
from test_manifests import publication
from test_processors import (  # noqa: F401
    PROCESSORS,
    THRESHOLD,
    Bench,
    Proc,
    bench,
    processors_manifest,
    signed_claim,
    valid,
)
from test_projects import problem_type

from ygg_api import contracts
from ygg_api.app import create_app
from ygg_api.processors import sessions
from ygg_api.processors.expiry import cancel_idle_sessions
from ygg_api.processors.models import Job, Processor
from ygg_api.projects.models import Project, ProjectStatus
from ygg_api.settings import Settings

INTERACTIVE: dict[str, Any] = {
    **THRESHOLD,
    "id": "org.example.grow",
    "name": "Region grow",
    "triggers": ["interactive"],
    "interaction": {"mode": "segment", "prompts": ["point", "negative-point"]},
}
WITH_SESSIONS = [
    *PROCESSORS,
    {
        "id": "grow",
        "trigger": "interactive",
        "access": "per-job",
        "outputs": [{"output": "mask", "task": "mask"}],
    },
]


@pytest.fixture(autouse=True)
def fast_checks(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sessions, "POLL_SECONDS", 0.2)


@pytest.fixture
async def interactive(bench: Bench) -> AsyncIterator[tuple[Bench, Proc]]:  # noqa: F811
    published = await bench.admin.post(
        f"{bench.url}/manifests",
        json=publication(bench.ring.setup, processors_manifest(4, WITH_SESSIONS)),
    )
    assert published.status_code == 201, published.text
    yield bench, await bench.register("grow", INTERACTIVE)


@asynccontextmanager
async def member_socket(
    app: FastAPI, bed: Bench, job_id: str, http: httpx2.AsyncClient | None = None, **kw: Any
) -> AsyncIterator[Socket]:
    url = f"{bed.url}/jobs/{job_id}/session"
    async with Socket(app, url, member_headers(http or bed.admin, **kw)) as socket:
        yield socket


@asynccontextmanager
async def processor_socket(
    app: FastAPI, proc: Proc, job_id: str, lease: str, token: str | None = None
) -> AsyncIterator[Socket]:
    url = f"{proc.url}/jobs/{job_id}/session?lease={lease}"
    async with Socket(app, url, proc.headers(token)) as socket:
        yield socket


async def session_job(bed: Bench, proc: Proc) -> tuple[str, dict[str, Any]]:
    series, assets = await bed.series_with_assets(1)
    body = {**bed.job(proc, [series], [series, *assets]), "session": True}
    created = await bed.create(bed.signed(body))
    assert created.status_code == 201, created.text
    assert created.json()["session"] is True
    return str(created.json()["id"]), body


async def claim_session(proc: Proc) -> dict[str, Any]:
    response = await proc.post("/jobs:claim", {"wait": 0, "session": True}, payload="claim-request")
    assert response.status_code == 200, response.text
    lease: dict[str, Any] = response.json()
    valid("lease", lease)
    assert lease["session"] is True
    return lease


async def job_status(bed: Bench, job_id: str) -> str:
    status: str = (await bed.admin.get(f"{bed.url}/jobs/{job_id}")).json()["status"]
    return status


async def test_a_session_relays_messages_both_ways(
    app: FastAPI, interactive: tuple[Bench, Proc]
) -> None:
    bed, proc = interactive
    job_id, _ = await session_job(bed, proc)
    # A batch claim never takes a session, nor a session claim a batch job.
    assert await proc.claim() is None
    async with member_socket(app, bed, job_id) as client:
        assert await client.event() == {"event": "waiting"}
        lease = await claim_session(proc)
        assert lease["job"] == job_id
        assert (await proc.beat(lease, "running")).status_code == 200
        async with processor_socket(app, proc, job_id, lease["lease"]) as processor:
            assert await client.event() == {"event": "connected"}
            # Frames go as they are, in order, both ways; large ones too (several notifications).
            ready, mask = b"ready", os.urandom(300_000)
            await processor.send(ready)
            await processor.send(mask)
            assert await client.frame() == ready
            assert await client.frame() == mask
            for n in range(3):
                await client.send(f"prompt {n}".encode())
            assert [await processor.frame() for _ in range(3)] == [
                b"prompt 0",
                b"prompt 1",
                b"prompt 2",
            ]
            # A second connection of either side is refused.
            async with member_socket(app, bed, job_id) as again:
                assert (await again.closing())["code"] == 4409
            async with processor_socket(app, proc, job_id, lease["lease"]) as again:
                assert (await again.closing())["code"] == 4409
            # The member leaves: the processor is told, and completes the job.
            await client.close()
            assert await processor.event() == {"event": "ended", "reason": "member-left"}
            assert (await processor.closing())["code"] == 1000
    done = await proc.post(f"/jobs/{job_id}:complete", {"lease": lease["lease"]})
    assert done.status_code == 200 and done.json()["status"] == "succeeded"
    assert done.json()["session"] is True


async def test_sessions_are_checked(
    app: FastAPI, interactive: tuple[Bench, Proc], make_client: Any
) -> None:
    bed, proc = interactive
    threshold = await bed.register()
    series, assets = await bed.series_with_assets(1)
    objects = [series, *assets]

    def body(target: Proc, **change: Any) -> dict[str, Any]:
        return bed.signed({**bed.job(target, [series], objects), **change})

    not_interactive = await bed.create(body(threshold, session=True))
    assert (not_interactive.status_code, problem_type(not_interactive)) == (422, "not-interactive")
    batch = await bed.create(body(proc))
    assert (batch.status_code, problem_type(batch)) == (422, "interactive-only")
    bare = bed.job(proc, [series], objects, parameters=None)
    no_parameters = await bed.create(bed.signed({**bare, "session": True}))
    assert (no_parameters.status_code, problem_type(no_parameters)) == (
        422,
        "parameters-required",
    )

    # A batch job has no session.
    batch_id = await bed.queued(threshold, [series], objects)
    async with member_socket(app, bed, batch_id) as socket:
        assert (await socket.closing())["code"] == 4409

    job_id, _ = await session_job(bed, proc)
    # Only from the web app's origin, signed in, by the job's creator.
    async with member_socket(app, bed, job_id, origin=None) as socket:
        assert (await socket.closing())["code"] == 4403
    async with member_socket(app, bed, job_id, origin="https://evil.example") as socket:
        assert (await socket.closing())["code"] == 4403
    async with make_client() as anonymous, member_socket(app, bed, job_id, anonymous) as socket:
        assert (await socket.closing())["code"] == 4401
    async with member_socket(app, bed, job_id, bed.lab.annotator.http) as socket:
        closed = await socket.closing()
        assert closed["code"] in (4403, 4404)
    async with member_socket(app, bed, str(uuid.uuid7())) as socket:
        assert (await socket.closing())["code"] == 4404

    # The processor needs its token and the current lease.
    lease = await claim_session(proc)
    async with processor_socket(app, proc, job_id, str(uuid.uuid7())) as socket:
        assert (await socket.closing())["code"] == 4409
    wrong = "yggp_" + "x" * 43
    async with processor_socket(app, proc, job_id, lease["lease"], token=wrong) as socket:
        assert (await socket.closing())["code"] == 4401
    async with processor_socket(app, threshold, job_id, lease["lease"]) as socket:
        assert (await socket.closing())["code"] == 4404

    # The member sends nothing before the processor is there: that ends the session, and a
    # session that never reached its processor is cancelled.
    async with member_socket(app, bed, job_id) as client:
        assert await client.event() == {"event": "waiting"}
        await client.send(b"too early")
        assert await client.event() == {"event": "ended", "reason": "protocol"}
        assert (await client.closing())["code"] == 1000
    assert await job_status(bed, job_id) == "cancelled"
    beat = await proc.beat(lease)
    assert beat.json()["status"] == "cancelled"
    async with processor_socket(app, proc, job_id, lease["lease"]) as socket:
        assert (await socket.closing())["code"] == 4409


async def test_how_sessions_end(app: FastAPI, interactive: tuple[Bench, Proc]) -> None:
    bed, proc = interactive

    async def connected() -> tuple[str, dict[str, Any]]:
        job_id, _ = await session_job(bed, proc)
        lease = await claim_session(proc)
        assert (await proc.beat(lease, "running")).status_code == 200
        return job_id, lease

    # Cancelling the job closes both sockets.
    job_id, lease = await connected()
    async with member_socket(app, bed, job_id) as client:
        assert await client.event() == {"event": "waiting"}
        async with processor_socket(app, proc, job_id, lease["lease"]) as processor:
            assert await client.event() == {"event": "connected"}
            cancelled = await bed.admin.post(f"{bed.url}/jobs/{job_id}:cancel")
            assert cancelled.status_code == 200
            assert (await client.event())["event"] == "ended"
            assert (await processor.event())["event"] == "ended"

    # The processor leaves: the member is told.
    job_id, lease = await connected()
    async with member_socket(app, bed, job_id) as client:
        await client.event()
        async with processor_socket(app, proc, job_id, lease["lease"]) as processor:
            assert await client.event() == {"event": "connected"}
            await processor.close()
            assert await client.event() == {"event": "ended", "reason": "processor-left"}

    # Too large a message ends it.
    job_id, lease = await connected()
    async with member_socket(app, bed, job_id) as client:
        await client.event()
        async with processor_socket(app, proc, job_id, lease["lease"]) as processor:
            assert await client.event() == {"event": "connected"}
            await processor.send(bytes(sessions.MAX_MESSAGE_BYTES + 1))
            assert await processor.event() == {"event": "ended", "reason": "too-large"}
            assert await client.event() == {"event": "ended", "reason": "too-large"}

    # Signing out ends it at the next check; so does idling.
    job_id, lease = await connected()
    async with member_socket(app, bed, job_id) as client:
        await client.event()
        async with processor_socket(app, proc, job_id, lease["lease"]) as processor:
            assert await client.event() == {"event": "connected"}
            assert (await bed.admin.post("/v1/auth/logout")).status_code in (200, 204)
            assert await client.event() == {"event": "ended", "reason": "signed-out"}
            assert await processor.event() == {"event": "ended", "reason": "signed-out"}


async def test_idle_sessions_end(
    app: FastAPI, interactive: tuple[Bench, Proc], monkeypatch: pytest.MonkeyPatch
) -> None:
    bed, proc = interactive
    job_id, _ = await session_job(bed, proc)
    lease = await claim_session(proc)
    idle = app.state.settings.model_copy(update={"session_idle_seconds": 1})
    monkeypatch.setattr(app.state, "settings", idle)
    async with member_socket(app, bed, job_id) as client:
        assert await client.event() == {"event": "waiting"}
        async with processor_socket(app, proc, job_id, lease["lease"]) as processor:
            assert await client.event() == {"event": "connected"}
            assert await client.event() == {"event": "ended", "reason": "idle"}
            assert await processor.event() == {"event": "ended", "reason": "idle"}


async def test_a_processor_that_connects_first_waits_for_the_member(
    app: FastAPI, settings: Settings, interactive: tuple[Bench, Proc]
) -> None:
    """The processor connects and says `ready` before the member's socket exists, in another API
    process (another relay, reached over PostgreSQL): the member still gets it, and in order."""
    bed, proc = interactive
    job_id, _ = await session_job(bed, proc)
    lease = await claim_session(proc)
    other = create_app(settings)
    async with (
        other.router.lifespan_context(other),
        processor_socket(app, proc, job_id, lease["lease"]) as processor,
    ):
        await processor.send(b"ready")
        await processor.send(b"more")
        await asyncio.sleep(1)
        async with member_socket(other, bed, job_id) as client:
            assert await client.event() == {"event": "connected"}
            assert await client.frame() == b"ready"
            assert await client.frame() == b"more"
            await client.send(b"prompt")
            assert await processor.frame() == b"prompt"


async def test_ready_waits_until_the_member_listens(
    app: FastAPI, interactive: tuple[Bench, Proc], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The member's row is claimed but its mailbox is not open yet when `ready` comes."""
    bed, proc = interactive
    job_id, _ = await session_job(bed, proc)
    lease = await claim_session(proc)
    hub = app.state.sessions
    opened, claimed, slow = hub.open, asyncio.Event(), asyncio.Event()

    async def held(job: uuid.UUID, side: sessions.Side) -> Any:
        if side == "member":
            claimed.set()
            await slow.wait()
        return await opened(job, side)

    monkeypatch.setattr(hub, "open", held)
    async with member_socket(app, bed, job_id) as client:
        await asyncio.wait_for(claimed.wait(), 5)
        async with processor_socket(app, proc, job_id, lease["lease"]) as processor:
            await processor.send(b"ready")
            await asyncio.sleep(1)
            slow.set()
            assert await client.event() == {"event": "connected"}
            assert await client.frame() == b"ready"


async def test_a_member_who_never_comes_frees_the_processor(
    app: FastAPI, interactive: tuple[Bench, Proc], monkeypatch: pytest.MonkeyPatch
) -> None:
    bed, proc = interactive
    monkeypatch.setattr(sessions, "MEMBER_SECONDS", 0.5)
    job_id, _ = await session_job(bed, proc)
    lease = await claim_session(proc)
    assert (await proc.beat(lease, "running")).status_code == 200
    async with processor_socket(app, proc, job_id, lease["lease"]) as processor:
        await processor.send(b"ready")
        assert await processor.event() == {"event": "ended", "reason": "member-left"}
    done = await proc.post(f"/jobs/{job_id}:complete", {"lease": lease["lease"]})
    assert done.status_code == 200
    async with member_socket(app, bed, job_id) as late:
        assert (await late.closing())["code"] == 4409


async def test_a_quiet_session_gives_way_to_one_that_waits(
    app: FastAPI, interactive: tuple[Bench, Proc], monkeypatch: pytest.MonkeyPatch
) -> None:
    """While the processor serves one session, those that wait are told how many are before them;
    the one served ends once it is quiet, but not while the processor owes it an answer."""
    bed, proc = interactive
    monkeypatch.setattr(sessions, "GIVE_WAY_SECONDS", 1.0)
    first, _ = await session_job(bed, proc)
    lease = await claim_session(proc)
    assert (await proc.beat(lease, "running")).status_code == 200
    async with (
        member_socket(app, bed, first) as client,
        processor_socket(app, proc, first, lease["lease"]) as processor,
    ):
        assert (await client.event())["event"] in ("waiting", "connected")
        await processor.send(b"ready")
        while await client.receive() != b"ready":
            pass
        # Nobody waits: a quiet session stays.
        await asyncio.sleep(1.5)
        await client.send(b"prompt")
        assert await processor.frame() == b"prompt"
        second, _ = await session_job(bed, proc)
        third, _ = await session_job(bed, proc)
        async with (
            member_socket(app, bed, second) as next_one,
            member_socket(app, bed, third) as last,
        ):
            assert await next_one.event() == {"event": "waiting"}
            assert await next_one.event() == {"event": "busy", "ahead": 0}
            assert await last.event() == {"event": "waiting"}
            assert await last.event() == {"event": "busy", "ahead": 1}
            # The answer is still to come: the session stays, however long it takes.
            await asyncio.sleep(1.5)
            assert await job_status(bed, first) == "running"
            assert client.from_app.empty()
            await processor.send(b"mask")
            assert await client.frame() == b"mask"
            assert await client.event() == {"event": "ended", "reason": "yielded"}
            assert await processor.event() == {"event": "ended", "reason": "yielded"}
            # An older SDK too completes the job on `ended`, and claims the next session.
            done = await proc.post(f"/jobs/{first}:complete", {"lease": lease["lease"]})
            assert done.json()["status"] == "succeeded"
            taken = await claim_session(proc)
            assert taken["job"] == second
            async with processor_socket(app, proc, second, taken["lease"]):
                while await next_one.event() != {"event": "connected"}:
                    pass
                while await last.event() != {"event": "busy", "ahead": 0}:
                    pass


async def test_sessions_never_requeue(interactive: tuple[Bench, Proc]) -> None:
    bed, proc = interactive
    job_id, _ = await session_job(bed, proc)
    lease = await claim_session(proc)
    await bed.expire(job_id)
    assert await bed.run_expiry() == (0, 1)
    assert await job_status(bed, job_id) == "cancelled"
    assert (await proc.beat(lease)).json()["status"] == "cancelled"

    # A queued session whose member never came is cancelled after the idle time.
    queued, _ = await session_job(bed, proc)
    async with bed.sessionmaker() as db:
        assert await cancel_idle_sessions(db, 60) == 0
        await db.execute(
            update(Job)
            .where(Job.id == uuid.UUID(queued))
            .values(created_at=datetime.now(UTC) - timedelta(minutes=10))
        )
        assert await cancel_idle_sessions(db, 60) == 1
        await db.commit()
        ended = await db.scalar(select(Job.session_ended_at).where(Job.id == uuid.UUID(queued)))
        assert ended is not None
    assert await job_status(bed, queued) == "cancelled"
    actions = [a for a in await bed.actions() if a.startswith("job.")]
    assert actions.count("job.cancel") == 2


def test_the_published_descriptors_are_valid() -> None:
    """`processors/*/descriptor.json`: what installations offer validates;
    those with sessions are interactive."""
    check = contracts.validator("urn:ygg:schema:processor:descriptor:1")
    found = sorted((contracts.REPOSITORY / "processors").glob("*/descriptor.json"))
    assert {path.parent.name for path in found} >= {"sam-click", "whisper-captions", "defacing"}
    for path in found:
        document = json.loads(path.read_text(encoding="utf-8"))
        assert [e.message for e in check.iter_errors(document)] == [], path
        assert ("interactive" in document["triggers"]) == ("interaction" in document), path


TRANSCRIBE: dict[str, Any] = {
    **THRESHOLD,
    "id": "org.example.captions",
    "name": "Captions",
    "outputs": [{"id": "caption", "type": "ygg.value.text@1"}],
    "parameters": {"type": "object"},
    "triggers": ["interactive"],
    "interaction": {"mode": "transcribe", "retainsAudio": False},
}


def captions_manifest(version: int, voice: str | None) -> str:
    """The lab's tasks with the free-text task `note` dictated through a `transcribe` entry."""
    document = json.loads(processors_manifest(version, WITH_SESSIONS))
    for task in document["tasks"]:
        if task["id"] == "note" and voice is not None:
            task["config"] = {"voice": voice}
    document["processors"].append(
        {
            "id": "captions",
            "trigger": "interactive",
            "access": "per-job",
            "outputs": [{"output": "caption", "task": "note"}],
        }
    )
    return json.dumps(document)


async def test_transcription_sessions_read_nothing_and_voice_is_audited(
    app: FastAPI,
    bench: Bench,  # noqa: F811
) -> None:
    """A `transcribe` session has no inputs, so no grants; a manifest that turns keeping
    readers' voices on or off is audited (`manifest.voice-audio`), one that keeps it is not."""

    async def publish(version: int, voice: str | None) -> None:
        text = captions_manifest(version, voice)
        published = await bench.admin.post(
            f"{bench.url}/manifests", json=publication(bench.ring.setup, text)
        )
        assert published.status_code == 201, published.text

    def voiced() -> int:
        return actions.count("manifest.voice-audio")

    await publish(4, None)
    actions = await bench.actions()
    assert voiced() == 0
    await publish(5, "transcript-and-audio")
    actions = await bench.actions()
    assert voiced() == 1
    await publish(6, "transcript-and-audio")
    actions = await bench.actions()
    assert voiced() == 1
    await publish(7, "transcript")
    actions = await bench.actions()
    assert voiced() == 2

    proc = await bench.register("captions", TRANSCRIBE)
    series, assets = await bench.series_with_assets(1)
    # Granting the series' keys is refused: the processor hears the voice, nothing else.
    granted = await bench.create(
        bench.signed({**bench.job(proc, [series], [series, *assets]), "session": True})
    )
    assert (granted.status_code, problem_type(granted)) == (422, "grant-unexpected")
    created = await bench.create(bench.signed({**bench.job(proc, [series], []), "session": True}))
    assert created.status_code == 201, created.text
    job_id = str(created.json()["id"])
    detail = (await bench.admin.get(f"{bench.url}/jobs/{job_id}")).json()
    assert detail["inputs"] == []
    actions = await bench.actions()
    assert "job.grant" not in actions

    async with member_socket(app, bench, job_id) as client:
        assert await client.event() == {"event": "waiting"}
        lease = await claim_session(proc)
        assert lease["objects"] == []
        assert (await proc.beat(lease, "running")).status_code == 200
        async with processor_socket(app, proc, job_id, lease["lease"]) as processor:
            assert await client.event() == {"event": "connected"}
            await processor.send(b"ready")
            assert await client.frame() == b"ready"
            # Audio both ways as opaque frames (a quarter second of PCM is 8,000 bytes).
            chunk = os.urandom(8_000)
            await client.send(chunk)
            assert await processor.frame() == chunk
            await client.close()
            assert await processor.event() == {"event": "ended", "reason": "member-left"}
    done = await proc.post(f"/jobs/{job_id}:complete", {"lease": lease["lease"]})
    assert done.status_code == 200 and done.json()["status"] == "succeeded"


async def test_a_watching_claim_counts_what_waits_and_hands_out_no_token(
    interactive: tuple[Bench, Proc],
) -> None:
    """`watch` (contracts 1.74.0): what starts a processor on demand asks how much work waits,
    under the conditions `jobs:claim` leases it, without cutting off a running worker's token."""
    bed, other = interactive
    keys = Identity()
    batch = await bed.register(keys=keys)
    serving = await bed.register("grow", INTERACTIVE, keys=keys)

    async def watch(**more: Any) -> dict[str, Any]:
        request = {**signed_claim(keys), "watch": True, **more}
        valid("claim-registrations-request", request)
        response = await batch.http.post("/v1/processors/claims", json=request)
        assert response.status_code == 200, response.text
        body: dict[str, Any] = response.json()
        valid("claim-registrations-response", body)
        assert body["registrations"] == []
        assert sorted(body["active"]) == sorted([batch.id, serving.id])
        waiting: dict[str, Any] = body["waiting"]
        return waiting

    before = (await bed.actions()).count("processor.claim")
    assert await watch() == {"jobs": 0, "sessions": 0}
    series, assets = await bed.series_with_assets(1)
    await bed.queued(batch, [series], [series, *assets])
    await bed.queued(batch, [series], [series, *assets])
    await session_job(bed, serving)
    await session_job(bed, other)  # another processor's, not counted
    assert await watch() == {"jobs": 2, "sessions": 1}
    assert await watch(known=[batch.id]) == {"jobs": 2, "sessions": 1}

    # Members see the processor as reachable, and its worker's tokens still work.
    async with bed.sessionmaker() as db:
        for proc in (batch, serving):
            row = await db.get(Processor, uuid.UUID(proc.id))
            assert row is not None and row.last_seen_at is not None
    assert (await bed.actions()).count("processor.claim") == before
    assert await batch.claim() is not None
    await claim_session(serving)
    assert await watch() == {"jobs": 1, "sessions": 0}  # leased work does not wait

    # A project that takes no work now has none waiting: a claim would answer 409.
    async with bed.sessionmaker() as db:
        project = uuid.UUID(bed.url.rsplit("/", 1)[1])
        await db.execute(
            update(Project).where(Project.id == project).values(status=ProjectStatus.READ_ONLY)
        )
        await db.commit()
    assert await watch() == {"jobs": 0, "sessions": 0}


async def test_a_watching_claim_is_checked_like_any_other(bench: Bench) -> None:  # noqa: F811
    keys = Identity()
    proc = await bench.register(keys=keys)
    http, url = proc.http, "/v1/processors/claims"
    claim = signed_claim(keys)
    forged = {**claim, "signature": signed_claim(Identity())["signature"], "watch": True}
    refused = await http.post(url, json=forged)
    assert (refused.status_code, problem_type(refused)) == (401, "invalid-claim")
    assert (await http.post(url, json={**claim, "watch": True})).status_code == 200
    # The signature does not cover `watch`: the same claim gets no token afterwards.
    replayed = await http.post(url, json=claim)
    assert (replayed.status_code, problem_type(replayed)) == (401, "invalid-claim")
    # Keys nobody registered: nothing waits, and the answer has the same shape.
    stranger = await http.post(url, json={**signed_claim(Identity()), "watch": True})
    assert stranger.json() == {
        "registrations": [],
        "active": [],
        "waiting": {"jobs": 0, "sessions": 0},
    }
