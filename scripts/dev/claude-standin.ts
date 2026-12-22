/**
 * DEVELOPMENT TOOL ONLY. Never deployed, never part of an image, never for a real installation.
 *
 * A stand-in LLM provider for trying the assistant on a development machine without an API key:
 * it serves the OpenAI-compatible chat completions API the gateway speaks (the console's
 * "custom" provider) and answers each request by running the Claude Code command line on this
 * machine (`claude -p`), which uses the developer's own Claude subscription. Tool calls are
 * translated: the request's tools go into the system prompt, the model answers with a JSON
 * envelope (`{text, tool_calls}`, enforced with `--json-schema`), which becomes the completion's
 * `content` and `tool_calls`. A streamed request (`stream: true`) gets server-sent events, but
 * only once the command line has answered in full: the pieces are the finished answer cut up, so
 * the screen shows the text growing without the model's real timing.
 *
 * Nothing is logged but one line per request (model, seconds, tool names). It listens on
 * 127.0.0.1 only and needs no key: give the console any value.
 *
 *   node scripts/dev/claude-standin.ts [--port 8790] [--model haiku] [--delay-ms 25]
 *
 * Then in the app, as a superadmin: Console → Settings → Language model → Custom, base URL
 * `http://127.0.0.1:8790/v1`, model `haiku` (any key). For the benchmarks, `YGG_LLM_PROVIDER=openai
 * YGG_LLM_BASE_URL=http://127.0.0.1:8790/v1 YGG_LLM_MODEL=haiku`.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "8790" },
    model: { type: "string", default: "haiku" },
    "delay-ms": { type: "string", default: "25" },
  },
});
const PORT = Number(values.port);
const DEFAULT_MODEL = values.model;
const DELAY = Number(values["delay-ms"]);

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  tools?: { function: { name: string; description?: string; parameters?: unknown } }[];
  stream?: boolean;
}

interface Envelope {
  text: string;
  tool_calls: { name: string; arguments: Record<string, unknown> }[];
}

const ENVELOPE_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string" },
    tool_calls: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, arguments: { type: "object" } },
        required: ["name", "arguments"],
      },
    },
  },
  required: ["text", "tool_calls"],
};

function systemPrompt(request: ChatRequest): string {
  const system = request.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content ?? "")
    .join("\n\n");
  const tools = (request.tools ?? []).map((tool) => tool.function);
  return `${system}

# How you answer here

You answer through a bridge. Your whole answer is one JSON object with two members:
- "tool_calls": the tools below that you call, in order, each as {"name": ..., "arguments": {...}} \
with arguments matching the tool's parameters. This list is how you call the tools below: they \
are all available, and the bridge carries out every call you list. Their results come back in \
the next message.
- "text": what you write as plain text besides the tool calls ("" when nothing).
Example: {"text": "", "tool_calls": [{"name": "some_tool", "arguments": {"x": 1}}]}

The tools you can call (JSON: name, description, parameters):
${JSON.stringify(tools)}
`;
}

function transcript(request: ChatRequest): string {
  const lines: string[] = [];
  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "user") lines.push(`[user]\n${message.content ?? ""}`);
    else if (message.role === "tool") {
      lines.push(`[result of tool call ${message.tool_call_id}]\n${message.content ?? ""}`);
    } else {
      const calls = (message.tool_calls ?? []).map(
        (call) => `(you called ${call.function.name} ${call.function.arguments}, id ${call.id})`,
      );
      lines.push(`[you]\n${[message.content ?? "", ...calls].filter(Boolean).join("\n")}`);
    }
  }
  return `${lines.join("\n\n")}\n\nAnswer the last message now, as the JSON object.`;
}

/** The command line's model: a Claude alias or ID, else the default. */
function modelOf(request: ChatRequest): string {
  const wanted = request.model ?? "";
  return /^(haiku|sonnet|opus|claude-[a-z0-9.-]+)$/.test(wanted) ? wanted : DEFAULT_MODEL;
}

function runClaude(request: ChatRequest): Promise<{ envelope: Envelope; usage: unknown }> {
  const dir = mkdtempSync(join(tmpdir(), "claude-standin-"));
  const promptFile = join(dir, "system.md");
  writeFileSync(promptFile, systemPrompt(request));
  const args = [
    "-p",
    "--model",
    modelOf(request),
    "--tools",
    "",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--no-session-persistence",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(ENVELOPE_SCHEMA),
    "--system-prompt-file",
    promptFile,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("claude", args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      rmSync(dir, { recursive: true, force: true });
      try {
        const result = JSON.parse(out) as {
          is_error?: boolean;
          structured_output?: Envelope;
          result?: string;
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        if (result.is_error || code !== 0) throw new Error(`claude exited ${code}`);
        const envelope =
          result.structured_output ?? (JSON.parse(result.result ?? "{}") as Envelope);
        resolve({ envelope, usage: result.usage });
      } catch (error) {
        reject(new Error(`${(error as Error).message} ${err.slice(0, 200)}`));
      }
    });
    child.stdin.end(transcript(request));
  });
}

function completion(envelope: Envelope, usage: unknown) {
  const calls = (envelope.tool_calls ?? []).map((call, index) => ({
    id: `call_${Date.now().toString(36)}_${index}`,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  }));
  const tokens = (usage ?? {}) as { input_tokens?: number; output_tokens?: number };
  return {
    calls,
    body: {
      id: `chatcmpl-standin-${Date.now()}`,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          finish_reason: calls.length > 0 ? "tool_calls" : "stop",
          message: {
            role: "assistant",
            content: envelope.text?.trim() ? envelope.text : null,
            ...(calls.length > 0 && { tool_calls: calls }),
          },
        },
      ],
      usage: {
        prompt_tokens: tokens.input_tokens ?? 0,
        completion_tokens: tokens.output_tokens ?? 0,
      },
    },
  };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The finished answer as a stream of chunks: text, then each call's arguments in pieces. */
async function stream(response: ServerResponse, envelope: Envelope, usage: unknown) {
  const { calls, body } = completion(envelope, usage);
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (delta: unknown, finish: string | null = null, extra: object = {}) =>
    response.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`,
    );
  const text = body.choices[0]?.message.content;
  if (text) {
    for (const piece of text.match(/\S+\s*/g) ?? []) {
      send({ content: piece });
      await pause(DELAY);
    }
  }
  for (const [index, call] of calls.entries()) {
    send({
      tool_calls: [
        {
          index,
          id: call.id,
          type: "function",
          function: { name: call.function.name, arguments: "" },
        },
      ],
    });
    // A few characters at a time, so a sentence inside the arguments is seen growing.
    for (const piece of call.function.arguments.match(/[\s\S]{1,6}/g) ?? []) {
      send({ tool_calls: [{ index, function: { arguments: piece } }] });
      await pause(DELAY / 2);
    }
  }
  send({}, calls.length > 0 ? "tool_calls" : "stop", { usage: body.usage });
  response.end("data: [DONE]\n\n");
}

createServer((request, response) => {
  if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
    response.writeHead(request.method === "GET" ? 200 : 404, {
      "content-type": "application/json",
    });
    response.end(
      JSON.stringify({ object: "list", data: [{ id: DEFAULT_MODEL, object: "model" }] }),
    );
    return;
  }
  let raw = "";
  request.on("data", (chunk) => {
    raw += chunk;
  });
  request.on("end", async () => {
    const started = Date.now();
    let chat: ChatRequest;
    try {
      chat = JSON.parse(raw) as ChatRequest;
    } catch {
      response.writeHead(400).end();
      return;
    }
    try {
      const { envelope, usage } = await runClaude(chat);
      const names = (envelope.tool_calls ?? []).map((call) => call.name).join(",") || "-";
      console.log(`${modelOf(chat)} ${((Date.now() - started) / 1000).toFixed(1)}s ${names}`);
      if (chat.stream) await stream(response, envelope, usage);
      else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(completion(envelope, usage).body));
      }
    } catch (error) {
      console.log(
        `failed after ${((Date.now() - started) / 1000).toFixed(1)}s: ${(error as Error).message}`,
      );
      response.writeHead(502, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "the command line failed" } }));
    }
  });
}).listen(PORT, "127.0.0.1", () => {
  console.log(`Development stand-in on http://127.0.0.1:${PORT}/v1 (claude -p, ${DEFAULT_MODEL})`);
});
