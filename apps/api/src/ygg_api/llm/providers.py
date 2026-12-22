"""Provider adapters: Anthropic's Messages API (its SDK) and OpenAI-compatible chat completions.

Each takes the system prompt, the tools and the conversation (`turns.ConversationMessage`) and
returns one `AssistantTurn` (`complete`), or streams it as it is written (`stream`): the text and
the tools' arguments in pieces, then the whole turn. A provider or proxy that answers a streamed
request in one piece is read as such. Failures become problems that name the kind of failure
only: the provider's error bodies may quote the prompt, so they are neither logged nor passed on.
The Anthropic SDK's own OpenTelemetry spans and DEBUG logs are off (architecture §7, §40).
"""

import json
import logging
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any, Literal, cast

import anthropic
import httpx2
from anthropic.types import MessageParam, ToolParam

from ygg_api.errors import ProblemError
from ygg_api.llm.turns import (
    AssistantTurn,
    Block,
    ConversationMessage,
    Stop,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    Usage,
)
from ygg_api.settings import Settings

logger = logging.getLogger(__name__)
# The SDK logs whole requests, prompts included, at DEBUG; `configure_logging` says so too.
logging.getLogger("anthropic").setLevel(logging.WARNING)

ANTHROPIC_BASE_URL = "https://api.anthropic.com"
OPENAI_BASE_URL = "https://api.openai.com/v1"

ANTHROPIC_STATE_TYPES = frozenset({"text", "tool_use", "thinking", "redacted_thinking"})
"""Content blocks an assistant message's `providerState` may hold for Anthropic."""


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    input_schema: dict[str, Any]


def base_url(settings: Settings) -> str:
    default = ANTHROPIC_BASE_URL if settings.llm_provider == "anthropic" else OPENAI_BASE_URL
    return (settings.llm_base_url or default).rstrip("/")


class ProviderFailure(ProblemError):
    """A provider call that failed: the problem the route answers with, plus what the console's
    connection test reports (`kind`: `timeout`, `unreachable`, `busy`, `misconfigured` or
    `failed`; the provider's HTTP status, when it answered)."""

    def __init__(
        self, status: int, slug: str, detail: str, *, kind: str, upstream: int | None
    ) -> None:
        super().__init__(status, slug, detail)
        self.kind = kind
        self.upstream = upstream


def _failed(kind: str, status: int | None = None) -> ProviderFailure:
    # The class of failure and the provider's status code, never its body.
    logger.warning("LLM call failed", extra={"kind": kind, "status": status})
    match kind:
        case "timeout":
            return ProviderFailure(
                504,
                "llm-timeout",
                "The language model did not answer in time.",
                kind=kind,
                upstream=status,
            )
        case "busy":
            return ProviderFailure(
                503,
                "llm-busy",
                "The language model is busy or over its quota; try later.",
                kind=kind,
                upstream=status,
            )
        case "misconfigured":
            return ProviderFailure(
                502,
                "llm-misconfigured",
                "The language model refused the server's credentials or model; tell the operator.",
                kind=kind,
                upstream=status,
            )
        case _:
            return ProviderFailure(
                502, "llm-failed", "The language model call failed.", kind=kind, upstream=status
            )


def _kind_of_status(status: int) -> str:
    if status in (401, 403, 404):
        return "misconfigured"
    if status in (408, 429, 503, 529):
        return "busy"
    return "failed"


async def complete(
    settings: Settings,
    system: str,
    tools: list[Tool],
    messages: list[ConversationMessage],
    *,
    retries: int = 1,
) -> AssistantTurn:
    """One turn with the configured provider. `retries`: how often the Anthropic SDK retries a
    timeout, a 429 or a 5xx (the describe benchmark passes 0: a retry may be billed twice)."""
    if settings.llm_provider == "anthropic":
        return await _anthropic(settings, system, tools, messages, retries)
    return await _openai(settings, system, tools, messages)


@dataclass(frozen=True)
class StreamEvent:
    """A piece of a streamed turn. `text`: `{"text"}`, more of the model's text; `tool`:
    `{"index", "id", "name"}`, a tool call starts; `input`: `{"index", "delta"}`, more of that
    call's arguments (JSON text, whole only once the call ends); `turn`: the whole
    `AssistantTurn`, last."""

    event: Literal["text", "tool", "input", "turn"]
    data: dict[str, Any]


def _turn_event(turn: AssistantTurn) -> StreamEvent:
    return StreamEvent("turn", turn.model_dump(mode="json", by_alias=True, exclude_none=True))


async def stream(
    settings: Settings,
    system: str,
    tools: list[Tool],
    messages: list[ConversationMessage],
) -> AsyncIterator[StreamEvent]:
    """One turn with the configured provider, streamed. When the streamed call fails before
    anything arrived (a proxy that does not stream), the turn is asked for once in one piece."""
    started = False
    try:
        pieces = (
            _anthropic_stream(settings, system, tools, messages)
            if settings.llm_provider == "anthropic"
            else _openai_stream(settings, system, tools, messages)
        )
        async for event in pieces:
            started = True
            yield event
    except ProviderFailure as failure:
        if started or failure.kind != "failed":
            raise
        yield _turn_event(await complete(settings, system, tools, messages, retries=0))


# --- Anthropic --------------------------------------------------------------------------------


def _anthropic_content(message: ConversationMessage) -> list[dict[str, Any]]:
    if message.role == "assistant" and message.provider_state is not None:
        for state in message.provider_state:
            if state.get("type") not in ANTHROPIC_STATE_TYPES:
                raise ProblemError(422, "invalid-provider-state", "Unexpected provider state.")
        return message.provider_state
    content: list[dict[str, Any]] = []
    for block in message.content:
        match block:
            case TextBlock():
                content.append({"type": "text", "text": block.text})
            case ToolUseBlock():
                content.append(
                    {
                        "type": "tool_use",
                        "id": block.id,
                        "name": block.name,
                        "input": block.input or {},
                    }
                )
            case ToolResultBlock():
                content.append(
                    {
                        "type": "tool_result",
                        "tool_use_id": block.tool_use_id,
                        "content": block.content,
                        "is_error": block.is_error,
                    }
                )
    return content


ANTHROPIC_STOPS: dict[str | None, Stop] = {
    "tool_use": "tool-use",
    "max_tokens": "max-tokens",
    "refusal": "refusal",
}


def _anthropic_client(settings: Settings, retries: int) -> anthropic.AsyncAnthropic:
    if settings.llm_api_key is None:  # the settings check it
        raise _failed("misconfigured")
    return anthropic.AsyncAnthropic(
        api_key=settings.llm_api_key.get_secret_value(),
        base_url=base_url(settings),
        timeout=float(settings.llm_timeout_seconds),
        max_retries=retries,
        open_telemetry=False,
    )


def _anthropic_request(
    settings: Settings, system: str, tools: list[Tool], messages: list[ConversationMessage]
) -> dict[str, Any]:
    if settings.llm_model is None:  # the settings check it
        raise _failed("misconfigured")
    return {
        "model": settings.llm_model,
        "max_tokens": settings.llm_max_tokens,
        "system": system,
        # A purpose without tools sends none: a tool choice needs tools.
        "tools": [
            ToolParam(
                name=tool.name,
                description=tool.description,
                input_schema=cast(Any, tool.input_schema),
            )
            for tool in tools
        ]
        if tools
        else anthropic.omit,
        "tool_choice": {"type": "auto"} if tools else anthropic.omit,
        # The system prompt, tools and earlier turns repeat every turn of the loop.
        "cache_control": {"type": "ephemeral"},
        "messages": [
            cast(MessageParam, {"role": message.role, "content": _anthropic_content(message)})
            for message in messages
        ],
    }


def _anthropic_failure(exc: anthropic.APIError) -> ProviderFailure:
    if isinstance(exc, anthropic.APITimeoutError):
        return _failed("timeout")
    if isinstance(exc, anthropic.APIConnectionError):
        return _failed("unreachable")
    if isinstance(exc, anthropic.APIStatusError):
        return _failed(_kind_of_status(exc.status_code), exc.status_code)
    return _failed("failed")


async def _anthropic(
    settings: Settings,
    system: str,
    tools: list[Tool],
    messages: list[ConversationMessage],
    retries: int,
) -> AssistantTurn:
    request = _anthropic_request(settings, system, tools, messages)
    client = _anthropic_client(settings, retries)
    try:
        async with client:
            response = await client.messages.create(**request)
    except anthropic.APIError as exc:
        raise _anthropic_failure(exc) from exc
    try:
        return _anthropic_turn(response)
    except ValueError as exc:  # a block this gateway cannot pass on
        raise _failed("failed") from exc


async def _anthropic_stream(
    settings: Settings,
    system: str,
    tools: list[Tool],
    messages: list[ConversationMessage],
) -> AsyncIterator[StreamEvent]:
    request = _anthropic_request(settings, system, tools, messages)
    client = _anthropic_client(settings, 1)
    try:
        async with client, client.messages.stream(**request) as pieces:
            async for event in pieces:
                if event.type == "content_block_start" and event.content_block.type == "tool_use":
                    block = event.content_block
                    yield StreamEvent(
                        "tool", {"index": event.index, "id": block.id, "name": block.name}
                    )
                elif event.type == "content_block_delta":
                    if event.delta.type == "text_delta":
                        yield StreamEvent("text", {"text": event.delta.text})
                    elif event.delta.type == "input_json_delta":
                        yield StreamEvent(
                            "input", {"index": event.index, "delta": event.delta.partial_json}
                        )
            response = await pieces.get_final_message()
    except anthropic.APIError as exc:
        raise _anthropic_failure(exc) from exc
    try:
        turn = _anthropic_turn(response)
    except ValueError as exc:
        raise _failed("failed") from exc
    yield _turn_event(turn)


def _anthropic_turn(response: anthropic.types.Message) -> AssistantTurn:
    content: list[Block] = []
    state: list[dict[str, Any]] = []
    for block in response.content:
        state.append(block.to_dict())
        if block.type == "text":
            content.append(TextBlock(type="text", text=block.text))
        elif block.type == "tool_use":
            arguments = block.input if isinstance(block.input, dict) else None
            content.append(
                ToolUseBlock(type="tool-use", id=block.id, name=block.name, input=arguments)
            )
    cache_read = response.usage.cache_read_input_tokens or 0
    cache_write = response.usage.cache_creation_input_tokens or 0
    return AssistantTurn(
        content=content,
        stop=ANTHROPIC_STOPS.get(response.stop_reason, "end"),
        provider_state=state,
        usage=Usage(
            input_tokens=response.usage.input_tokens + cache_read + cache_write,
            output_tokens=response.usage.output_tokens,
            cache_read_tokens=cache_read,
            cache_write_tokens=cache_write,
        ),
    )


# --- OpenAI-compatible ------------------------------------------------------------------------


def _openai_messages(system: str, messages: list[ConversationMessage]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = [{"role": "system", "content": system}]
    for message in messages:
        if message.role == "assistant":
            text = "".join(b.text for b in message.content if isinstance(b, TextBlock))
            calls = [
                {
                    "id": b.id,
                    "type": "function",
                    "function": {"name": b.name, "arguments": json.dumps(b.input or {})},
                }
                for b in message.content
                if isinstance(b, ToolUseBlock)
            ]
            entry: dict[str, Any] = {"role": "assistant", "content": text or None}
            if calls:
                entry["tool_calls"] = calls
            out.append(entry)
            continue
        # Tool results first: they must follow the assistant message that called the tools.
        for block in message.content:
            if isinstance(block, ToolResultBlock):
                content = f"Error: {block.content}" if block.is_error else block.content
                out.append({"role": "tool", "tool_call_id": block.tool_use_id, "content": content})
        text = "\n\n".join(b.text for b in message.content if isinstance(b, TextBlock))
        if text:
            out.append({"role": "user", "content": text})
    return out


OPENAI_STOPS: dict[str | None, Stop] = {
    "tool_calls": "tool-use",
    "length": "max-tokens",
    "content_filter": "refusal",
}


def _arguments(raw: object) -> dict[str, Any] | None:
    if not isinstance(raw, str):
        return None
    try:
        value = json.loads(raw or "{}")
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _openai_request(
    settings: Settings, system: str, tools: list[Tool], messages: list[ConversationMessage]
) -> tuple[dict[str, str], dict[str, Any]]:
    headers = {"content-type": "application/json"}
    if settings.llm_api_key is not None:
        headers["authorization"] = f"Bearer {settings.llm_api_key.get_secret_value()}"
    body: dict[str, Any] = {
        "model": settings.llm_model,
        "messages": _openai_messages(system, messages),
        settings.llm_token_limit_field: settings.llm_max_tokens,
    }
    if tools:  # OpenAI refuses an empty tool list
        body["tools"] = [
            {
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.input_schema,
                },
            }
            for tool in tools
        ]
        body["tool_choice"] = "auto"
    return headers, body


def _openai_turn(data: Any) -> AssistantTurn:
    """A chat completion as a turn; `_failed("failed")` when it is not one."""
    try:
        choice = data["choices"][0]
        message = choice["message"]
        content: list[Block] = []
        if isinstance(message.get("content"), str) and message["content"]:
            content.append(TextBlock(type="text", text=message["content"]))
        for call in message.get("tool_calls") or []:
            function = call["function"]
            content.append(
                ToolUseBlock(
                    type="tool-use",
                    id=str(call["id"]),
                    name=str(function["name"]),
                    input=_arguments(function.get("arguments")),
                )
            )
        stop = OPENAI_STOPS.get(choice.get("finish_reason"), "end")
        if any(isinstance(block, ToolUseBlock) for block in content):
            stop = "tool-use"
        usage = data.get("usage") or {}
        return AssistantTurn(
            content=content,
            stop=stop,
            usage=Usage(
                input_tokens=int(usage.get("prompt_tokens") or 0),
                output_tokens=int(usage.get("completion_tokens") or 0),
            ),
        )
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise _failed("failed") from exc


async def _openai(
    settings: Settings, system: str, tools: list[Tool], messages: list[ConversationMessage]
) -> AssistantTurn:
    headers, body = _openai_request(settings, system, tools, messages)
    try:
        async with httpx2.AsyncClient(timeout=float(settings.llm_timeout_seconds)) as client:
            response = await client.post(
                f"{base_url(settings)}/chat/completions", headers=headers, json=body
            )
    except httpx2.TimeoutException as exc:
        raise _failed("timeout") from exc
    except httpx2.TransportError as exc:
        raise _failed("unreachable") from exc
    except httpx2.HTTPError as exc:
        raise _failed("failed") from exc
    if response.status_code != 200:
        raise _failed(_kind_of_status(response.status_code), response.status_code)
    try:
        data = response.json()
    except ValueError as exc:
        raise _failed("failed") from exc
    return _openai_turn(data)


async def _openai_stream(
    settings: Settings, system: str, tools: list[Tool], messages: list[ConversationMessage]
) -> AsyncIterator[StreamEvent]:
    headers, body = _openai_request(settings, system, tools, messages)
    body["stream"] = True
    text: list[str] = []
    calls: dict[int, dict[str, str]] = {}
    finish: str | None = None
    usage: Any = None
    whole: Any = None
    try:
        async with (
            httpx2.AsyncClient(timeout=float(settings.llm_timeout_seconds)) as client,
            client.stream(
                "POST", f"{base_url(settings)}/chat/completions", headers=headers, json=body
            ) as response,
        ):
            if response.status_code != 200:
                raise _failed(_kind_of_status(response.status_code), response.status_code)
            if "text/event-stream" not in response.headers.get("content-type", ""):
                # Not streamed (a server or proxy that ignores `stream`): one completion.
                whole = json.loads(await response.aread())
            else:
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    payload = line[5:].strip()
                    if payload == "[DONE]":
                        break
                    chunk = json.loads(payload)
                    usage = chunk.get("usage") or usage
                    for choice in chunk.get("choices") or []:
                        delta = choice.get("delta") or {}
                        piece = delta.get("content")
                        if isinstance(piece, str) and piece:
                            text.append(piece)
                            yield StreamEvent("text", {"text": piece})
                        for call in delta.get("tool_calls") or []:
                            index = int(call.get("index", 0))
                            function = call.get("function") or {}
                            slot = calls.get(index)
                            if slot is None:
                                slot = calls[index] = {
                                    "id": str(call.get("id") or f"call_{index}"),
                                    "name": str(function.get("name") or ""),
                                    "arguments": "",
                                }
                                yield StreamEvent(
                                    "tool", {"index": index, "id": slot["id"], "name": slot["name"]}
                                )
                            arguments = function.get("arguments")
                            if isinstance(arguments, str) and arguments:
                                slot["arguments"] += arguments
                                yield StreamEvent("input", {"index": index, "delta": arguments})
                        finish = choice.get("finish_reason") or finish
    except httpx2.TimeoutException as exc:
        raise _failed("timeout") from exc
    except httpx2.TransportError as exc:
        raise _failed("unreachable") from exc
    except httpx2.HTTPError as exc:
        raise _failed("failed") from exc
    except (ValueError, TypeError, AttributeError) as exc:  # not JSON, or not chunks
        raise _failed("failed") from exc
    if whole is None:
        whole = {
            "choices": [
                {
                    "finish_reason": finish,
                    "message": {
                        "content": "".join(text) or None,
                        "tool_calls": [
                            {
                                "id": slot["id"],
                                "function": {"name": slot["name"], "arguments": slot["arguments"]},
                            }
                            for _, slot in sorted(calls.items())
                        ],
                    },
                }
            ],
            "usage": usage,
        }
    yield _turn_event(_openai_turn(whole))
