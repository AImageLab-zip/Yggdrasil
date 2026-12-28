/**
 * The suite's stand-in LLM provider (OpenAI-compatible chat completions), which the suite's API
 * is configured with (`env.ts`): the browser tests never call a real provider. Playwright starts
 * it once for the whole run (`playwright.config.ts`), so specs in parallel workers share it. It
 * answers each purpose by its system prompt, deterministically, streamed when asked (`stream`),
 * and records every chat: `GET /chats` lists them (`{ purpose, chat }`), for the specs to check
 * what a provider sees.
 *
 *   node e2e/llm-stub.ts   (port LLM_STUB_PORT, `GET /health` once it listens)
 */
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { LLM_STUB_PORT } from "./env.ts";

export type Purpose = "describe" | "texts" | "guide" | "change";

export interface Chat {
  messages: { role: string; content: string | null; tool_call_id?: string }[];
  model: string;
  tools?: unknown[];
  stream?: boolean;
}

const TEMPLATE = JSON.parse(
  readFileSync(new URL("../../../specs/templates/forms-only.json", import.meta.url), "utf8"),
) as { tasks: { name: string }[] } & Record<string, unknown>;

export const SUMMARY = "Drafted a forms-only project with two timepoints.";
/** What the guide says first to a sentence about the liver, streamed in pieces. */
export const GUIDE_SAYS = "Abdominal CT, with the liver and tumours outlined by your readers.";
export const GUIDE_REASON = "Two readers per scan let you measure their agreement.";

function purposeOf(chat: Chat): Purpose {
  const system = chat.messages[0]?.content ?? "";
  if (system.includes("Your job: turn the researcher's description")) return "describe";
  if (system.includes("write the texts of an imaging")) return "texts";
  if (system.includes("You are the setup assistant of Yggdrasil")) return "guide";
  if (system.includes("You are the change assistant of Yggdrasil")) return "change";
  throw new Error("a purpose this stand-in does not know");
}

interface Call {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

interface Answer {
  readonly content?: string;
  readonly calls?: readonly Call[];
}

/** Why it proposes the model that helps (`guided-models.spec.ts`). */
export const MODEL_REASON = "One click outlines the liver, for readers to correct.";
/** What it says of a row it is asked about, whose card the page then opens. */
export const GUIDE_EXPLAINS = "Readers draw two lines across a lesion, and get both lengths.";

/**
 * The guide: a sentence about the liver gets its stated changes and one listed row that fits; one
 * about cells, which does not say how to mark them, a task that names every way that serves; a
 * question about diameters, the row that explains them; going on to who reads, one proposal.
 */
function guide(chat: Chat): Answer {
  const first = chat.messages[1]?.content ?? "";
  // Its changes made, it has nothing to add.
  if (chat.messages.some((message) => message.role === "tool")) return {};
  if (first.includes('The person went on to "models"')) {
    const model = /- (m[0-9]+): Click helper/.exec(first)?.[1];
    const input = { model, stated: false, reason: MODEL_REASON };
    return model ? { calls: [{ id: "g7", name: "connect_model", input }] } : {};
  }
  if (first.includes('The person went on to "')) {
    return first.includes('The person went on to "readers"') && first.includes('"outlines"')
      ? {
          calls: [
            {
              id: "g4",
              name: "set_reading_plan",
              input: {
                task: "outlines",
                plan: { kind: "n-independent", n: 2 },
                stated: false,
                reason: GUIDE_REASON,
              },
            },
          ],
        }
      : {};
  }
  if (/The person wrote: <person>[^<]*diameters/i.test(first)) {
    const input = { text: GUIDE_EXPLAINS, row: "ygg.geometry.bidirectional@1" };
    return { calls: [{ id: "g6", name: "say", input }] };
  }
  if (/The person wrote: <person>[^<]*cells/i.test(first)) {
    return {
      calls: [
        { id: "c1", name: "add_modality", input: { plugin: "ygg.image2d@1", stated: true } },
        {
          id: "c2",
          name: "add_task",
          input: {
            type: "ygg.geometry.polygon@1",
            name: "Cells",
            items: ["Pyramidal", "Interneuron", "Glia"],
            stated: true,
            shapes: ["ygg.geometry.polygon@1", "ygg.geometry.point@1", "ygg.geometry.box@1"],
          },
        },
      ],
    };
  }
  if (/The person wrote: <person>[^<]*liver/i.test(first)) {
    return {
      calls: [
        { id: "g1", name: "say", input: { text: GUIDE_SAYS } },
        { id: "g2", name: "add_modality", input: { plugin: "ygg.volume@1", stated: true } },
        {
          id: "g3",
          name: "add_task",
          input: {
            type: "ygg.segmentation.labelmap@1",
            name: "Outlines",
            items: ["Liver", "Tumour"],
            shapes: ["ygg.segmentation.labelmap@1"],
            stated: true,
          },
        },
      ],
    };
  }
  return {
    calls: [
      {
        id: "g5",
        name: "ask_question",
        input: {
          decision: "images",
          question: "Which images will your readers look at?",
          options: [{ label: "CT" }, { label: "MRI" }],
          multiple: true,
        },
      },
    ],
  };
}

/** What the change assistant says of people, whom it does not manage. */
export const CHANGE_SAYS = "People and their roles are managed on the People page.";

/** Changing a published project (`change-project.spec.ts`): one stated change a sentence. */
function change(chat: Chat): Answer {
  const said =
    /The person wrote: <person>([^<]*)</.exec(chat.messages[1]?.content ?? "")?.[1] ?? "";
  const one = (name: string, input: unknown): Answer => ({ calls: [{ id: "h1", name, input }] });
  if (/necrosis/i.test(said)) {
    return one("add_items", { task: "lesions", items: ["Necrosis"], stated: true });
  }
  if (/remove nodule/i.test(said)) {
    return one("remove_items", { task: "lesions", items: ["nodule"], stated: true });
  }
  if (/remove .*finding/i.test(said)) {
    return one("remove_task", { task: "finding", stated: true });
  }
  if (/invite/i.test(said)) return one("say", { text: CHANGE_SAYS, places: ["people"] });
  return one("ask_question", { decision: "marks", question: "Which task do you mean?" });
}

function answer(purpose: Purpose, chat: Chat): Answer {
  const tools = chat.messages.filter((m) => m.role === "tool").length;
  switch (purpose) {
    case "describe":
      // First the modalities, then a manifest to validate, then the summary.
      if (tools === 0) return { calls: [{ id: "call-1", name: "list_modalities", input: {} }] };
      if (tools === 1) {
        return {
          calls: [{ id: "call-2", name: "validate_manifest", input: { manifest: TEMPLATE } }],
        };
      }
      return { content: SUMMARY };
    case "texts":
      return {
        calls: [
          {
            id: "call-1",
            name: "write_texts",
            input: { texts: [{ pointer: "/tasks/1/name", text: "Qualità della vita" }] },
          },
        ],
      };
    case "guide":
      return guide(chat);
    case "change":
      // Its changes made, it has nothing to add.
      return tools === 0 ? change(chat) : {};
  }
}

const USAGE = { prompt_tokens: 1000, completion_tokens: 100 };

function reply(response: ServerResponse, { content, calls = [] }: Answer): void {
  const message = {
    role: "assistant",
    content: content ?? null,
    ...(calls.length > 0 && {
      tool_calls: calls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.input) },
      })),
    }),
  };
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      choices: [{ finish_reason: calls.length > 0 ? "tool_calls" : "stop", message }],
      usage: USAGE,
    }),
  );
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** As a provider streams: text and arguments in pieces, a `say` slowly enough to be seen. */
async function stream(response: ServerResponse, { content, calls = [] }: Answer): Promise<void> {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (delta: unknown, finish: string | null = null, usage?: unknown) =>
    response.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`,
    );
  if (content) for (const piece of content.match(/.{1,12}/gs) ?? []) send({ content: piece });
  for (const [index, call] of calls.entries()) {
    send({
      tool_calls: [
        { index, id: call.id, type: "function", function: { name: call.name, arguments: "" } },
      ],
    });
    const json = JSON.stringify(call.input);
    const pieces = call.name === "say" ? (json.match(/.{1,8}/gs) ?? []) : [json];
    for (const piece of pieces) {
      send({ tool_calls: [{ index, function: { arguments: piece } }] });
      if (call.name === "say") await pause(120);
    }
  }
  send({}, calls.length > 0 ? "tool_calls" : "stop", USAGE);
  response.end("data: [DONE]\n\n");
}

const chats: { purpose: Purpose; chat: Chat }[] = [];

/** The chats the stand-in answered so far, in order. */
export async function stubChats(purpose: Purpose): Promise<Chat[]> {
  const response = await fetch(`http://127.0.0.1:${LLM_STUB_PORT}/chats`);
  const all = (await response.json()) as { purpose: Purpose; chat: Chat }[];
  return all.filter((entry) => entry.purpose === purpose).map((entry) => entry.chat);
}

const serve = () =>
  createServer((request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(request.url === "/chats" ? JSON.stringify(chats) : "{}");
      return;
    }
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const chat = JSON.parse(body) as Chat;
      const purpose = purposeOf(chat);
      chats.push({ purpose, chat });
      const answered = answer(purpose, chat);
      if (chat.stream) void stream(response, answered);
      else reply(response, answered);
    });
  }).listen(LLM_STUB_PORT, "127.0.0.1");

// Imported by the specs for its constants and `stubChats`; run, it serves.
if (import.meta.main) serve();
