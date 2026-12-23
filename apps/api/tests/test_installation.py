"""Installation settings in the console (`instance.installation`): the database over the
environment, sealed keys never returned or logged, every change audited, the connection test.
The endpoints are stand-ins on a local port: tests never reach a real service."""

import json
import logging
import threading
from collections.abc import Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import httpx2
import pytest
from conftest import NewProject
from fastapi import FastAPI
from pydantic import SecretStr
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_projects import problem_type

from ygg_api.audit import AuditEvent
from ygg_api.auth.sessions import get_app_settings
from ygg_api.instance import installation
from ygg_api.instance.models import InstanceSetting
from ygg_api.settings import Settings

KEY = "sk-test-not-a-key-wxyz"
OTHER_KEY = "sk-test-not-a-key-abcd"


@dataclass
class Endpoint:
    """A provider on a local port: answers queued replies in order and records requests."""

    url: str
    replies: list[tuple[int, Any]] = field(default_factory=list)
    requests: list[tuple[str, str, dict[str, str], bytes]] = field(default_factory=list)


@pytest.fixture
def endpoint() -> Iterator[Endpoint]:
    holder: list[Endpoint] = []

    class Handler(BaseHTTPRequestHandler):
        def _answer(self) -> None:
            length = int(self.headers.get("content-length", "0"))
            body = self.rfile.read(length) if length else b""
            server = holder[0]
            headers = {k.lower(): v for k, v in self.headers.items()}
            server.requests.append((self.command, self.path, headers, body))
            status, reply = server.replies.pop(0) if server.replies else (500, {})
            data = json.dumps(reply).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = _answer
        do_POST = _answer

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    holder.append(Endpoint(url=f"http://127.0.0.1:{server.server_port}/v1"))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield holder[0]
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def environment(app: FastAPI, settings: Settings) -> Iterator[Any]:
    """Runs the app with other environment settings."""

    def run(**changes: Any) -> Settings:
        changed = settings.model_copy(update=changes)
        app.dependency_overrides[get_app_settings] = lambda: changed
        return changed

    yield run
    app.dependency_overrides.pop(get_app_settings, None)


def tool_call_reply() -> dict[str, Any]:
    return {
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "type": "function",
                            "function": {"name": "report_ready", "arguments": '{"ready": true}'},
                        }
                    ],
                },
                "finish_reason": "tool_calls",
            }
        ],
        "usage": {"prompt_tokens": 40, "completion_tokens": 8},
    }


def custom(endpoint: Endpoint, **overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "provider": "custom",
        "baseUrl": endpoint.url,
        "model": "local-model",
        "apiKey": KEY,
    }
    body.update(overrides)
    return body


def key_state(**overrides: Any) -> dict[str, Any]:
    state: dict[str, Any] = {
        "set": True,
        "last4": "wxyz",
        "unreadable": False,
        "fromEnvironment": False,
    }
    return {**state, **overrides}


FIRST = {"role": "user", "content": [{"type": "text", "text": "A glioma MRI study."}]}


async def test_an_environment_only_installation_is_unchanged(
    superadmin: httpx2.AsyncClient, environment: Any
) -> None:
    page = (await superadmin.get("/v1/admin/settings")).json()
    assert page["llm"]["source"] == "default"
    assert page["llm"]["value"]["provider"] is None
    assert page["llm"]["environment"] is None
    assert page["llm"]["value"]["limits"] == {
        "maxTokens": 16000,
        "tokenLimitField": "max_tokens",
        "timeoutSeconds": 180,
        "turnsPerDay": 200,
        "maxTurns": 16,
    }
    assert page["speechToText"]["source"] == "default"
    assert (await superadmin.get("/v1/llm")).json()["enabled"] is False
    assert (await superadmin.get("/v1/speech-to-text")).json() == {
        "enabled": False,
        "host": None,
        "model": None,
    }

    environment(
        llm_provider="openai",
        llm_base_url="https://openrouter.ai/api/v1",
        llm_model="some/model",
        llm_api_key=SecretStr(KEY),
        llm_turns_per_day=7,
    )
    page = (await superadmin.get("/v1/admin/settings")).json()
    llm = page["llm"]
    assert llm["source"] == "environment"
    assert llm["changed"] is None
    assert llm["value"]["provider"] == "openrouter"
    assert llm["value"]["apiKey"] == key_state(fromEnvironment=True)
    assert llm["value"]["limits"]["turnsPerDay"] == 7
    assert llm["environment"] == llm["value"]
    assert KEY not in json.dumps(page)
    assert (await superadmin.get("/v1/llm")).json() == {
        "enabled": True,
        "provider": "openai",
        "host": "openrouter.ai",
        "model": "some/model",
    }


async def test_a_setting_made_here_takes_precedence_and_applies_at_once(
    new_project: NewProject,
    superadmin: httpx2.AsyncClient,
    environment: Any,
    endpoint: Endpoint,
    sessionmaker: async_sessionmaker[AsyncSession],
    settings: Settings,
) -> None:
    project = await new_project()
    environment(
        llm_provider="anthropic", llm_model="claude-opus-5-5", llm_api_key=SecretStr(OTHER_KEY)
    )
    applied = await superadmin.put("/v1/admin/settings/llm", json=custom(endpoint))
    assert applied.status_code == 200, applied.text
    setting = applied.json()
    assert setting["source"] == "set-here"
    assert setting["value"]["provider"] == "custom"
    assert setting["value"]["baseUrl"] == endpoint.url
    assert setting["value"]["apiKey"] == key_state()
    assert setting["environment"]["provider"] == "anthropic"
    assert setting["changed"]["by"]["name"]
    assert setting["undoable"] is False  # the key was replaced
    assert KEY not in applied.text

    # GET /v1/llm keeps its shape and names the console's endpoint.
    info = (await project.admin.get("/v1/llm")).json()
    assert info == {
        "enabled": True,
        "provider": "openai",
        "host": endpoint.url.removeprefix("http://").removesuffix("/v1"),
        "model": "local-model",
    }
    # A turn goes to that endpoint, with the sealed key, and no restart.
    endpoint.replies.append((200, tool_call_reply()))
    turn = await project.admin.post(f"{project.url}/llm/describe", json={"messages": [FIRST]})
    assert turn.status_code == 200, turn.text
    [(method, path, headers, _)] = endpoint.requests
    assert (method, path) == ("POST", "/v1/chat/completions")
    assert headers["authorization"] == f"Bearer {KEY}"

    # Stored sealed: never the key in the row, and it opens with the server's pepper only.
    async with sessionmaker() as db:
        row = await db.get(InstanceSetting, "llm")
        assert row is not None and row.secret is not None
        assert KEY.encode() not in row.secret
        assert KEY not in json.dumps(row.value)
        assert installation.unseal(settings, "llm", row.secret) == KEY
        # Bound to its group: the same bytes do not open as another group's.
        assert installation.unseal(settings, "speech-to-text", row.secret) is None


async def test_keys_are_kept_only_for_their_address_and_never_returned(
    superadmin: httpx2.AsyncClient,
    endpoint: Endpoint,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    assert (
        await superadmin.put("/v1/admin/settings/llm", json=custom(endpoint))
    ).status_code == 200
    # The same address keeps the key: a model change is undoable.
    kept = await superadmin.put(
        "/v1/admin/settings/llm", json=custom(endpoint, apiKey=None, model="other-model")
    )
    assert kept.status_code == 200, kept.text
    assert kept.json()["value"]["apiKey"]["last4"] == "wxyz"
    assert kept.json()["undoable"] is True
    # Another address needs the key again: the console could otherwise send it anywhere.
    moved = await superadmin.put(
        "/v1/admin/settings/llm",
        json=custom(endpoint, apiKey=None, baseUrl="https://elsewhere.example/v1"),
    )
    assert moved.status_code == 422 and problem_type(moved) == "api-key-needed"
    # A preset needs a key; removing it from a custom endpoint is fine.
    preset = await superadmin.put(
        "/v1/admin/settings/llm", json={"provider": "openai", "model": "gpt-5", "apiKey": None}
    )
    assert preset.status_code == 422 and problem_type(preset) == "api-key-needed"
    removed = await superadmin.put(
        "/v1/admin/settings/llm", json=custom(endpoint, apiKey=None, removeApiKey=True)
    )
    assert removed.json()["value"]["apiKey"] == key_state(set=False, last4=None)
    assert removed.json()["undoable"] is False

    everything = (await superadmin.get("/v1/admin/settings")).text
    assert KEY not in everything
    assert KEY not in caplog.text


def model_only(url: str, model: str = "new-model", **overrides: Any) -> dict[str, Any]:
    """What the page sends when only the model changed: no key, and nothing said about it."""
    return {"provider": "custom", "baseUrl": url, "model": model, **overrides}


async def test_the_environments_key_is_kept_where_it_is_when_the_model_changes(
    new_project: NewProject,
    superadmin: httpx2.AsyncClient,
    environment: Any,
    endpoint: Endpoint,
    sessionmaker: async_sessionmaker[AsyncSession],
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    project = await new_project()

    async def turn_key() -> str | None:
        endpoint.replies.append((200, tool_call_reply()))
        turn = await project.admin.post(f"{project.url}/llm/describe", json={"messages": [FIRST]})
        assert turn.status_code == 200, turn.text
        return endpoint.requests[-1][2].get("authorization")

    env = {
        "llm_provider": "openai",
        "llm_base_url": endpoint.url,
        "llm_model": "env-model",
        "llm_api_key": SecretStr(KEY),
    }
    environment(**env)
    # The connection test of the draft uses it too.
    endpoint.replies.append((200, tool_call_reply()))
    tested = await superadmin.post("/v1/admin/settings/llm/test", json=model_only(endpoint.url))
    assert tested.json()["ok"] is True
    assert endpoint.requests[-1][2]["authorization"] == f"Bearer {KEY}"

    applied = await superadmin.put("/v1/admin/settings/llm", json=model_only(endpoint.url))
    assert applied.status_code == 200, applied.text
    assert applied.json()["source"] == "set-here"
    assert applied.json()["value"]["model"] == "new-model"
    assert applied.json()["value"]["apiKey"] == key_state(fromEnvironment=True)
    assert applied.json()["undoable"] is True
    assert await turn_key() == f"Bearer {KEY}"
    async with sessionmaker() as db:
        row = await db.get(InstanceSetting, "llm")
        assert row is not None and row.secret is None
        assert KEY not in json.dumps(row.value)

    # Again, and the limits: still nothing to enter.
    limits = {"maxTokens": 9000, "turnsPerDay": 3}
    again = await superadmin.put(
        "/v1/admin/settings/llm", json=model_only(endpoint.url, "newer-model", limits=limits)
    )
    assert again.status_code == 200, again.text
    assert again.json()["value"]["limits"]["turnsPerDay"] == 3

    # A key rotated in the environment applies here.
    environment(**{**env, "llm_api_key": SecretStr(OTHER_KEY)})
    assert await turn_key() == f"Bearer {OTHER_KEY}"
    page = (await superadmin.get("/v1/admin/settings")).json()
    assert page["llm"]["value"]["apiKey"]["last4"] == "abcd"

    # Off, then the environment's endpoint again: its key still applies.
    await superadmin.put("/v1/admin/settings/llm", json={"provider": None})
    on = await superadmin.put("/v1/admin/settings/llm", json=model_only(endpoint.url))
    assert on.json()["value"]["apiKey"]["fromEnvironment"] is True

    async with sessionmaker() as db:
        notes = (
            await db.scalars(select(AuditEvent.note).where(AuditEvent.action == "setting.apply"))
        ).all()
    assert notes[0] == "llm: custom · new-model · the environment's key"
    assert KEY not in caplog.text and OTHER_KEY not in caplog.text


async def test_the_environments_key_never_goes_to_another_address(
    superadmin: httpx2.AsyncClient, environment: Any, endpoint: Endpoint
) -> None:
    env = {
        "llm_provider": "openai",
        "llm_base_url": "https://gateway.example/v1",
        "llm_model": "env-model",
        "llm_api_key": SecretStr(KEY),
    }
    environment(**env)
    moved = await superadmin.put("/v1/admin/settings/llm", json=model_only(endpoint.url))
    assert moved.status_code == 422 and problem_type(moved) == "api-key-needed"
    preset = await superadmin.put(
        "/v1/admin/settings/llm", json={"provider": "openai", "model": "gpt-5"}
    )
    assert preset.status_code == 422 and problem_type(preset) == "api-key-needed"
    endpoint.replies.append((200, tool_call_reply()))
    await superadmin.post("/v1/admin/settings/llm/test", json=model_only(endpoint.url))
    assert "authorization" not in endpoint.requests[-1][2]

    # Kept for its address, then the environment moves elsewhere: the key does not follow.
    environment(**{**env, "llm_base_url": endpoint.url})
    await superadmin.put("/v1/admin/settings/llm", json=model_only(endpoint.url))
    environment(**env)
    page = (await superadmin.get("/v1/admin/settings")).json()
    assert page["llm"]["value"]["baseUrl"] == endpoint.url
    assert page["llm"]["value"]["apiKey"] == key_state(set=False, last4=None, fromEnvironment=True)
    endpoint.replies.append((200, tool_call_reply()))
    await superadmin.post("/v1/admin/settings/llm/test", json=model_only(endpoint.url))
    assert "authorization" not in endpoint.requests[-1][2]
    gone = await superadmin.put("/v1/admin/settings/llm", json=model_only(endpoint.url, "m2"))
    assert gone.status_code == 422 and problem_type(gone) == "api-key-needed"


async def test_a_preset_keeps_its_key_and_its_gateway_when_the_model_changes(
    superadmin: httpx2.AsyncClient, environment: Any
) -> None:
    # Production's case: Anthropic, configured by the environment.
    environment(llm_provider="anthropic", llm_model="claude-sonnet-5-5", llm_api_key=SecretStr(KEY))
    changed = {"provider": "anthropic", "model": "claude-opus-5-5"}
    applied = await superadmin.put("/v1/admin/settings/llm", json=changed)
    assert applied.status_code == 200, applied.text
    assert applied.json()["value"]["model"] == "claude-opus-5-5"
    assert applied.json()["value"]["apiKey"] == key_state(fromEnvironment=True)
    await superadmin.delete("/v1/admin/settings/llm")

    # The environment may name a gateway for Anthropic: the model still changes alone.
    gateway = "https://gateway.example/anthropic"
    environment(
        llm_provider="anthropic",
        llm_base_url=gateway,
        llm_model="claude-sonnet-5-5",
        llm_api_key=SecretStr(KEY),
    )
    for model in ("claude-opus-5-5", "claude-haiku-5-5"):
        kept = await superadmin.put(
            "/v1/admin/settings/llm", json={**changed, "baseUrl": gateway, "model": model}
        )
        assert kept.status_code == 200, kept.text
        assert kept.json()["value"]["baseUrl"] == gateway
        assert kept.json()["value"]["apiKey"]["fromEnvironment"] is True
    # The provider's own address is another one: the gateway's key does not go there.
    direct = await superadmin.put("/v1/admin/settings/llm", json=changed)
    assert direct.status_code == 422 and problem_type(direct) == "api-key-needed"
    # Nor may a page name any other address for a preset.
    other = await superadmin.put(
        "/v1/admin/settings/llm", json={**changed, "baseUrl": "https://elsewhere.example"}
    )
    assert other.status_code == 422 and problem_type(other) == "preset-url"


async def test_addresses_are_checked(superadmin: httpx2.AsyncClient, endpoint: Endpoint) -> None:
    for url in (
        "ftp://files.example/v1",
        "https://user:pass@api.example/v1",
        "https://api.example/v1?key=1",
        "file:///etc/passwd",
    ):
        refused = await superadmin.put("/v1/admin/settings/llm", json=custom(endpoint, baseUrl=url))
        assert refused.status_code == 422, url
    # A preset's address is its own.
    locked = await superadmin.put(
        "/v1/admin/settings/llm",
        json={"provider": "mistral", "baseUrl": endpoint.url, "model": "m", "apiKey": KEY},
    )
    assert locked.status_code == 422 and problem_type(locked) == "preset-url"
    mistral = await superadmin.put(
        "/v1/admin/settings/llm",
        json={"provider": "mistral", "model": "mistral-large-latest", "apiKey": KEY},
    )
    assert mistral.json()["value"]["baseUrl"] == "https://api.mistral.ai/v1"
    custom_without_url = await superadmin.put(
        "/v1/admin/settings/llm", json={"provider": "custom", "model": "m"}
    )
    assert problem_type(custom_without_url) == "base-url-needed"


async def test_off_reset_and_undo_are_audited_without_the_key(
    superadmin: httpx2.AsyncClient,
    environment: Any,
    endpoint: Endpoint,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    environment(llm_provider="openai", llm_model="env-model", llm_base_url=endpoint.url)
    await superadmin.put("/v1/admin/settings/llm", json=custom(endpoint))
    off = await superadmin.put("/v1/admin/settings/llm", json={"provider": None})
    assert off.json()["source"] == "set-here"
    assert off.json()["value"]["provider"] is None
    assert (await superadmin.get("/v1/llm")).json()["enabled"] is False
    # Turning it off is undoable: the endpoint and its key come back.
    undone = await superadmin.post("/v1/admin/settings/llm/undo")
    assert undone.status_code == 200, undone.text
    assert undone.json()["value"]["model"] == "local-model"
    assert undone.json()["value"]["apiKey"]["last4"] == "wxyz"
    again = await superadmin.post("/v1/admin/settings/llm/undo")
    assert again.status_code == 409 and problem_type(again) == "nothing-to-undo"

    reset = await superadmin.delete("/v1/admin/settings/llm")
    assert reset.json()["source"] == "environment"
    assert reset.json()["value"]["model"] == "env-model"
    assert (await superadmin.get("/v1/llm")).json()["model"] == "env-model"

    async with sessionmaker() as db:
        events = (
            await db.scalars(
                select(AuditEvent)
                .where(AuditEvent.project_id.is_(None), AuditEvent.action.like("setting.%"))
                .order_by(AuditEvent.seq)
            )
        ).all()
    assert [e.action for e in events] == [
        "setting.apply",
        "setting.apply",
        "setting.undo",
        "setting.reset",
    ]
    assert all(e.actor_id is not None for e in events)
    assert events[0].note == "llm: custom · local-model · key replaced"
    assert events[1].note == "llm: off"
    for event in events:
        assert KEY not in (event.note or "")


async def test_a_changed_pepper_makes_a_stored_key_unreadable(
    superadmin: httpx2.AsyncClient, environment: Any, endpoint: Endpoint, settings: Settings
) -> None:
    await superadmin.put("/v1/admin/settings/llm", json=custom(endpoint))
    environment(auth_pepper=SecretStr("q" * 40))
    page = (await superadmin.get("/v1/admin/settings")).json()
    assert page["llm"]["value"]["apiKey"] == key_state(last4=None, unreadable=True)
    kept = await superadmin.put("/v1/admin/settings/llm", json=custom(endpoint, apiKey=None))
    assert kept.status_code == 422 and problem_type(kept) == "api-key-needed"


async def test_only_superadmins(sign_in: Any) -> None:
    http, _ = await sign_in()
    assert (await http.get("/v1/admin/settings")).status_code == 403
    assert (await http.put("/v1/admin/settings/llm", json={"provider": None})).status_code == 403
    assert (await http.get("/v1/speech-to-text")).status_code == 200


async def test_the_llm_connection_test(superadmin: httpx2.AsyncClient, endpoint: Endpoint) -> None:
    endpoint.replies.append((200, tool_call_reply()))
    passed = await superadmin.post("/v1/admin/settings/llm/test", json=custom(endpoint))
    assert passed.status_code == 200, passed.text
    result = passed.json()
    assert result["ok"] is True and result["problem"] is None
    assert [c["ok"] for c in result["checks"]] == [True, True, True, True]
    assert isinstance(result["latencyMs"], int)
    [(_, path, headers, raw)] = endpoint.requests
    sent = json.loads(raw)
    assert path == "/v1/chat/completions"
    assert headers["authorization"] == f"Bearer {KEY}"
    assert sent["tools"][0]["function"]["name"] == "report_ready"
    assert sent["max_tokens"] == 1000

    cases: list[tuple[int, Any, str, list[bool | None]]] = [
        (401, {}, "unauthorized", [True, False, None, None]),
        (404, {}, "model-missing", [True, True, False, None]),
        (429, {}, "busy", [True, True, False, None]),
        (400, {}, "refused", [True, True, False, None]),
    ]
    for status, reply, problem, checks in cases:
        endpoint.replies.append((status, reply))
        result = (
            await superadmin.post("/v1/admin/settings/llm/test", json=custom(endpoint))
        ).json()
        assert result["ok"] is False
        assert result["problem"] == problem, status
        assert result["status"] == status
        assert [c["ok"] for c in result["checks"]] == checks

    endpoint.replies.append(
        (
            200,
            {
                "choices": [{"message": {"content": "Ready."}, "finish_reason": "stop"}],
                "usage": {},
            },
        )
    )
    no_tool = (await superadmin.post("/v1/admin/settings/llm/test", json=custom(endpoint))).json()
    assert no_tool["problem"] == "no-tool-call"
    assert [c["ok"] for c in no_tool["checks"]] == [True, True, True, False]

    gone = custom(endpoint, baseUrl="http://127.0.0.1:9/v1")
    unreachable = (await superadmin.post("/v1/admin/settings/llm/test", json=gone)).json()
    assert unreachable["problem"] == "unreachable"
    # A preset without a key is not called at all.
    missing = (
        await superadmin.post(
            "/v1/admin/settings/llm/test", json={"provider": "openrouter", "model": "x"}
        )
    ).json()
    assert missing["problem"] == "no-key"
    # Nothing was stored by testing.
    assert (await superadmin.get("/v1/admin/settings")).json()["llm"]["source"] == "default"


async def test_a_test_uses_the_key_that_applies_for_the_same_address(
    superadmin: httpx2.AsyncClient, endpoint: Endpoint
) -> None:
    await superadmin.put("/v1/admin/settings/llm", json=custom(endpoint))
    endpoint.replies.append((200, tool_call_reply()))
    await superadmin.post("/v1/admin/settings/llm/test", json=custom(endpoint, apiKey=None))
    assert endpoint.requests[-1][2]["authorization"] == f"Bearer {KEY}"
    endpoint.replies.append((200, tool_call_reply()))
    elsewhere = custom(endpoint, apiKey=None, baseUrl=endpoint.url + "/other")
    await superadmin.post("/v1/admin/settings/llm/test", json=elsewhere)
    assert "authorization" not in endpoint.requests[-1][2]


async def test_tests_are_rate_limited(
    superadmin: httpx2.AsyncClient, endpoint: Endpoint, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(installation, "TESTS_PER_HOUR", 2)
    body = custom(endpoint, baseUrl="http://127.0.0.1:9/v1")
    for _ in range(2):
        assert (await superadmin.post("/v1/admin/settings/llm/test", json=body)).status_code == 200
    refused = await superadmin.post("/v1/admin/settings/llm/test", json=body)
    assert refused.status_code == 429


async def test_speech_to_text_is_stored_reported_and_tested(
    superadmin: httpx2.AsyncClient, environment: Any, endpoint: Endpoint
) -> None:
    applied = await superadmin.put(
        "/v1/admin/settings/speech-to-text",
        json={"baseUrl": endpoint.url, "model": "whisper-1", "apiKey": KEY},
    )
    assert applied.status_code == 200, applied.text
    assert applied.json()["value"]["apiKey"]["last4"] == "wxyz"
    info = (await superadmin.get("/v1/speech-to-text")).json()
    assert info == {
        "enabled": True,
        "host": endpoint.url.removeprefix("http://").removesuffix("/v1"),
        "model": "whisper-1",
    }

    # The model list answers without audio.
    endpoint.replies.append((200, {"data": [{"id": "whisper-1"}, {"id": "other"}]}))
    listed = await superadmin.post(
        "/v1/admin/settings/speech-to-text/test",
        json={"baseUrl": endpoint.url, "model": "whisper-1"},
    )
    assert listed.json()["ok"] is True
    [(method, path, headers, _)] = endpoint.requests
    assert (method, path) == ("GET", "/v1/models")
    assert headers["authorization"] == f"Bearer {KEY}"

    # No model list: one second of silence to the transcription endpoint.
    endpoint.replies.extend([(404, {}), (200, {"text": ""})])
    transcribed = await superadmin.post(
        "/v1/admin/settings/speech-to-text/test",
        json={"baseUrl": endpoint.url, "model": "whisper-1"},
    )
    assert transcribed.json()["ok"] is True
    method, path, headers, raw = endpoint.requests[-1]
    assert (method, path) == ("POST", "/v1/audio/transcriptions")
    assert headers["content-type"].startswith("multipart/form-data")
    assert b'name="model"' in raw and b"whisper-1" in raw
    assert b'name="file"; filename="silence.wav"' in raw and b"RIFF" in raw

    endpoint.replies.append((401, {}))
    refused = (
        await superadmin.post(
            "/v1/admin/settings/speech-to-text/test",
            json={"baseUrl": endpoint.url, "model": "whisper-1"},
        )
    ).json()
    assert refused["problem"] == "unauthorized"

    off = await superadmin.put("/v1/admin/settings/speech-to-text", json={"baseUrl": None})
    assert off.json()["value"]["baseUrl"] is None
    assert (await superadmin.get("/v1/speech-to-text")).json()["enabled"] is False

    environment(stt_base_url="http://whisper:8000/v1", stt_model="large-v3")
    reset = (await superadmin.delete("/v1/admin/settings/speech-to-text")).json()
    assert reset["source"] == "environment"
    assert reset["value"]["model"] == "large-v3"


def test_the_silence_is_a_one_second_wav() -> None:
    wav = installation.silent_wav()
    assert wav[:4] == b"RIFF" and wav[8:12] == b"WAVE"
    assert len(wav) == 44 + 32_000


async def test_no_key_is_not_a_removal_and_a_reset_stores_nothing(
    superadmin: httpx2.AsyncClient,
    endpoint: Endpoint,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    # The page sends an empty key field as "no key": nothing is purged, so it can be undone.
    applied = await superadmin.put(
        "/v1/admin/settings/speech-to-text",
        json={"baseUrl": endpoint.url, "model": "whisper-1", "removeApiKey": True},
    )
    assert applied.json()["undoable"] is True
    await superadmin.delete("/v1/admin/settings/speech-to-text")
    async with sessionmaker() as db:
        row = await db.get(InstanceSetting, "speech-to-text")
        assert row is not None and row.value is None and row.secret is None
        stored = await db.scalar(
            select(InstanceSetting.name).where(
                InstanceSetting.name == "speech-to-text", InstanceSetting.value.is_(None)
            )
        )
        assert stored == "speech-to-text"  # SQL NULL, not a JSON null
        notes = (
            await db.scalars(
                select(AuditEvent.note).where(
                    AuditEvent.project_id.is_(None), AuditEvent.action == "setting.apply"
                )
            )
        ).all()
    assert notes == [f"speech-to-text: {endpoint.url} · whisper-1 · no key"]
