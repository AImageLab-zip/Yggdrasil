/**
 * The scripted conversation driver: guided creation without a language model. It walks the five
 * decisions in order and asks only what is still open, with the options the installation really
 * offers: image types from the registered modality plugins, what to mark grouped by intent (each
 * intent one canonical annotation type, `specs/manifest/canonical-encodings.md`), reading plans
 * from `set_reading_plan`'s vocabulary, models from the installation's catalog. Each answer
 * becomes typed operations the person chose, applied at once with Undo. Deterministic: the same
 * draft, memory and answer always give the same turns.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import { pluginRef } from "@yggdrasil/plugin-api/refs";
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
  type QuestionOption,
  type Say,
} from "./driver.ts";
import type { GuidedMessageKey } from "./messages.ts";

/** What a person can ask readers to do, each written as one annotation type. */
export interface Intent {
  readonly id: string;
  readonly type: string;
  /** How its items are named: labels, options, levels lowest first, a measure, or none. */
  readonly items: "labels" | "options" | "levels" | "measure" | "none";
  readonly group: "image" | "answer" | "time";
  /** The task's name when the person gives none. */
  readonly name: GuidedMessageKey;
  readonly label: GuidedMessageKey;
  readonly help: GuidedMessageKey;
  /** The follow-up question for its names (none for a note). */
  readonly question?: GuidedMessageKey;
  readonly namesLabel?: GuidedMessageKey;
  readonly placeholder?: GuidedMessageKey;
  /** Whether the names question also asks the task's own name (the question readers answer). */
  readonly asksName?: boolean;
}

export const INTENTS: readonly Intent[] = [
  {
    id: "outline",
    type: "ygg.segmentation.labelmap@1",
    items: "labels",
    group: "image",
    name: "intent.outline.name",
    label: "intent.outline",
    help: "intent.outline.help",
    question: "intent.outline.question",
    namesLabel: "intent.outline.names",
    placeholder: "intent.outline.placeholder",
  },
  {
    id: "boxes",
    type: "ygg.geometry.box@1",
    items: "labels",
    group: "image",
    name: "intent.boxes.name",
    label: "intent.boxes",
    help: "intent.boxes.help",
    question: "intent.boxes.question",
    namesLabel: "intent.boxes.names",
    placeholder: "intent.boxes.placeholder",
  },
  {
    id: "points",
    type: "ygg.geometry.point@1",
    items: "labels",
    group: "image",
    name: "intent.points.name",
    label: "intent.points",
    help: "intent.points.help",
    question: "intent.points.question",
    namesLabel: "intent.points.names",
    placeholder: "intent.points.placeholder",
  },
  {
    id: "classify",
    type: "ygg.classification.single@1",
    items: "options",
    group: "answer",
    name: "intent.classify.name",
    label: "intent.classify",
    help: "intent.classify.help",
    question: "intent.classify.question",
    namesLabel: "intent.classify.names",
    placeholder: "intent.classify.placeholder",
    asksName: true,
  },
  {
    id: "grade",
    type: "ygg.classification.ordinal@1",
    items: "levels",
    group: "answer",
    name: "intent.grade.name",
    label: "intent.grade",
    help: "intent.grade.help",
    question: "intent.grade.question",
    namesLabel: "intent.grade.names",
    placeholder: "intent.grade.placeholder",
    asksName: true,
  },
  {
    id: "measure",
    type: "ygg.value.number@1",
    items: "measure",
    group: "answer",
    name: "intent.measure.name",
    label: "intent.measure",
    help: "intent.measure.help",
    question: "intent.measure.question",
  },
  {
    id: "note",
    type: "ygg.value.text@1",
    items: "none",
    group: "answer",
    name: "intent.note.name",
    label: "intent.note",
    help: "intent.note.help",
  },
  {
    id: "phases",
    type: "ygg.temporal.phases@1",
    items: "labels",
    group: "time",
    name: "intent.phases.name",
    label: "intent.phases",
    help: "intent.phases.help",
    question: "intent.phases.question",
    namesLabel: "intent.phases.names",
    placeholder: "intent.phases.placeholder",
  },
  {
    id: "moments",
    type: "ygg.temporal.frame-tag@1",
    items: "labels",
    group: "time",
    name: "intent.moments.name",
    label: "intent.moments",
    help: "intent.moments.help",
    question: "intent.moments.question",
    namesLabel: "intent.moments.names",
    placeholder: "intent.moments.placeholder",
  },
  {
    id: "events",
    type: "ygg.signal.event@1",
    items: "labels",
    group: "time",
    name: "intent.events.name",
    label: "intent.events",
    help: "intent.events.help",
    question: "intent.events.question",
    namesLabel: "intent.events.names",
    placeholder: "intent.events.placeholder",
  },
];

const GROUPS: Readonly<Record<Intent["group"], GuidedMessageKey>> = {
  image: "group.image",
  answer: "group.answer",
  time: "group.time",
};

/** The reading plans offered as quick answers, in `set_reading_plan`'s vocabulary. */
export const PLANS: readonly {
  readonly id: string;
  readonly plan: ReadingPlan;
  readonly label: GuidedMessageKey;
  readonly help: GuidedMessageKey;
}[] = [
  { id: "one", plan: { kind: "one-reader" }, label: "plan.one", help: "plan.one.help" },
  {
    id: "two",
    plan: { kind: "n-independent", n: 2 },
    label: "plan.two",
    help: "plan.two.help",
  },
  {
    id: "everyone",
    plan: { kind: "everyone" },
    label: "plan.everyone",
    help: "plan.everyone.help",
  },
  {
    id: "share",
    plan: { kind: "overlap", percent: 20 },
    label: "plan.share",
    help: "plan.share.help",
  },
];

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
    split?: unknown;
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

/** The modality entries whose plugin offers annotation type `type`. */
function entriesOffering(draft: DraftShape, type: string, registry: PluginRegistry) {
  return draft.modalities.filter((entry) =>
    registry.modality(entry.plugin)?.descriptor.annotationTypes.includes(type),
  );
}

/**
 * The intents this draft can take: those a modality entry's plugin offers, and those answered per
 * patient (a forms-only project has no viewer).
 */
export function offeredIntents(text: string, registry: PluginRegistry): Intent[] {
  const draft = shape(text);
  return INTENTS.filter((intent) => {
    const type = registry.annotationType(intent.type);
    if (!type) return false;
    return (
      entriesOffering(draft, intent.type, registry).length > 0 || type.levels.includes("patient")
    );
  });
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

/** Tasks a reading plan applies to: every task but those of a region (they follow their own). */
function readTasks(draft: DraftShape) {
  return draft.tasks.filter((task) => task.level !== "region");
}

/** Whether the draft already says how its tasks are read (a template, the full editor). */
export function readingSet(text: string): boolean {
  return shape(text).tasks.some(
    (task) => task.readers !== undefined || task.split !== undefined || task.correction === true,
  );
}

/** The tasks a correction stage fits after several readers: outlines (masks). */
function correctable(draft: DraftShape) {
  return readTasks(draft).filter((task) => task.type.startsWith("ygg.segmentation."));
}

// --- Questions --------------------------------------------------------------------------------

/**
 * One line on what each built-in image type holds, shorter than the plugin's description (which
 * a tile would wrap over several lines); a catalog plugin shows its own description.
 */
const IMAGE_HINTS: Readonly<Record<string, GuidedMessageKey>> = {
  "ygg.volume": "image.volume",
  "ygg.image2d": "image.image2d",
  "ygg.video": "image.video",
  "ygg.slide": "image.slide",
  "ygg.ultrasound": "image.ultrasound",
  "ygg.mesh": "image.mesh",
  "ygg.signal": "image.signal",
  "ygg.forms": "image.forms",
};

/**
 * Image types that cannot go with others: a project of clinical forms has no images, so it is
 * chosen on its own.
 */
const ALONE: ReadonlySet<string> = new Set(["ygg.forms"]);

function imagesQuestion(context: DriverContext): Question {
  const draft = shape(context.text);
  const options: QuestionOption[] = context.registry.modalities().map((plugin) => {
    const ref = pluginRef(plugin.descriptor);
    return {
      id: ref,
      label: { modality: ref, part: "name" },
      ...(ALONE.has(plugin.descriptor.id) && { exclusive: true }),
      ...(IMAGE_HINTS[plugin.descriptor.id]
        ? { help: say(IMAGE_HINTS[plugin.descriptor.id] as GuidedMessageKey) }
        : plugin.descriptor.description !== undefined && {
            help: { modality: ref, part: "description" } as Say,
          }),
    };
  });
  return {
    key: "images",
    decision: "images",
    text: say(draft.modalities.length > 0 ? "q.images.more" : "q.images"),
    help: say("q.images.help"),
    options,
    // One project can hold several kinds (a CT, X-rays and clinical photos): each is an entry.
    multiple: true,
  };
}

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

/**
 * Whether readers can paint the mask task `id` (the last one without it): on a volume, or on one
 * image. A mask of a whole series that is not a volume has no grid to paint on.
 */
function paintable(text: string, id: unknown, registry: PluginRegistry): boolean {
  const { modalities, tasks } = shape(text);
  const task = tasks.find((candidate) => candidate.id === id) ?? tasks.at(-1);
  if (!task || !registry.annotationType(task.type)?.labelmap || task.level !== "series")
    return true;
  const entry = modalities.find((candidate) => candidate.id === task.modality);
  const plugin = entry && registry.modality(entry.plugin);
  return plugin?.descriptor.coordinateSpaces.includes("voxel") ?? false;
}

/** Those of `types` that `operation` (a task added or changed) can take on this draft. */
export function shapesFor(
  operation: ProposedOperation,
  types: readonly string[],
  text: string,
  registry: PluginRegistry,
): string[] {
  return [...new Set(types)].filter((type) => {
    if (!(type in SHAPES)) return false;
    const { input } = withType(operation, type);
    const result = applyOperation(text, operation.name, input, { registry });
    return (
      result.applied && paintable(result.manifest, (input as { task?: unknown }).task, registry)
    );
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
  context: DriverContext,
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
function changeableShapes(context: DriverContext) {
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

/** The option of the marks question that changes how a task's things are marked. */
const CHANGE_SHAPE = "shape:";

function marksQuestion(context: DriverContext): Question {
  const draft = shape(context.text);
  return {
    key: "marks",
    decision: "marks",
    text: say(draft.tasks.length > 0 ? "q.marks.more" : "q.marks"),
    help: say("q.marks.help"),
    // Readers can outline, classify and write a note on the same item: each choice is a task.
    multiple: true,
    options: [
      ...offeredIntents(context.text, context.registry).map((intent) => ({
        id: intent.id,
        label: say(intent.label),
        help: say(intent.help),
        group: say(GROUPS[intent.group]),
      })),
      ...changeableShapes(context).map(({ task }) => ({
        id: `${CHANGE_SHAPE}${task.id}`,
        label: say("shape.change", { task: plainName(task) }),
        help: say("shape.now", {
          way: context.format(say(SHAPES[task.type]?.label ?? "shape.mask")),
        }),
        exclusive: true,
      })),
    ],
  };
}

/** One reading plan applies to every task: its answers exclude each other. */
function readersQuestion(): Question {
  return {
    key: "readers",
    decision: "readers",
    text: say("q.readers"),
    help: say("q.readers.help"),
    options: PLANS.map((plan) => ({ id: plan.id, label: say(plan.label), help: say(plan.help) })),
  };
}

function modelsQuestion(context: DriverContext): Question {
  return {
    key: "models",
    decision: "models",
    text: say(context.models.length > 0 ? "q.models" : "q.models.none"),
    help: say(context.models.length > 0 ? "q.models.help" : "q.models.noneHelp"),
    // Several models can run on the same images (a segmentation, a classifier).
    ...(context.models.length > 0 && { multiple: true }),
    options: [
      ...context.models.map((model) => ({
        id: model.id,
        label: { plain: model.name } as Say,
        ...(model.description && { help: { plain: model.description } as Say }),
      })),
      {
        id: "none",
        label: say(context.models.length > 0 ? "models.skip" : "models.goOn"),
        help: say("models.skip.help"),
        exclusive: true,
      },
    ],
  };
}

function privacyQuestion(): Question {
  return {
    key: "privacy",
    decision: "privacy",
    text: say("q.privacy"),
    help: say("q.privacy.help"),
    input: { kind: "privacy" },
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

/**
 * The next question for this draft and memory: the first decision still open, in order. Null
 * never happens: once everything is decided it offers the review.
 */
export function nextQuestion(context: DriverContext): Question {
  const draft = shape(context.text);
  const formFields = draft.structure?.clinicalForm?.length ?? 0;
  const { memory } = context;
  if (draft.modalities.length === 0) return imagesQuestion(context);
  if (draft.tasks.length === 0 && formFields === 0) return marksQuestion(context);
  if (!memory.marksDone && !memory.readersDone && !readingSet(context.text)) {
    return moreQuestion();
  }
  if (context.decisions.readers === "open" && readTasks(draft).length > 0) {
    return readersQuestion();
  }
  if (memory.models === undefined) return modelsQuestion(context);
  if (context.decisions.privacy !== "decided") return privacyQuestion();
  return doneQuestion();
}

/** Another task or done: one or the other. */
function moreQuestion(): Question {
  return {
    key: "marks.more",
    decision: "marks",
    text: say("q.marks.another"),
    options: [
      { id: "another", label: say("more.another"), help: say("more.another.help") },
      { id: "done", label: say("more.done"), help: say("more.done.help") },
    ],
  };
}

/**
 * The names of a task of `intent`. `then`: the intents chosen with it that still follow, asked
 * in turn once this one is answered.
 */
function namesQuestion(intent: Intent, then: readonly Intent[] = []): Question {
  return {
    key: intent.items === "measure" ? "marks.measure" : "marks.names",
    decision: "marks",
    text: say(intent.question ?? "intent.measure.question"),
    ...(intent.items === "measure"
      ? { input: { kind: "measure" } }
      : {
          input: {
            kind: "names",
            label: say(intent.namesLabel ?? "intent.outline.names"),
            ...(intent.placeholder && { placeholder: say(intent.placeholder) }),
          },
        }),
    context: {
      intent: intent.id,
      ...(intent.asksName && { asksName: "true" }),
      ...(then.length > 0 && { next: then.map((intent) => intent.id).join(" ") }),
    },
  };
}

/**
 * The tasks of the intents chosen together, in the catalog's order: those named by nobody (a
 * note) are added at once, until one needs names; its question carries the rest.
 */
function addIntents(intents: readonly Intent[], context: DriverContext, sink: ConversationSink) {
  for (const [index, intent] of intents.entries()) {
    if (intent.items !== "none") {
      sink.ask(namesQuestion(intent, intents.slice(index + 1)));
      return;
    }
    const operation = taskOperation(intent, {}, context);
    if (operation) sink.propose({ decision: "marks", chosen: true, operations: [operation] });
  }
}

/** The intents of these IDs, in the catalog's order. */
const intentsOf = (ids: readonly string[]) => INTENTS.filter((intent) => ids.includes(intent.id));

/** The question a decision starts from, asked again when the person selects it. */
export function decisionQuestion(decision: DecisionId, context: DriverContext): Question {
  switch (decision) {
    case "images":
      return imagesQuestion(context);
    case "marks":
      return shape(context.text).modalities.length === 0
        ? imagesQuestion(context)
        : marksQuestion(context);
    case "readers":
      return shape(context.text).tasks.length === 0 ? marksQuestion(context) : readersQuestion();
    case "models":
      return modelsQuestion(context);
    case "privacy":
      return privacyQuestion();
  }
}

// --- Answers ----------------------------------------------------------------------------------

/** The operation that adds a task of `intent` with the person's names. */
export function taskOperation(
  intent: Intent,
  values: Readonly<Record<string, string>>,
  context: DriverContext,
): ProposedOperation | undefined {
  const draft = shape(context.text);
  const entry = entriesOffering(draft, intent.type, context.registry)[0];
  const typed = values.name?.trim().slice(0, 200);
  const name = typed || context.format(say(intent.name));
  const input: Record<string, unknown> = { type: intent.type, name };
  if (entry) input.modality = entry.id;
  if (intent.items === "measure") {
    const unit = values.unit?.trim().slice(0, 32);
    if (unit) input.unit = unit;
  } else if (intent.items !== "none") {
    const items = parseNames(values.names ?? "");
    if (items.length === 0) return undefined;
    input.items = items;
  }
  return { name: "add_task", input };
}

/** The reading plan for every task the plan applies to. */
export function planOperations(planId: string, text: string): ProposedOperation[] {
  const plan = PLANS.find((candidate) => candidate.id === planId)?.plan;
  if (!plan) return [];
  return readTasks(shape(text)).map((task) => ({
    name: "set_reading_plan",
    input: { task: task.id, plan },
  }));
}

/**
 * After a plan with several readers, a correction stage for the outline tasks: proposed, not
 * chosen, since the person did not ask for it.
 */
export function correctionOperations(planId: string, text: string): ProposedOperation[] {
  const plan = PLANS.find((candidate) => candidate.id === planId)?.plan;
  if (!plan || plan.kind === "one-reader" || plan.kind === "overlap") return [];
  return correctable(shape(text)).map((task) => ({
    name: "set_reading_plan",
    input: { task: task.id, plan, correction: true },
  }));
}

/** The person's answer as the driver's turns. */
export function receive(answer: Answer, context: DriverContext, sink: ConversationSink): void {
  if (answer.kind === "text") return;
  const chosen = chosenOptions(answer);
  switch (answer.key) {
    case "images":
      if (chosen.length === 0) return;
      // Each kind its own entry and its own line with Undo.
      for (const plugin of chosen) {
        sink.propose({
          decision: "images",
          chosen: true,
          operations: [{ name: "add_modality", input: { plugin } }],
        });
      }
      return;
    case "marks": {
      const change = changeableShapes(context).find(
        ({ task }) => chosen[0] === `${CHANGE_SHAPE}${task.id}`,
      );
      if (change) {
        const labels = (change.task.config?.labels ?? []).map(plainName);
        sink.ask(
          shapeQuestion(change.operation, change.types, thingsOf(labels, change.task), context),
        );
      } else addIntents(intentsOf(chosen), context, sink);
      return;
    }
    case "marks.shape": {
      const [type] = chosen;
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
      return;
    }
    case "marks.names":
    case "marks.measure": {
      if (answer.kind !== "input") return;
      const intent = INTENTS.find((candidate) => candidate.id === answer.context?.intent);
      if (!intent) return;
      const operation = taskOperation(intent, answer.values, context);
      if (operation) sink.propose({ decision: "marks", chosen: true, operations: [operation] });
      const then = answer.context?.next?.split(" ").filter(Boolean) ?? [];
      if (then.length > 0) addIntents(intentsOf(then), context, sink);
      return;
    }
    case "marks.more":
      if (chosen[0] === "another") sink.ask(marksQuestion(context));
      else if (chosen[0] === "done") sink.remember({ ...context.memory, marksDone: true });
      return;
    case "readers": {
      const [plan] = chosen;
      if (plan === undefined) return;
      const operations = planOperations(plan, context.text);
      sink.remember({ ...context.memory, marksDone: true, readersDone: true });
      if (operations.length > 0) sink.propose({ decision: "readers", chosen: true, operations });
      const correction = correctionOperations(plan, context.text);
      if (correction.length > 0) {
        sink.propose({
          decision: "readers",
          chosen: false,
          operations: correction,
          reason: say("reason.correction"),
        });
      }
      return;
    }
    case "models": {
      if (chosen.length === 0) return;
      const none = chosen.includes("none");
      sink.remember({ ...context.memory, models: none ? "none" : chosen });
      if (!none) sink.say({ m: "models.later" });
      return;
    }
  }
}

/** The scripted driver: the questions above, nothing typed freely. */
export function scriptedDriver(): ConversationDriver {
  return {
    acceptsText: false,
    async next(context, sink) {
      sink.ask(nextQuestion(context));
    },
    async receive(answer, context, sink) {
      receive(answer, context, sink);
    },
    async reopen(decision, context, sink) {
      sink.ask(decisionQuestion(decision, context));
    },
  };
}
