"""The LLM gateway (architecture §40): off by default, one provider call per turn, the
conversation checked and never logged. The providers are stand-ins on a local port: tests never
reach a real service."""

import json
import logging
import threading
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from conftest import NewProject, ProjectSetup
from fastapi import FastAPI
from pydantic import SecretStr, ValidationError
from test_projects import problem_type
from test_settings import REQUIRED

from ygg_api.auth.sessions import get_app_settings
from ygg_api.errors import ProblemError
from ygg_api.llm import bench, describe, guide
from ygg_api.settings import Settings

DESCRIPTION = "Glioma MRI study: segment necrotic core, edema and enhancing tumour."


@dataclass
class Stub:
    """A provider on a local port: answers the queued responses in order, records requests."""

    url: str
    replies: list[tuple[int, dict[str, Any] | str]] = field(default_factory=list)
    """A dict answers as JSON; a string as server-sent events, as it is."""
    requests: list[tuple[str, dict[str, str], dict[str, Any]]] = field(default_factory=list)


@pytest.fixture
def stub() -> Iterator[Stub]:
    holder: list[Stub] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("content-length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
            server = holder[0]
            headers = {k.lower(): v for k, v in self.headers.items()}
            server.requests.append((self.path, headers, body))
            status, reply = server.replies.pop(0) if server.replies else (500, {})
            streamed = isinstance(reply, str)
            data = reply.encode() if isinstance(reply, str) else json.dumps(reply).encode()
            self.send_response(status)
            self.send_header(
                "content-type", "text/event-stream" if streamed else "application/json"
            )
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    holder.append(Stub(url=f"http://127.0.0.1:{server.server_port}"))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield holder[0]
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def configure(app: FastAPI, settings: Settings) -> Iterator[Any]:
    def run(**changes: Any) -> Settings:
        changed = settings.model_copy(update=changes)
        app.dependency_overrides[get_app_settings] = lambda: changed
        return changed

    yield run
    app.dependency_overrides.pop(get_app_settings, None)


@pytest.fixture
async def project(new_project: NewProject) -> AsyncIterator[ProjectSetup]:
    yield await new_project()


def anthropic_settings(stub: Stub) -> dict[str, Any]:
    return {
        "llm_provider": "anthropic",
        "llm_base_url": stub.url,
        "llm_model": "claude-opus-5-5",
        "llm_api_key": SecretStr("sk-test-not-a-key"),
    }


def openai_settings(stub: Stub) -> dict[str, Any]:
    return {
        "llm_provider": "openai",
        "llm_base_url": f"{stub.url}/v1",
        "llm_model": "local-model",
        "llm_api_key": SecretStr("test-token"),
    }


def anthropic_message(
    content: list[dict[str, Any]], stop: str, usage: dict[str, int] | None = None
) -> dict[str, Any]:
    return {
        "id": "msg_01",
        "type": "message",
        "role": "assistant",
        "model": "claude-opus-5-5",
        "content": content,
        "stop_reason": stop,
        "stop_sequence": None,
        "usage": usage or {"input_tokens": 120, "output_tokens": 30},
    }


FIRST = {"role": "user", "content": [{"type": "text", "text": DESCRIPTION}]}


async def test_the_assistant_is_off_by_default(project: ProjectSetup) -> None:
    info = await project.admin.get("/v1/llm")
    assert info.status_code == 200
    assert info.json() == {"enabled": False, "provider": None, "host": None, "model": None}
    refused = await project.admin.post(f"{project.url}/llm/describe", json={"messages": [FIRST]})
    assert refused.status_code == 404 and problem_type(refused) == "assistant-off"


async def test_an_anthropic_turn_and_its_tool_loop(
    project: ProjectSetup, stub: Stub, configure: Any, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    configure(**anthropic_settings(stub))
    info = (await project.admin.get("/v1/llm")).json()
    assert info == {
        "enabled": True,
        "provider": "anthropic",
        "host": stub.url.removeprefix("http://"),
        "model": "claude-opus-5-5",
    }
    thinking = {"type": "thinking", "thinking": "", "signature": "sig-1"}
    call = {"type": "tool_use", "id": "toolu_1", "name": "list_modalities", "input": {}}
    cached = {
        "input_tokens": 120,
        "output_tokens": 30,
        "cache_read_input_tokens": 1000,
        "cache_creation_input_tokens": 200,
    }
    stub.replies.append(
        (
            200,
            anthropic_message(
                [thinking, {"type": "text", "text": "Looking."}, call], "tool_use", cached
            ),
        )
    )
    turn = await project.admin.post(
        f"{project.url}/llm/describe", json={"messages": [FIRST], "locale": "it"}
    )
    assert turn.status_code == 200, turn.text
    answer = turn.json()
    assert answer["stop"] == "tool-use"
    assert answer["content"] == [
        {"type": "text", "text": "Looking."},
        {"type": "tool-use", "id": "toolu_1", "name": "list_modalities", "input": {}},
    ]
    assert [block["type"] for block in answer["providerState"]] == ["thinking", "text", "tool_use"]
    # Input tokens count the cached ones too, which the usage also names (for cost estimates).
    assert answer["usage"] == {
        "inputTokens": 1320,
        "outputTokens": 30,
        "cacheReadTokens": 1000,
        "cacheWriteTokens": 200,
    }

    path, headers, body = stub.requests[0]
    assert path == "/v1/messages"
    assert "sk-test-not-a-key" in (headers.get("x-api-key") or headers["authorization"])
    assert body["model"] == "claude-opus-5-5"
    assert "Italian" in body["system"]
    assert {tool["name"] for tool in body["tools"]} == {
        "get_manifest_schema",
        "list_modalities",
        "list_annotation_types",
        "get_template",
        "validate_manifest",
    }
    assert body["messages"] == [
        {"role": "user", "content": [{"type": "text", "text": DESCRIPTION}]}
    ]

    # The browser answers the call; the thinking block goes back unchanged.
    stub.replies.append((200, anthropic_message([{"type": "text", "text": "Done."}], "end_turn")))
    second = await project.admin.post(
        f"{project.url}/llm/describe",
        json={
            "messages": [
                FIRST,
                {
                    "role": "assistant",
                    "content": answer["content"],
                    "providerState": answer["providerState"],
                },
                {
                    "role": "user",
                    "content": [{"type": "tool-result", "toolUseId": "toolu_1", "content": "[]"}],
                },
            ]
        },
    )
    assert second.status_code == 200, second.text
    assert second.json()["stop"] == "end"
    sent = stub.requests[1][2]["messages"]
    assert sent[1] == {"role": "assistant", "content": answer["providerState"]}
    assert sent[2]["content"] == [
        {"type": "tool_result", "tool_use_id": "toolu_1", "content": "[]", "is_error": False}
    ]
    # Prompts are never logged.
    assert DESCRIPTION not in caplog.text and "Looking." not in caplog.text


async def test_an_openai_compatible_turn(project: ProjectSetup, stub: Stub, configure: Any) -> None:
    configure(**openai_settings(stub), llm_token_limit_field="max_completion_tokens")  # noqa: S106
    stub.replies.append(
        (
            200,
            {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "call_1",
                                    "type": "function",
                                    "function": {
                                        "name": "list_annotation_types",
                                        "arguments": '{"refs": ["ygg.segmentation.labelmap@1"]}',
                                    },
                                },
                                {
                                    "id": "call_2",
                                    "type": "function",
                                    "function": {"name": "get_template", "arguments": "{oops"},
                                },
                            ],
                        },
                    }
                ],
                "usage": {"prompt_tokens": 50, "completion_tokens": 9},
            },
        )
    )
    turn = await project.admin.post(f"{project.url}/llm/describe", json={"messages": [FIRST]})
    assert turn.status_code == 200, turn.text
    answer = turn.json()
    assert answer["stop"] == "tool-use"
    assert "providerState" not in answer or answer["providerState"] is None
    assert answer["content"] == [
        {
            "type": "tool-use",
            "id": "call_1",
            "name": "list_annotation_types",
            "input": {"refs": ["ygg.segmentation.labelmap@1"]},
        },
        # Arguments that are not a JSON object: the browser answers with an error.
        {"type": "tool-use", "id": "call_2", "name": "get_template", "input": None},
    ]
    path, headers, body = stub.requests[0]
    assert path == "/v1/chat/completions"
    assert headers["authorization"] == "Bearer test-token"
    assert body["max_completion_tokens"] == 16000 and "max_tokens" not in body
    assert body["messages"][0]["role"] == "system"
    assert body["tools"][0]["type"] == "function"

    stub.replies.append(
        (200, {"choices": [{"finish_reason": "stop", "message": {"content": "Summary."}}]})
    )
    second = await project.admin.post(
        f"{project.url}/llm/describe",
        json={
            "messages": [
                FIRST,
                {"role": "assistant", "content": answer["content"]},
                {
                    "role": "user",
                    "content": [
                        {"type": "tool-result", "toolUseId": "call_1", "content": "{}"},
                        {
                            "type": "tool-result",
                            "toolUseId": "call_2",
                            "content": "not JSON",
                            "isError": True,
                        },
                    ],
                },
            ]
        },
    )
    assert second.status_code == 200, second.text
    assert second.json()["content"] == [{"type": "text", "text": "Summary."}]
    sent = stub.requests[1][2]["messages"]
    assert [m["role"] for m in sent] == ["system", "user", "assistant", "tool", "tool"]
    assert sent[2]["tool_calls"][1]["function"]["arguments"] == "{}"
    assert sent[4] == {"role": "tool", "tool_call_id": "call_2", "content": "Error: not JSON"}


@pytest.mark.parametrize(
    ("status", "code", "kind"),
    [(401, 502, "llm-misconfigured"), (429, 503, "llm-busy"), (400, 502, "llm-failed")],
)
async def test_provider_failures_name_the_kind_only(
    project: ProjectSetup, stub: Stub, configure: Any, status: int, code: int, kind: str
) -> None:
    configure(**openai_settings(stub))
    stub.replies.append((status, {"error": {"message": f"echo: {DESCRIPTION}"}}))
    failed = await project.admin.post(f"{project.url}/llm/describe", json={"messages": [FIRST]})
    assert failed.status_code == code and problem_type(failed) == kind
    assert DESCRIPTION not in failed.text


async def test_anthropic_failures_too(project: ProjectSetup, stub: Stub, configure: Any) -> None:
    configure(**anthropic_settings(stub))
    stub.replies.append((401, {"type": "error", "error": {"type": "authentication_error"}}))
    failed = await project.admin.post(f"{project.url}/llm/describe", json={"messages": [FIRST]})
    assert failed.status_code == 502 and problem_type(failed) == "llm-misconfigured"


async def test_turns_per_day_are_limited(project: ProjectSetup, stub: Stub, configure: Any) -> None:
    configure(**openai_settings(stub), llm_turns_per_day=1)
    reply = {"choices": [{"finish_reason": "stop", "message": {"content": "Hi."}}]}
    stub.replies.extend([(200, reply), (200, reply)])
    first = await project.admin.post(f"{project.url}/llm/describe", json={"messages": [FIRST]})
    assert first.status_code == 200
    second = await project.admin.post(f"{project.url}/llm/describe", json={"messages": [FIRST]})
    assert second.status_code == 429 and problem_type(second) == "rate-limited"
    assert len(stub.requests) == 1


async def test_conversations_are_checked(project: ProjectSetup, stub: Stub, configure: Any) -> None:
    configure(**openai_settings(stub), llm_max_turns=2)
    url = f"{project.url}/llm/describe"
    call = {"type": "tool-use", "id": "c1", "name": "get_template", "input": {}}
    result = {"type": "tool-result", "toolUseId": "c1", "content": "[]"}
    assistant_first = await project.admin.post(
        url, json={"messages": [{"role": "assistant", "content": [{"type": "text", "text": "x"}]}]}
    )
    assert problem_type(assistant_first) == "conversation-invalid"
    unanswered = await project.admin.post(
        url,
        json={
            "messages": [
                FIRST,
                {"role": "assistant", "content": [call]},
                {"role": "user", "content": [{"type": "text", "text": "and?"}]},
            ]
        },
    )
    assert problem_type(unanswered) == "conversation-invalid"
    too_long = await project.admin.post(
        url,
        json={
            "messages": [
                FIRST,
                {"role": "assistant", "content": [call]},
                {"role": "user", "content": [result]},
                {"role": "assistant", "content": [{**call, "id": "c2"}]},
                {"role": "user", "content": [{**result, "toolUseId": "c2"}]},
            ]
        },
    )
    assert too_long.status_code == 409 and problem_type(too_long) == "too-many-turns"
    assert stub.requests == []


async def test_anthropic_state_holds_its_own_blocks_only(
    project: ProjectSetup, stub: Stub, configure: Any
) -> None:
    configure(**anthropic_settings(stub))
    refused = await project.admin.post(
        f"{project.url}/llm/describe",
        json={
            "messages": [
                FIRST,
                {"role": "assistant", "content": [], "providerState": [{"type": "image"}]},
                {"role": "user", "content": [{"type": "text", "text": "more"}]},
            ]
        },
    )
    assert refused.status_code == 422 and problem_type(refused) == "invalid-provider-state"
    assert stub.requests == []


async def test_other_projects_are_not_found(
    project: ProjectSetup, stub: Stub, configure: Any
) -> None:
    configure(**openai_settings(stub))
    stranger = await project.admin.post(
        "/v1/projects/00000000-0000-7000-8000-000000000000/llm/describe",
        json={"messages": [FIRST]},
    )
    assert stranger.status_code == 404
    assert stub.requests == []


def test_settings_need_a_model_and_an_anthropic_key() -> None:
    with pytest.raises(ValidationError, match="YGG_LLM_MODEL"):
        Settings(llm_provider="openai", **REQUIRED)
    with pytest.raises(ValidationError, match="YGG_LLM_API_KEY"):
        Settings(llm_provider="anthropic", llm_model="claude-opus-5-5", **REQUIRED)
    # A local OpenAI-compatible server may need no key.
    assert Settings(llm_provider="openai", llm_model="m", **REQUIRED).llm_api_key is None


async def test_each_purpose_has_its_own_prompt_and_tools(
    project: ProjectSetup, stub: Stub, configure: Any
) -> None:
    configure(**anthropic_settings(stub))
    for _ in range(3):
        stub.replies.append((200, anthropic_message([{"type": "text", "text": "ok"}], "end_turn")))
    changing = await project.admin.post(
        f"{project.url}/llm/guide", json={"messages": [GUIDE_FIRST], "mode": "changing"}
    )
    assert changing.status_code == 200, changing.text
    texts = await project.admin.post(
        f"{project.url}/llm/texts",
        json={"messages": [FIRST], "kind": "translate", "locale": "it"},
    )
    assert texts.status_code == 200, texts.text
    guidelines = await project.admin.post(
        f"{project.url}/llm/texts", json={"messages": [FIRST], "kind": "guidelines"}
    )
    assert guidelines.status_code == 200, guidelines.text

    bodies = [body for _, _, body in stub.requests]
    assert "change assistant of Yggdrasil" in bodies[0]["system"]
    assert [tool["name"] for tool in bodies[0]["tools"]] == [t.name for t in guide.CHANGE_TOOLS]
    assert "translate each field" in bodies[1]["system"] and "Italian" in bodies[1]["system"]
    assert [tool["name"] for tool in bodies[1]["tools"]] == ["write_texts"]
    assert "draft the missing guidelines" in bodies[2]["system"]
    assert "English" in bodies[2]["system"]
    bad_kind = await project.admin.post(
        f"{project.url}/llm/texts", json={"messages": [FIRST], "kind": "anything"}
    )
    assert bad_kind.status_code == 422
    assert len(stub.requests) == 3


async def test_the_benchmark_turn_calls_once_without_retries(
    stub: Stub, settings: Settings
) -> None:
    """The describe benchmark's command-line turn (`ygg_api.llm.bench`): the server's prompt and
    tools, and no SDK retry, since a retried call may be billed twice."""
    configured = settings.model_copy(update=anthropic_settings(stub))
    request = bench.BenchRequest.model_validate({"messages": [FIRST]})
    stub.replies.append((200, anthropic_message([{"type": "text", "text": "Done."}], "end_turn")))
    turn = await bench.run_turn(configured, request)
    assert turn.stop == "end" and turn.usage.input_tokens == 120
    body = stub.requests[0][2]
    assert body["system"] == describe.system_prompt("en")
    assert [tool["name"] for tool in body["tools"]] == [tool.name for tool in describe.TOOLS]

    stub.replies.append((529, {"type": "error", "error": {"type": "overloaded_error"}}))
    with pytest.raises(ProblemError) as busy:
        await bench.run_turn(configured, request)
    assert busy.value.slug == "llm-busy"
    assert len(stub.requests) == 2  # one call, not retried
    with pytest.raises(ProblemError) as off:
        await bench.run_turn(settings, request)
    assert off.value.slug == "assistant-off"


# --- The guided setup's assistant (`guide`) -------------------------------------------------------

GUIDE_FIRST = {
    "role": "user",
    "content": [{"type": "text", "text": "<person>CT scans, outline the liver.</person>"}],
}


def sse(*events: tuple[str | None, dict[str, Any] | str]) -> str:
    """Server-sent events as a provider writes them."""
    out = []
    for name, data in events:
        line = data if isinstance(data, str) else json.dumps(data)
        out.append((f"event: {name}\n" if name else "") + f"data: {line}\n\n")
    return "".join(out)


def read_events(text: str) -> list[tuple[str, Any]]:
    events = []
    for chunk in text.strip().split("\n\n"):
        lines = dict(line.split(": ", 1) for line in chunk.splitlines())
        events.append((lines["event"], json.loads(lines["data"])))
    return events


def openai_chunk(delta: dict[str, Any], finish: str | None = None) -> dict[str, Any]:
    return {"choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}


def test_the_guide_tools_and_knowledge_come_from_the_generated_files() -> None:
    """The tools are the browser's typed operations (generated, `make gen`), the folders and the
    two acts; the Details stage's operation is not among them; the knowledge is in the prompt."""
    names = [tool.name for tool in guide.TOOLS]
    assert {
        "add_modality",
        "add_task",
        "set_reading_plan",
        "divide_work",
        "connect_model",
        "ask_question",
        "say",
    } <= set(names)
    assert "set_settings" not in names
    for tool in guide.TOOLS:
        if tool.name not in ("ask_question", "say"):
            assert "stated" in tool.input_schema["required"]
        # How things are marked on the image is asked of the person, not chosen for them.
        assert ("shapes" in tool.input_schema.get("required", [])) == (tool.name == "add_task")
    prompt = guide.system_prompt("it")
    assert "Italian" in prompt and "ygg.segmentation.labelmap@1" in prompt
    assert "Canonical encodings" in prompt and "<person>" in prompt


def test_changing_a_published_project_has_its_own_prompt_and_says_where_else() -> None:
    """The same tools and rules on marking; what happens to saved annotations is not the model's,
    and what the conversation does not change is said with the screens where it is."""
    creating, changing = guide.system_prompt("en"), guide.system_prompt("en", "changing")
    # The knowledge that follows both prompts mentions the setup assistant itself.
    assert creating.startswith("You are the setup assistant of Yggdrasil")
    assert changing.startswith("You are the change assistant of Yggdrasil")
    assert "Saved annotations are not yours to decide" in changing
    for shared in ("How things are marked", "Never repeat or summarise the list", "patient data"):
        assert shared in creating and shared in changing
    assert guide.tools("creating") == guide.TOOLS
    # The folders and the models of a published project have their own pages.
    assert [tool.name for tool in guide.CHANGE_TOOLS] == [
        tool.name for tool in guide.TOOLS if tool.name not in ("divide_work", "connect_model")
    ]
    places = {
        tool.name for tool in guide.CHANGE_TOOLS if "places" in tool.input_schema["properties"]
    }
    assert places == {"say"}
    assert not any("places" in tool.input_schema["properties"] for tool in guide.TOOLS)


async def test_a_guide_turn_streams_from_an_openai_compatible_provider(
    project: ProjectSetup, stub: Stub, configure: Any, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    configure(**openai_settings(stub))
    call = {"index": 0, "id": "call_1", "type": "function"}
    stub.replies.append(
        (
            200,
            sse(
                (None, openai_chunk({"role": "assistant", "content": "Liver "})),
                (None, openai_chunk({"content": "outlines."})),
                (None, openai_chunk({"tool_calls": [{**call, "function": {"name": "say"}}]})),
                (
                    None,
                    openai_chunk({"tool_calls": [{"index": 0, "function": {"arguments": '{"te'}}]}),
                ),
                (
                    None,
                    openai_chunk(
                        {"tool_calls": [{"index": 0, "function": {"arguments": 'xt": "Hi."}'}}]},
                        "tool_calls",
                    ),
                ),
                (None, {"choices": [], "usage": {"prompt_tokens": 40, "completion_tokens": 7}}),
                (None, "[DONE]"),
            ),
        )
    )
    answer = await project.admin.post(
        f"{project.url}/llm/guide", json={"messages": [GUIDE_FIRST], "stream": True}
    )
    assert answer.status_code == 200, answer.text
    assert answer.headers["content-type"].startswith("text/event-stream")
    events = read_events(answer.text)
    assert events[:5] == [
        ("text", {"text": "Liver "}),
        ("text", {"text": "outlines."}),
        ("tool", {"index": 0, "id": "call_1", "name": "say"}),
        ("input", {"index": 0, "delta": '{"te'}),
        ("input", {"index": 0, "delta": 'xt": "Hi."}'}),
    ]
    name, turn = events[-1]
    assert name == "turn"
    assert turn["stop"] == "tool-use"
    assert turn["content"] == [
        {"type": "text", "text": "Liver outlines."},
        {"type": "tool-use", "id": "call_1", "name": "say", "input": {"text": "Hi."}},
    ]
    assert turn["usage"] == {
        "inputTokens": 40,
        "outputTokens": 7,
        "cacheReadTokens": 0,
        "cacheWriteTokens": 0,
    }
    body = stub.requests[0][2]
    assert body["stream"] is True
    assert "setup assistant" in body["messages"][0]["content"]
    assert {tool["function"]["name"] for tool in body["tools"]} == guide.TOOL_NAMES
    assert "outline the liver" not in caplog.text


async def test_a_provider_that_does_not_stream_still_answers(
    project: ProjectSetup, stub: Stub, configure: Any
) -> None:
    """An OpenAI-compatible server or proxy that ignores `stream` answers one completion: it
    becomes the turn. Without `stream`, the route answers JSON as the other purposes."""
    configure(**openai_settings(stub))
    reply = {"choices": [{"finish_reason": "stop", "message": {"content": "Which images?"}}]}
    stub.replies.extend([(200, reply), (200, reply)])
    streamed = await project.admin.post(
        f"{project.url}/llm/guide", json={"messages": [GUIDE_FIRST], "stream": True}
    )
    assert read_events(streamed.text) == [
        (
            "turn",
            {
                "content": [{"type": "text", "text": "Which images?"}],
                "stop": "end",
                "usage": {
                    "inputTokens": 0,
                    "outputTokens": 0,
                    "cacheReadTokens": 0,
                    "cacheWriteTokens": 0,
                },
            },
        )
    ]
    whole = await project.admin.post(f"{project.url}/llm/guide", json={"messages": [GUIDE_FIRST]})
    assert whole.status_code == 200 and whole.json()["content"][0]["text"] == "Which images?"


async def test_a_guide_turn_streams_from_anthropic(
    project: ProjectSetup, stub: Stub, configure: Any
) -> None:
    configure(**anthropic_settings(stub))
    start = anthropic_message([], None)  # type: ignore[arg-type]
    stub.replies.append(
        (
            200,
            sse(
                ("message_start", {"type": "message_start", "message": start}),
                (
                    "content_block_start",
                    {
                        "type": "content_block_start",
                        "index": 0,
                        "content_block": {
                            "type": "tool_use",
                            "id": "toolu_1",
                            "name": "say",
                            "input": {},
                        },
                    },
                ),
                (
                    "content_block_delta",
                    {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "input_json_delta", "partial_json": '{"text": "Hel'},
                    },
                ),
                (
                    "content_block_delta",
                    {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "input_json_delta", "partial_json": 'lo."}'},
                    },
                ),
                ("content_block_stop", {"type": "content_block_stop", "index": 0}),
                (
                    "message_delta",
                    {
                        "type": "message_delta",
                        "delta": {"stop_reason": "tool_use", "stop_sequence": None},
                        "usage": {"output_tokens": 12},
                    },
                ),
                ("message_stop", {"type": "message_stop"}),
            ),
        )
    )
    answer = await project.admin.post(
        f"{project.url}/llm/guide", json={"messages": [GUIDE_FIRST], "stream": True, "locale": "it"}
    )
    assert answer.status_code == 200, answer.text
    events = read_events(answer.text)
    assert events[:3] == [
        ("tool", {"index": 0, "id": "toolu_1", "name": "say"}),
        ("input", {"index": 0, "delta": '{"text": "Hel'}),
        ("input", {"index": 0, "delta": 'lo."}'}),
    ]
    name, turn = events[-1]
    assert name == "turn" and turn["stop"] == "tool-use"
    assert turn["content"] == [
        {"type": "tool-use", "id": "toolu_1", "name": "say", "input": {"text": "Hello."}}
    ]
    assert turn["providerState"][0]["type"] == "tool_use"
    body = stub.requests[0][2]
    assert body["stream"] is True and "Italian" in body["system"]


async def test_a_failure_while_streaming_is_a_problem_event(
    project: ProjectSetup, stub: Stub, configure: Any
) -> None:
    configure(**openai_settings(stub))
    stub.replies.append((429, {"error": {"message": "echo: the liver"}}))
    answer = await project.admin.post(
        f"{project.url}/llm/guide", json={"messages": [GUIDE_FIRST], "stream": True}
    )
    assert answer.status_code == 200
    [(name, problem)] = read_events(answer.text)
    assert name == "problem"
    assert problem["type"] == "urn:ygg:problem:llm-busy" and problem["status"] == 503
    assert "liver" not in answer.text


async def test_the_guide_refuses_what_is_not_its_own(
    project: ProjectSetup, stub: Stub, configure: Any
) -> None:
    """A tool outside the purpose (the Privacy decision's settings) may only be answered as an
    error: a conversation that carried one out is refused before any provider call."""
    configure(**openai_settings(stub))
    call = {
        "type": "tool-use",
        "id": "c1",
        "name": "set_settings",
        "input": {"retentionMonths": 12},
    }
    carried_out = {"type": "tool-result", "toolUseId": "c1", "content": "Applied."}
    refused = await project.admin.post(
        f"{project.url}/llm/guide",
        json={
            "messages": [
                GUIDE_FIRST,
                {"role": "assistant", "content": [call]},
                {"role": "user", "content": [carried_out]},
            ]
        },
    )
    assert refused.status_code == 422 and problem_type(refused) == "tool-not-allowed"
    assert stub.requests == []
    stub.replies.append(
        (200, {"choices": [{"finish_reason": "stop", "message": {"content": "Ok."}}]})
    )
    answered_as_error = await project.admin.post(
        f"{project.url}/llm/guide",
        json={
            "messages": [
                GUIDE_FIRST,
                {"role": "assistant", "content": [call]},
                {
                    "role": "user",
                    "content": [{**carried_out, "content": "Not yours.", "isError": True}],
                },
            ]
        },
    )
    assert answered_as_error.status_code == 200, answered_as_error.text
    stranger = await project.admin.post(
        "/v1/projects/00000000-0000-7000-8000-000000000000/llm/guide",
        json={"messages": [GUIDE_FIRST]},
    )
    assert stranger.status_code == 404
    assert len(stub.requests) == 1


async def test_the_guide_benchmark_turn_uses_the_guide_prompt(
    stub: Stub, settings: Settings
) -> None:
    configured = settings.model_copy(update=openai_settings(stub))
    stub.replies.append(
        (200, {"choices": [{"finish_reason": "stop", "message": {"content": "Ok."}}]})
    )
    request = bench.BenchRequest.model_validate({"messages": [GUIDE_FIRST], "purpose": "guide"})
    turn = await bench.run_turn(configured, request)
    assert turn.stop == "end"
    body = stub.requests[0][2]
    assert body["messages"][0]["content"] == guide.system_prompt("en")
