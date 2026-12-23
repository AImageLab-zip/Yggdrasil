"""One assistant turn from the command line, for the benchmarks (architecture §40): "Describe your
project" (`apps/web/src/wizard/bench/`) and the guided setup's assistant (`purpose: "guide"`,
`apps/web/src/wizard/guided/bench/`; `mode: "changing"` for a published project). Never used by
the server.

Reads `{"messages": [...], "locale": "en", "purpose": "describe"}` (the conversation the browser
would send) on standard input and writes one JSON line: `{"turn": AssistantTurn}`, or
`{"problem": {"type", "status"}}` when the provider failed. The provider, model and key come from
the `YGG_LLM_*` settings as for the server (the key from `YGG_LLM_API_KEY_FILE`); the system
prompt and tools are the server's own. The call is made once: no SDK retry, since a retried call
may be billed twice.

Exit status: 0 a turn, 3 the provider refused the key or the model (stop the whole run), 1 any
other failure. Nothing of the conversation or the key is logged.

    uv run python -m ygg_api.llm.bench < conversation.json
"""

import asyncio
import json
import sys
from typing import Annotated, Literal

from pydantic import Field

from ygg_api.errors import ProblemError
from ygg_api.i18n import Locale
from ygg_api.llm import describe, guide, providers
from ygg_api.llm.turns import AssistantTurn, ConversationMessage
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

EXIT_MISCONFIGURED = 3


class BenchRequest(ApiModel):
    messages: Annotated[list[ConversationMessage], Field(min_length=1)]
    locale: Locale = "en"
    purpose: Literal["describe", "guide"] = "describe"
    mode: guide.Mode = "creating"


async def run_turn(settings: Settings, request: BenchRequest) -> AssistantTurn:
    if settings.llm_provider is None:
        raise ProblemError(404, "assistant-off", "Set YGG_LLM_PROVIDER and YGG_LLM_MODEL.")
    if request.purpose == "guide":
        guide.check_tools(request.messages)
        system = guide.system_prompt(request.locale, request.mode)
        tools = guide.tools(request.mode)
    else:
        system, tools = describe.system_prompt(request.locale), describe.TOOLS
    return await providers.complete(settings, system, tools, request.messages, retries=0)


def main() -> None:
    request = BenchRequest.model_validate_json(sys.stdin.buffer.read())
    try:
        turn = asyncio.run(run_turn(Settings(), request))
    except ProblemError as exc:
        print(json.dumps({"problem": {"type": exc.slug, "status": exc.status}}))
        sys.exit(EXIT_MISCONFIGURED if exc.slug == "llm-misconfigured" else 1)
    print(json.dumps({"turn": turn.model_dump(mode="json", exclude_none=True)}))


if __name__ == "__main__":
    main()
