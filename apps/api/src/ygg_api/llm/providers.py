"""Provider adapters: Anthropic's Messages API (its SDK) and OpenAI-compatible chat completions.

Each takes the system prompt, the tools and the conversation (`turns.ConversationMessage`) and
returns one `AssistantTurn`. Failures become problems that name the kind of failure only: the
provider's error bodies may quote the prompt, so they are neither logged nor passed on. The
Anthropic SDK's own OpenTelemetry spans and DEBUG logs are off (architecture §7, §40).
"""

import json
import logging
from dataclasses import dataclass
from typing import Any, cast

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


async def _anthropic(
    settings: Settings,
    system: str,
    tools: list[Tool],
    messages: list[ConversationMessage],
    retries: int,
) -> AssistantTurn:
    if settings.llm_api_key is None or settings.llm_model is None:  # the settings check both
        raise _failed("misconfigured")
    client = anthropic.AsyncAnthropic(
        api_key=settings.llm_api_key.get_secret_value(),
        base_url=base_url(settings),
        timeout=float(settings.llm_timeout_seconds),
        max_retries=retries,
        open_telemetry=False,
    )
    try:
        async with client:
            response = await client.messages.create(
                model=settings.llm_model,
                max_tokens=settings.llm_max_tokens,
                system=system,
                # A purpose without tools sends none: a tool choice needs tools.
                tools=[
                    ToolParam(
                        name=tool.name,
                        description=tool.description,
                        input_schema=cast(Any, tool.input_schema),
                    )
                    for tool in tools
                ]
                if tools
                else anthropic.omit,
                tool_choice={"type": "auto"} if tools else anthropic.omit,
                # The system prompt, tools and earlier turns repeat every turn of the loop.
                cache_control={"type": "ephemeral"},
                messages=[
                    cast(
                        MessageParam,
                        {"role": message.role, "content": _anthropic_content(message)},
                    )
                    for message in messages
                ],
            )
    except anthropic.APITimeoutError as exc:
        raise _failed("timeout") from exc
    except anthropic.APIConnectionError as exc:
        raise _failed("unreachable") from exc
    except anthropic.APIStatusError as exc:
        raise _failed(_kind_of_status(exc.status_code), exc.status_code) from exc
    except anthropic.APIError as exc:
        raise _failed("failed") from exc
    try:
        return _anthropic_turn(response)
    except ValueError as exc:  # a block this gateway cannot pass on
        raise _failed("failed") from exc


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


async def _openai(
    settings: Settings, system: str, tools: list[Tool], messages: list[ConversationMessage]
) -> AssistantTurn:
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
