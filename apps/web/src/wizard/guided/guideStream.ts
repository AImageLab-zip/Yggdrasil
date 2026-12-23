/**
 * One turn of the guided conversation's assistant through the gateway (`POST /v1/projects/{id}/llm/guide`):
 * streamed as server-sent events, so the person sees the sentence grow, with the JSON answer as
 * the fallback when the stream cannot be read (a proxy that refuses it). Nothing is kept.
 */
import { ApiError, api } from "../../api/client.ts";
import type { Message, Turn } from "../../assistant/assistant.tsx";

/** A piece of a turn while the model writes it. */
export type GuideEvent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "tool"; readonly index: number; readonly id: string; readonly name: string }
  | { readonly kind: "input"; readonly index: number; readonly delta: string };

export interface GuideRequest {
  readonly messages: readonly Message[];
  readonly locale: "en" | "it";
  /** Changing a published project: the prompt and tools for it. */
  readonly changing: boolean;
}

/** One model call: the whole turn, with its pieces to `onEvent` as they arrive. */
export type SendGuide = (
  request: GuideRequest,
  onEvent: (event: GuideEvent) => void,
  signal?: AbortSignal,
) => Promise<Turn>;

/** Reads server-sent events from `body`, calling `onEvent` for each (name, data). */
export async function readEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (name: string, data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const flush = (chunk: string) => {
    let name = "message";
    const data: string[] = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith("event:")) name = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length > 0) onEvent(name, data.join("\n"));
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.search(/\r?\n\r?\n/);
    while (end !== -1) {
      flush(buffer.slice(0, end));
      buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, "");
      end = buffer.search(/\r?\n\r?\n/);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) flush(buffer);
}

/** A problem+json body sent as an event, as the error the JSON route would throw. */
function problemError(data: string): ApiError {
  const problem = JSON.parse(data) as { status?: number };
  return new ApiError(new Response(null, { status: problem.status ?? 502 }), problem);
}

/** The gateway's `guide` purpose for `projectId`: streamed, else one JSON answer. */
export function guideSender(projectId: string): SendGuide {
  const path = { params: { path: { project_id: projectId } } } as const;
  const body = ({ messages, locale, changing }: GuideRequest, stream: boolean) => ({
    messages: [...messages],
    locale,
    mode: changing ? ("changing" as const) : ("creating" as const),
    stream,
  });
  const whole = async (request: GuideRequest, signal?: AbortSignal): Promise<Turn> => {
    const result = await api.POST("/v1/projects/{project_id}/llm/guide", {
      ...path,
      body: body(request, false),
      signal,
    });
    if (!result.response.ok) throw new ApiError(result.response, result.error);
    return result.data as Turn;
  };
  return async (request, onEvent, signal) => {
    let result: Awaited<ReturnType<typeof api.POST>>;
    try {
      result = await api.POST("/v1/projects/{project_id}/llm/guide", {
        ...path,
        body: body(request, true),
        parseAs: "stream",
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      // The streamed request did not get through (a proxy refusing it): ask in one piece.
      return whole(request, signal);
    }
    if (!result.response.ok) throw new ApiError(result.response, result.error);
    const answer = result.data as ReadableStream<Uint8Array> | undefined;
    if (!answer) return whole(request, signal);
    if (!result.response.headers.get("content-type")?.includes("text/event-stream")) {
      return JSON.parse(await new Response(answer).text()) as Turn;
    }
    let turn: Turn | undefined;
    let failure: ApiError | undefined;
    await readEvents(answer, (name, data) => {
      if (name === "turn") turn = JSON.parse(data) as Turn;
      else if (name === "problem") failure = problemError(data);
      else if (name === "text")
        onEvent({ kind: "text", ...(JSON.parse(data) as { text: string }) });
      else if (name === "tool") {
        onEvent({
          kind: "tool",
          ...(JSON.parse(data) as { index: number; id: string; name: string }),
        });
      } else if (name === "input") {
        onEvent({ kind: "input", ...(JSON.parse(data) as { index: number; delta: string }) });
      }
    });
    if (failure) throw failure;
    if (!turn) throw new ApiError(new Response(null, { status: 502 }), undefined);
    return turn;
  };
}

/**
 * The value of string member `key` of a JSON object as far as `json`, the start of it, goes:
 * what a tool's argument reads while the model is still writing it.
 */
export function partialString(json: string, key: string): string | undefined {
  const start = new RegExp(`"${key}"\\s*:\\s*"`).exec(json);
  if (!start) return undefined;
  let out = "";
  for (let at = start.index + start[0].length; at < json.length; at++) {
    const char = json[at] as string;
    if (char === '"') return out;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = json[at + 1];
    if (next === undefined) return out;
    if (next === "u") {
      const hex = json.slice(at + 2, at + 6);
      if (hex.length < 4) return out;
      out += String.fromCharCode(Number.parseInt(hex, 16));
      at += 5;
      continue;
    }
    out += { n: "\n", t: "\t", r: "", b: "", f: "" }[next] ?? next;
    at += 1;
  }
  return out;
}
