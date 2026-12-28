/**
 * The scripted conversation driver: the project's set-up without a language model, and the lead
 * into each stage with one. It walks the five decisions in order and asks one short question at
 * each; what can be done there is the screen's own list (`stages.ts`, `StageList.tsx`), whose rows
 * apply typed operations at once with Undo. Deterministic: the same draft, memory and answer
 * always give the same turns.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import { parseManifest } from "../canonical.ts";
import { applyOperation, MARK_TYPES, type ReadingPlan } from "../operations.ts";
import {
  type Answer,
  type ConversationDriver,
  type ConversationSink,
  chosenOptions,
  type DecisionId,
  type DriverContext,
  type ProposedOperation,
  type Question,
  type Say,
  stageOf,
} from "./driver.ts";
import type { GuidedMessageKey } from "./messages.ts";

const say = (m: GuidedMessageKey, v?: Record<string, string | number>): Say =>
  v ? { m, v } : { m };

interface DraftShape {
  modalities: { id: string; plugin: string }[];
  tasks: {
    id: string;
    type: string;
    level?: string;
    modality?: string;
    readers?: number;
    correction?: boolean;
    name?: unknown;
    config?: { labels?: { id: string; name?: unknown }[] };
  }[];
  structure?: { clinicalForm?: unknown[] };
}

function shape(text: string): DraftShape {
  const parsed = (parseManifest(text) ?? {}) as Partial<DraftShape>;
  return {
    modalities: Array.isArray(parsed.modalities) ? parsed.modalities : [],
    tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
    ...(parsed.structure && { structure: parsed.structure }),
  };
}

/** Names typed one per line (or separated by commas or semicolons), trimmed, once each. */
export function parseNames(text: string): string[] {
  const names: string[] = [];
  for (const part of text.split(/[\n,;]+/)) {
    const name = part.trim().replace(/\s+/g, " ").slice(0, 200);
    if (name && !names.some((n) => n.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  return names.slice(0, 50);
}

/**
 * Tasks a reading plan applies to: every task but those of a region and the
 * confidence questions (they follow their own).
 */
export function readTasks<
  T extends { readonly level?: string; readonly confidenceOf?: string },
>(draft: { readonly tasks: readonly T[] }): T[] {
  return draft.tasks.filter((task) => task.level !== "region" && task.confidenceOf === undefined);
}

/** Whether the draft already says how its tasks are read (a template, the full editor). */
export function readingSet(text: string): boolean {
  return shape(text).tasks.some((task) => task.readers !== undefined || task.correction === true);
}

// --- Marking another way ------------------------------------------------------------------------

/** Each way to mark, with what the reader does and what comes out of it. */
const SHAPES: Readonly<Record<string, { label: GuidedMessageKey; help: GuidedMessageKey }>> = {
  "ygg.geometry.point@1": { label: "shape.point", help: "shape.point.help" },
  "ygg.geometry.box@1": { label: "shape.box", help: "shape.box.help" },
  "ygg.geometry.polygon@1": { label: "shape.outline", help: "shape.outline.help" },
  "ygg.segmentation.labelmap@1": { label: "shape.mask", help: "shape.mask.help" },
};

const withType = (operation: ProposedOperation, type: string): ProposedOperation => ({
  name: operation.name,
  input: { ...(operation.input as object), type },
});

/** Those of `types` that `operation` (a task added or changed) can take on this draft. */
export function shapesFor(
  operation: ProposedOperation,
  types: readonly string[],
  text: string,
  registry: PluginRegistry,
): string[] {
  return [...new Set(types)].filter((type) => {
    if (!(type in SHAPES)) return false;
    return applyOperation(text, operation.name, withType(operation, type).input, { registry })
      .applied;
  });
}

/**
 * How things are to be marked: each way is different work and gives different data, so the person
 * chooses. The answer carries out `operation` with the type chosen: at once, or as a proposal when
 * the rest of it was inferred (`chosen` false).
 */
export function shapeQuestion(
  operation: ProposedOperation,
  types: readonly string[],
  names: readonly string[],
  context: Pick<DriverContext, "format">,
  {
    chosen = true,
    recommended,
    reason,
  }: { chosen?: boolean; recommended?: string; reason?: string } = {},
): Question {
  const things = context.format({ list: names.map((plain) => ({ plain })) });
  return {
    key: "marks.shape",
    decision: "marks",
    text: say("q.shape", { things }),
    help: say(operation.name === "update_task" ? "q.shape.changeHelp" : "q.shape.help"),
    options: types.flatMap((type) => {
      const shape = SHAPES[type];
      if (!shape) return [];
      return {
        id: type,
        label: say(shape.label),
        help: say(shape.help),
        ...(type === recommended && { recommended: true }),
      };
    }),
    context: {
      operation: operation.name,
      input: JSON.stringify(operation.input),
      ...(!chosen && { inferred: "true" }),
      ...(reason && { reason }),
    },
  };
}

/** The drawn tasks that could be marked another way, with the ways they could change to. */
export function changeableShapes(context: Pick<DriverContext, "text" | "registry">) {
  return shape(context.text).tasks.flatMap((task) => {
    if (!(task.type in SHAPES)) return [];
    const operation: ProposedOperation = { name: "update_task", input: { task: task.id } };
    const types = shapesFor(
      operation,
      MARK_TYPES.filter((type) => type !== task.type),
      context.text,
      context.registry,
    );
    return types.length > 0 ? [{ task, operation, types }] : [];
  });
}

/** What a question about a task names: its labels, or the task itself when they are many or none. */
export const thingsOf = (labels: readonly string[], task: { id: string; name?: unknown }) =>
  labels.length > 0 && labels.length <= 5 ? labels : [plainName(task)];

const plainName = (item: { id: string; name?: unknown }) =>
  typeof item.name === "string" ? item.name : item.id;

// --- Stages -------------------------------------------------------------------------------------

const STAGE_QUESTIONS: Readonly<
  Record<DecisionId, { text: GuidedMessageKey; help: GuidedMessageKey }>
> = {
  images: { text: "q.images", help: "q.images.help" },
  marks: { text: "q.marks", help: "q.marks.help" },
  readers: { text: "q.readers", help: "q.readers.help" },
  models: { text: "q.models", help: "q.models.help" },
  privacy: { text: "q.privacy", help: "q.privacy.help" },
};

/** With no model that fits, the Models stage says so instead of asking. */
function modelsQuestion(decision: DecisionId, { models }: DriverContext) {
  if (decision !== "models" || models.some(({ fits }) => fits)) return undefined;
  return models.length > 0
    ? ({ text: "q.models.apart", help: "q.models.apartHelp" } as const)
    : ({ text: "q.models.none", help: "q.models.noneHelp" } as const);
}

/** The question a stage starts with; the screen's list under it is what answers it. */
export function stageQuestion(decision: DecisionId, context: DriverContext): Question {
  const { text, help } = modelsQuestion(decision, context) ?? STAGE_QUESTIONS[decision];
  return {
    key: `stage.${decision}`,
    decision,
    text: say(text),
    help: say(help),
  };
}

function doneQuestion(): Question {
  return {
    key: "done",
    decision: "privacy",
    text: say("q.done"),
    help: say("q.done.help"),
    options: [{ id: "review", label: say("done.review"), help: say("done.review.help") }],
  };
}

/** Leads into the stage the conversation is at, once: its question, or the review's. */
export function lead(context: DriverContext, sink: ConversationSink): void {
  const stage = stageOf(context.memory) ?? "done";
  if (context.memory.led === stage) return;
  sink.ask(stage === "done" ? doneQuestion() : stageQuestion(stage, context));
  sink.remember({ ...context.memory, led: stage });
}

/** The person's answer as the driver's turns: how a task is marked. */
export function receive(answer: Answer, sink: ConversationSink): void {
  if (answer.kind === "text" || answer.key !== "marks.shape") return;
  const [type] = chosenOptions(answer);
  const name = answer.context?.operation;
  if (!type || (name !== "add_task" && name !== "update_task")) return;
  const input: unknown = JSON.parse(answer.context?.input ?? "{}");
  const reason = answer.context?.reason;
  sink.propose({
    decision: "marks",
    chosen: answer.context?.inferred !== "true",
    operations: [withType({ name, input }, type)],
    ...(reason && { reason: { plain: reason } }),
  });
}

/** The reading plan for every task the plan applies to. */
export function planOperations(plan: ReadingPlan, text: string): ProposedOperation[] {
  return readTasks(shape(text)).map((task) => ({
    name: "set_reading_plan",
    input: { task: task.id, plan },
  }));
}

/** The scripted driver: the questions above, nothing typed freely. */
export function scriptedDriver(): ConversationDriver {
  return {
    acceptsText: false,
    async next(context, sink) {
      lead(context, sink);
    },
    async receive(answer, _context, sink) {
      receive(answer, sink);
    },
    async reopen(decision, context, sink) {
      sink.ask(stageQuestion(decision, context));
      sink.remember({ ...context.memory, stage: decision, led: decision });
    },
  };
}
