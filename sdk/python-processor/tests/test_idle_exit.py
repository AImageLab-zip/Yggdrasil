"""``--claim --idle-exit``: a process that ends once nothing has run on any registration for a
while, and what starts it again (``waiting_work``), against fake registrations whose claims wait
for work as the server's do."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx2
import pytest
from fake_api import DESCRIPTOR_BYTES, FakeApi, problem

from yggdrasil_processor import Job
from yggdrasil_processor.claiming import Claimer, Registration, WaitingWork, waiting_work
from yggdrasil_processor.client import ApiError
from yggdrasil_processor.keys import ProcessorKeys
from yggdrasil_processor.runner import Runner

URL = "https://ygg.example.org"
IDLE = 0.6
WAIT = 0.4
"""How long the fake server keeps a claim waiting for a job."""


class Server:
    """Several registrations of one key pair. ``delay`` holds back an answer that leases a job,
    as a slow network would: the server has handed the job out, the processor does not know."""

    def __init__(self, count: int = 2) -> None:
        self.keys = ProcessorKeys.generate()
        self.fakes = [FakeApi(keys=self.keys, token=f"yggp_{n}") for n in range(count)]
        self.delay = 0.0

    async def handle(self, request: httpx2.Request) -> httpx2.Response:
        if request.url.path == "/v1/processors/claims":
            known = json.loads(request.content)["known"]
            return httpx2.Response(
                200,
                json={
                    "registrations": [
                        {"processor": f.processor_id, "project": f.project, "token": f.token}
                        for f in self.fakes
                        if f.processor_id not in known
                    ],
                    "active": [f.processor_id for f in self.fakes],
                },
            )
        fake = next((f for f in self.fakes if f.processor_id in request.url.path), self.fakes[0])
        if request.url.host != "ygg.example.org":
            fake = next(f for f in self.fakes if str(request.url) in f.objects)
        response = fake.handle(request)
        if request.url.path.endswith("/jobs:claim"):
            deadline = time.monotonic() + WAIT
            while response.status_code == 204 and time.monotonic() < deadline:
                await asyncio.sleep(0.02)
                response = fake.handle(request)
            if response.status_code == 200:
                await asyncio.sleep(self.delay)
        return response

    def claimer(self, state: Path, function: Callable[[Job], Any], http: Any) -> Claimer:
        def make_runner(registration: Registration, path: Path) -> Runner:
            return Runner(
                function,
                processor_id=registration.processor,
                token=registration.token,
                keys=self.keys,
                descriptor=DESCRIPTOR_BYTES,
                state_path=path,
                api=http,
                tofu=True,
                wait=0,
            )

        return Claimer(
            api=http,
            url=URL,
            keys=self.keys,
            state=state,
            make_runner=make_runner,
            idle_exit=IDLE,
        )

    def client(self) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(self.handle), base_url=URL)


def test_the_process_ends_once_nothing_ran_for_a_while(tmp_path: Path) -> None:
    async def scenario() -> None:
        server = Server()
        async with server.client() as http:
            claimer = server.claimer(tmp_path, lambda job: None, http)
            started = time.monotonic()
            await asyncio.wait_for(claimer.run(), 10)
        took = time.monotonic() - started
        assert IDLE <= took < IDLE + 2 * WAIT + 1
        # The tokens are kept for the next run.
        assert set(claimer.load()) == {f.processor_id for f in server.fakes}

    asyncio.run(scenario())


def test_it_never_ends_while_a_job_runs_and_serves_the_others_meanwhile(tmp_path: Path) -> None:
    async def scenario() -> None:
        server = Server()
        first, second = server.fakes
        long = first.add_job(b"payload")
        ended: dict[str, float] = {}

        async def work(job: Job) -> None:
            if job.id == long:
                await asyncio.sleep(3 * IDLE)
                other.append(second.add_job(b"payload"))
                await asyncio.sleep(2 * WAIT)
            ended[job.id] = time.monotonic()

        other: list[str] = []
        async with server.client() as http:
            await asyncio.wait_for(server.claimer(tmp_path, work, http).run(), 15)
        assert first.status[long] == "succeeded"
        assert ended[other[0]] < ended[long]
        # The time counts from the last job's end.
        assert time.monotonic() - ended[long] >= IDLE

    asyncio.run(scenario())


def test_a_job_handed_out_at_the_last_moment_is_run_and_the_process_goes_on(
    tmp_path: Path,
) -> None:
    """The server leases a job just as the process decides to end, and its answer takes longer
    than the rest: the job runs, and the other registration is served again after it."""

    async def scenario() -> None:
        server = Server()
        first, second = server.fakes
        server.delay = 3 * WAIT
        ran: list[str] = []

        async def record(job: Job) -> None:
            ran.append(job.id)
            if len(ran) == 1:
                late.append(second.add_job(b"payload"))

        late: list[str] = []
        async with server.client() as http:
            claimer = server.claimer(tmp_path, record, http)
            running = asyncio.ensure_future(claimer.run())
            while not any(  # noqa: ASYNC110 (the moment to hit has no event)
                runner.finishing for runner, _ in claimer.runners.values()
            ):
                await asyncio.sleep(0.001)
            job = first.add_job(b"payload")
            await asyncio.wait_for(running, 20)
        assert ran == [job, late[0]]
        assert first.status[job] == second.status[late[0]] == "succeeded"

    asyncio.run(scenario())


def test_a_refused_registration_does_not_keep_the_process(tmp_path: Path) -> None:
    async def scenario() -> None:
        server = Server()
        # Another project's first record: its log does not verify as this one's.
        server.fakes[0].log[0] = server.fakes[1].log[0]
        async with server.client() as http:
            await asyncio.wait_for(server.claimer(tmp_path, lambda job: None, http).run(), 10)

    asyncio.run(scenario())


def test_without_idle_exit_it_stays(tmp_path: Path) -> None:
    async def scenario() -> None:
        server = Server(1)
        async with server.client() as http:
            claimer = server.claimer(tmp_path, lambda job: None, http)
            claimer.idle_exit = None
            running = asyncio.ensure_future(claimer.run())
            done, _ = await asyncio.wait({running}, timeout=3 * IDLE)
            assert not done
            claimer.stop()
            await asyncio.wait_for(running, 5)

    asyncio.run(scenario())


def test_asking_how_much_work_waits() -> None:
    keys = ProcessorKeys.generate()
    asked: list[dict[str, Any]] = []
    answer: httpx2.Response

    def handle(request: httpx2.Request) -> httpx2.Response:
        assert (request.method, str(request.url)) == ("POST", f"{URL}/v1/processors/claims")
        asked.append(json.loads(request.content))
        return answer

    with httpx2.Client(transport=httpx2.MockTransport(handle)) as http:
        answer = httpx2.Response(
            200,
            json={"registrations": [], "active": ["a"], "waiting": {"jobs": 2, "sessions": 1}},
        )
        assert waiting_work(f"{URL}/", keys, http=http) == WaitingWork(2, 1, 1)
        assert set(asked[0]) == {"claim", "signature", "watch"} and asked[0]["watch"] is True
        answer = problem(401, "invalid-claim")
        with pytest.raises(ApiError, match="invalid-claim"):
            waiting_work(URL, keys, http=http)
        # A server that answers without it is not taken for one with no work.
        answer = httpx2.Response(200, json={"registrations": [], "active": []})
        with pytest.raises(ApiError, match="does not say"):
            waiting_work(URL, keys, http=http)


def test_a_stop_during_a_claim_leaves_no_runner_behind(tmp_path: Path) -> None:
    """The process is told to stop while it asks for its registrations: the runners that ended
    meanwhile are not started again, which nobody would stop."""

    async def scenario() -> None:
        server = Server(1)
        async with server.client() as http:
            claimer = server.claimer(tmp_path, lambda job: None, http)
            claimer.idle_exit = None
            claimer.interval = 0.05
            answer = claimer.collect

            async def stopped_meanwhile() -> dict[str, Registration]:
                registrations = await answer()
                if claimer.runners:
                    claimer.stop()
                    await asyncio.wait([task for _, task in claimer.runners.values()])
                return registrations

            claimer.collect = stopped_meanwhile  # type: ignore[method-assign]
            await asyncio.wait_for(claimer.run(), 10)
        assert claimer.runners == {}

    asyncio.run(scenario())
