"""The LLM gateway's routes (architecture §40, spec §11, §13, §20).

`GET /v1/llm` tells the web app whether the assistant is on and where its text goes. Every route
reads the endpoint as it applies now (`instance.installation`: the console's Settings, else the
environment), so a change applies without a restart. Each other
route runs one turn of one purpose: the browser sends the conversation, the server adds that
purpose's own system prompt and tools, calls the provider and returns the model's answer.

- `POST /v1/projects/{id}/llm/describe`: "Describe your project" (manifest editors);
- `POST /v1/projects/{id}/llm/edit`: change the manifest draft by instruction (manifest editors);
- `POST /v1/projects/{id}/llm/texts`: draft missing guidelines or translate the manifest's texts
  (manifest editors);
- `POST /v1/projects/{id}/llm/guide`: the guided project setup's assistant (manifest editors),
  which proposes typed draft operations and asks one question at a time; with `stream`, its
  answer arrives as server-sent events while the model writes it.

Project definition is the assistant's only use (owner, 2026-12-19).

Nothing of a conversation is stored or logged; only a per-account daily turn counter is kept (as
a keyed hash, like the other rate limits), shared by every purpose.
"""

import json
from collections.abc import AsyncIterator
from itertools import pairwise
from typing import Annotated, Literal

from fastapi import APIRouter
from fastapi.responses import StreamingResponse
from pydantic import Field

from ygg_api.auth import ratelimit
from ygg_api.auth.sessions import Auth, CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import Problem, ProblemError, problem_type
from ygg_api.i18n import Locale
from ygg_api.instance.installation import EffectiveLlm
from ygg_api.llm import describe, guide, providers, purposes
from ygg_api.llm.providers import Tool
from ygg_api.llm.turns import (
    AssistantTurn,
    ConversationMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
)
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

router = APIRouter(tags=["llm"])

DAY = 86_400
MAX_CONVERSATION_BYTES = 2_000_000


class AssistantInfo(ApiModel):
    enabled: bool
    """Whether the assistant is on: an endpoint set in the console's Settings, else
    `YGG_LLM_PROVIDER`."""
    provider: Literal["anthropic", "openai"] | None
    """`openai`: any OpenAI-compatible service."""
    host: str | None
    """Where the text goes: the provider's host."""
    model: str | None


@router.get("/llm")
async def get_assistant(auth: CurrentAuth, settings: EffectiveLlm) -> AssistantInfo:
    """Whether this instance has an LLM assistant, and which."""
    if settings.llm_provider is None:
        return AssistantInfo(enabled=False, provider=None, host=None, model=None)
    host = providers.base_url(settings).split("://", 1)[1].split("/", 1)[0]
    return AssistantInfo(
        enabled=True, provider=settings.llm_provider, host=host, model=settings.llm_model
    )


class Conversation(ApiModel):
    """The conversation so far, ending with the user's message or the tools' results."""

    messages: Annotated[list[ConversationMessage], Field(min_length=1, max_length=130)]
    locale: Locale = "en"
    """The language the model writes in (names, summaries, answers)."""


class GuideConversation(Conversation):
    stream: bool = False
    """Answer as server-sent events (`text/event-stream`) while the model writes: `text`, `tool`
    and `input` pieces, then `turn` (the `AssistantTurn`), or `problem` (a problem+json body)
    when the provider fails on the way."""


class TextsConversation(Conversation):
    kind: purposes.TextsKind
    """`guidelines`: draft the guidelines the fields lack; `translate`: translate the fields'
    texts into `locale`."""


def check_conversation(settings: Settings, body: Conversation) -> None:
    """Refuse a conversation the providers would refuse, or one past the turn cap."""
    messages = body.messages
    if len(json.dumps(body.model_dump(mode="json"))) > MAX_CONVERSATION_BYTES:
        raise ProblemError(413, "conversation-too-long", "The conversation is too long.")
    if sum(message.role == "assistant" for message in messages) >= settings.llm_max_turns:
        raise ProblemError(409, "too-many-turns", "This conversation reached its turn limit.")
    for index, message in enumerate(messages):
        expected = "user" if index % 2 == 0 else "assistant"
        if message.role != expected:
            raise ProblemError(
                422, "conversation-invalid", "Messages alternate, from the user first and last."
            )
        if message.role == "user":
            if not message.content or any(isinstance(b, ToolUseBlock) for b in message.content):
                raise ProblemError(422, "conversation-invalid", "Unexpected user content.")
        elif message.content and any(isinstance(b, ToolResultBlock) for b in message.content):
            raise ProblemError(422, "conversation-invalid", "Unexpected assistant content.")
        if message.role == "user" and message.provider_state is not None:
            raise ProblemError(422, "conversation-invalid", "Only assistant turns carry state.")
    # Every tool call is answered in the next message, and only those.
    for previous, message in pairwise(messages):
        if previous.role != "assistant":
            continue
        called = {b.id for b in previous.content if isinstance(b, ToolUseBlock)}
        answered = {b.tool_use_id for b in message.content if isinstance(b, ToolResultBlock)}
        if called != answered:
            raise ProblemError(
                422, "conversation-invalid", "Answer every tool call in the next message."
            )
    if messages[-1].role != "user" or (
        len(messages) == 1 and not any(isinstance(b, TextBlock) for b in messages[0].content)
    ):
        raise ProblemError(422, "conversation-invalid", "Start with the description.")


def require_assistant(settings: Settings) -> None:
    if settings.llm_provider is None:
        raise ProblemError(404, "assistant-off", "This instance has no LLM assistant.")


async def count_turn(db: Session, settings: Settings, auth: Auth) -> None:
    """Counts the turn against the account's daily limit and ends the transaction: none is
    held while the model works."""
    await ratelimit.hit(
        db, settings, "llm-turn", str(auth.user.id), settings.llm_turns_per_day, window_seconds=DAY
    )
    await db.commit()


async def run_turn(
    db: Session,
    settings: Settings,
    auth: Auth,
    body: Conversation,
    system: str,
    tools: list[Tool],
) -> AssistantTurn:
    require_assistant(settings)
    check_conversation(settings, body)
    await count_turn(db, settings, auth)
    return await providers.complete(settings, system, tools, body.messages)


@router.post("/projects/{project_id}/llm/describe")
async def describe_turn(
    body: Conversation,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT)],
    auth: CurrentAuth,
    db: Session,
    settings: EffectiveLlm,
) -> AssistantTurn:
    """One turn of "Describe your project": the model's answer to the conversation so far.
    Never send patient data: the text goes to the provider `GET /v1/llm` names."""
    return await run_turn(
        db, settings, auth, body, describe.system_prompt(body.locale), describe.TOOLS
    )


@router.post("/projects/{project_id}/llm/edit")
async def edit_turn(
    body: Conversation,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT)],
    auth: CurrentAuth,
    db: Session,
    settings: EffectiveLlm,
) -> AssistantTurn:
    """One turn of "Change by instruction": the model changes the manifest draft as the admin
    asks, with the same tools as "Describe your project". Never send patient data."""
    return await run_turn(
        db, settings, auth, body, describe.edit_prompt(body.locale), describe.TOOLS
    )


@router.post("/projects/{project_id}/llm/texts")
async def texts_turn(
    body: TextsConversation,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT)],
    auth: CurrentAuth,
    db: Session,
    settings: EffectiveLlm,
) -> AssistantTurn:
    """One turn of drafting missing guidelines or translating the manifest's texts: the model
    answers with a `write_texts` call. Never send patient data."""
    return await run_turn(
        db,
        settings,
        auth,
        body,
        purposes.texts_prompt(body.kind, body.locale),
        [purposes.WRITE_TEXTS],
    )


def _sse(event: str, data: object) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n".encode()


async def _guide_events(
    settings: Settings, system: str, messages: list[ConversationMessage]
) -> AsyncIterator[bytes]:
    try:
        async for event in providers.stream(settings, system, guide.TOOLS, messages):
            yield _sse(event.event, event.data)
    except ProblemError as problem:
        # The kind of failure only, as the JSON route answers it.
        yield _sse(
            "problem",
            Problem(
                type=problem_type(problem.slug),
                title=problem.title,
                status=problem.status,
                detail=problem.detail,
            ).model_dump(exclude_none=True),
        )


@router.post(
    "/projects/{project_id}/llm/guide",
    response_model=AssistantTurn,
    responses={200: {"content": {"text/event-stream": {"schema": {"type": "string"}}}}},
)
async def guide_turn(
    body: GuideConversation,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT)],
    auth: CurrentAuth,
    db: Session,
    settings: EffectiveLlm,
) -> AssistantTurn | StreamingResponse:
    """One turn of the guided project setup's assistant: typed draft operations (stated, or
    proposed for the person to accept), one question or one proposal at a time. Never send
    patient data. With `stream`, server-sent events instead of one JSON body."""
    require_assistant(settings)
    check_conversation(settings, body)
    guide.check_tools(body.messages)
    await count_turn(db, settings, auth)
    system = guide.system_prompt(body.locale)
    if not body.stream:
        return await providers.complete(settings, system, guide.TOOLS, body.messages)
    return StreamingResponse(
        _guide_events(settings, system, body.messages),
        media_type="text/event-stream",
        # Proxies pass each piece on as it comes (nginx reads X-Accel-Buffering).
        headers={"cache-control": "no-cache", "x-accel-buffering": "no"},
    )
