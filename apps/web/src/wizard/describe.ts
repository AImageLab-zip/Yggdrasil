/**
 * "Describe your project" (spec §11, architecture §40): the browser's half of the LLM gateway.
 *
 * The server (`POST /v1/projects/{id}/llm/describe`) holds the system prompt and the tool
 * definitions and calls the provider, one turn per request; this module runs the tools and the
 * loop. The tools read what lives here: the plugin registry (built-in and catalog plugins), the
 * starter templates, the manifest schema and the manifest checks the wizard runs. The loop ends
 * with the last manifest the model validated, which must pass those checks: a draft for the admin
 * to review, never published on its own. Nothing here touches patient data; what is sent is the
 * admin's text and the setup draft.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import { type SchemaId, schemas } from "@yggdrasil/specs";
import type { Schemas } from "../api/client.ts";
import { blocksPublishing, type DraftProblem, parseManifest, serialize } from "./manifest.ts";
import type { StarterTemplate } from "./templates.ts";

export type Message = Schemas["ConversationMessage"];
export type Turn = Schemas["AssistantTurn"];
type Block = Message["content"][number];
type ToolUse = Extract<Block, { type: "tool-use" }>;

/** What the tools read. */
export interface DescribeContext {
  readonly registry: PluginRegistry;
  readonly templates: readonly StarterTemplate[];
  /** The draft's manifest version: every manifest the model writes gets it. */
  readonly manifestVersion: number;
  /** The wizard's checks of a draft text (`checkManifest` with the project's context). */
  readonly check: (text: string) => readonly DraftProblem[];
}

/** A manifest the model validated, in canonical text, and whether it passed. */
export interface Validated {
  readonly text: string;
  readonly valid: boolean;
}

interface ToolOutcome {
  readonly content: string;
  readonly isError: boolean;
  readonly validated?: Validated;
}

const MAX_PROBLEMS = 40;

const json = (value: unknown) => JSON.stringify(value);
const error = (content: string): ToolOutcome => ({ content, isError: true });

function schema(id: string): unknown {
  return (schemas as Readonly<Record<string, unknown>>)[id as SchemaId] ?? null;
}

/** Runs one tool call. Unknown tools and bad arguments are errors the model reads. */
export function runTool(context: DescribeContext, call: ToolUse): ToolOutcome {
  const input = call.input;
  if (input === null) return error("The arguments were not a JSON object.");
  switch (call.name) {
    case "get_manifest_schema":
      return {
        content: json({
          manifest: schema("urn:ygg:schema:manifest:1"),
          common: schema("urn:ygg:schema:common:1"),
        }),
        isError: false,
      };
    case "list_modalities":
      return {
        content: json(
          context.registry.modalities().map(({ descriptor: d }) => ({
            ref: `${d.id}@${d.version.split(".")[0]}`,
            name: d.name,
            category: d.category,
            description: d.description,
            keywords: d.keywords,
            formats: d.formats.map((format) => format.id),
            layouts: d.layouts,
            supportsSequences: d.supportsSequences ?? false,
            deid: d.deid,
          })),
        ),
        isError: false,
      };
    case "list_annotation_types": {
      const refs = input.refs;
      if (refs !== undefined && !(Array.isArray(refs) && refs.every((r) => typeof r === "string")))
        return error("`refs` must be an array of type refs.");
      const types = context.registry.annotationTypes();
      const ref = (id: string, version: string) => `${id}@${version.split(".")[0]}`;
      if (refs === undefined) {
        // A superseded type is not offered for new tasks (asked for by ref, it still answers).
        return {
          content: json(
            types
              .filter((type) => type.supersededBy === undefined)
              .map((type) => ({
                ref: ref(type.id, type.version),
                name: type.name,
                description: type.description,
                example: type.example,
                levels: type.levels,
                modalities: type.modalities ?? "any",
                geometry: type.selector.geometry,
              })),
          ),
          isError: false,
        };
      }
      const found = (refs as string[]).map((wanted) => {
        const type = context.registry.annotationType(wanted);
        if (!type) return { ref: wanted, unknown: true };
        return {
          ref: ref(type.id, type.version),
          name: type.name,
          description: type.description,
          levels: type.levels,
          modalities: type.modalities ?? "any",
          ...(type.supersededBy !== undefined && { supersededBy: type.supersededBy }),
          defaultConfig: type.defaultConfig,
          configSchema: schema(type.config.schema),
          bodySchema: schema(type.body.schema),
        };
      });
      return { content: json(found), isError: false };
    }
    case "get_template": {
      const id = input.id;
      if (id === undefined)
        return { content: json(context.templates.map((t) => ({ id: t.id }))), isError: false };
      const template = context.templates.find((t) => t.id === id);
      return template ? { content: template.text, isError: false } : error(`No template ${id}.`);
    }
    case "validate_manifest": {
      const manifest = input.manifest;
      if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest))
        return error("`manifest` must be the whole manifest, a JSON object.");
      const text = serialize({
        ...(manifest as Record<string, unknown>),
        manifestVersion: context.manifestVersion,
      });
      const problems = context.check(text).filter(blocksPublishing);
      return {
        content: json({
          valid: problems.length === 0,
          problems: problems
            .slice(0, MAX_PROBLEMS)
            .map(({ pointer, code, detail }) => ({ pointer, code, detail })),
          ...(problems.length > MAX_PROBLEMS && { more: problems.length - MAX_PROBLEMS }),
        }),
        isError: false,
        validated: { text, valid: problems.length === 0 },
      };
    }
    default:
      return error(`No tool ${call.name}.`);
  }
}

/** The first message: the description, and the draft so far when it holds anything. */
export function firstMessage(description: string, draft: string): Message {
  return { role: "user", content: [{ type: "text", text: withDraft(description, draft) }] };
}

/** A request to change the draft: the description it came from, the draft, the instruction. */
export function changeMessage(description: string, draft: string, instruction: string): Message {
  const text = [
    description.trim() && `The project, as the researcher described it:\n\n${description.trim()}`,
    `The project's current manifest draft:\n\n${draft.trim()}`,
    `Change the draft as follows, then validate it:\n\n${instruction.trim()}`,
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");
  return { role: "user", content: [{ type: "text", text }] };
}

/** "Change by instruction": the current draft and the admin's instruction. */
export function editMessage(draft: string, instruction: string): Message {
  const text = `The project's current manifest draft:\n\n${draft.trim()}\n\n---\n\nChange it as follows, then validate it:\n\n${instruction.trim()}`;
  return { role: "user", content: [{ type: "text", text }] };
}

/** Whether the draft holds anything the model should build on. */
export function draftHasContent(draft: string): boolean {
  const manifest = parseManifest(draft);
  if (!manifest) return false;
  return Object.entries(manifest).some(
    ([key, value]) =>
      key !== "manifestVersion" &&
      !(Array.isArray(value) && value.length === 0) &&
      !(typeof value === "object" && value !== null && Object.keys(value).length === 0),
  );
}

function withDraft(description: string, draft: string): string {
  if (!draftHasContent(draft)) return description.trim();
  return `${description.trim()}\n\n---\n\nThe project's manifest draft so far (keep what it sets unless the description says otherwise):\n\n${draft.trim()}`;
}

const NUDGE =
  "Before you answer, call validate_manifest with the whole manifest and fix every problem it reports until it reports none.";

export type DescribeFailure =
  | "no-manifest"
  | "max-tokens"
  | "refusal"
  | "too-many-turns"
  | "aborted";

export interface DescribeOutcome {
  /** The conversation, the model's last answer included. */
  readonly messages: readonly Message[];
  /** The last manifest the model validated, when it passed the checks. */
  readonly manifest?: string;
  readonly failure?: DescribeFailure;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
}

export interface DescribeLoop {
  readonly context: DescribeContext;
  /** One turn through the gateway. */
  readonly send: (messages: readonly Message[]) => Promise<Turn>;
  /** The tools the model is calling now, for the progress line. */
  readonly onTools?: (names: readonly string[]) => void;
  readonly signal?: AbortSignal;
  /** Turns this loop may take (the server caps a conversation too). */
  readonly maxTurns?: number;
}

/** Runs the conversation from `start` until the model is done, then returns its draft. */
export async function describe(
  loop: DescribeLoop,
  start: readonly Message[],
): Promise<DescribeOutcome> {
  const messages = [...start];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const maxTurns = loop.maxTurns ?? 14;
  let last: Validated | undefined;
  let nudged = false;
  const outcome = (failure?: DescribeFailure): DescribeOutcome => ({
    messages,
    usage,
    ...(last?.valid && !failure && { manifest: last.text }),
    ...(failure && { failure }),
  });
  for (let turns = 0; ; turns++) {
    if (loop.signal?.aborted) return outcome("aborted");
    if (turns >= maxTurns) return outcome("too-many-turns");
    const turn = await loop.send(messages);
    usage.inputTokens += turn.usage.inputTokens;
    usage.outputTokens += turn.usage.outputTokens;
    messages.push({
      role: "assistant",
      content: turn.content,
      ...(turn.providerState && { providerState: turn.providerState }),
    });
    const calls = turn.content.filter((block): block is ToolUse => block.type === "tool-use");
    if (calls.length > 0) {
      loop.onTools?.(calls.map((call) => call.name));
      const results: Block[] = calls.map((call) => {
        const result = runTool(loop.context, call);
        if (result.validated) last = result.validated;
        return {
          type: "tool-result",
          toolUseId: call.id,
          content: result.content,
          isError: result.isError,
        };
      });
      messages.push({ role: "user", content: results });
      continue;
    }
    if (turn.stop === "max-tokens") return outcome("max-tokens");
    if (turn.stop === "refusal") return outcome("refusal");
    if (last?.valid) return outcome();
    if (nudged) return outcome("no-manifest");
    nudged = true;
    messages.push({ role: "user", content: [{ type: "text", text: NUDGE }] });
  }
}
