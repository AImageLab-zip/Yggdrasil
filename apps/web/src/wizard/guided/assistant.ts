/**
 * The assistant driver: the person says in their own words what the project is, or what to change
 * in a published one, and a language model, through the gateway's `guide` purpose
 * (`guideStream.ts`), turns it into typed draft operations and says a word about them.
 *
 * - **The screen lists, the model talks.** What can be done at each stage is the screen's own list
 *   (`stages.ts`), so a small model need not remember it, and leaving something out does no harm.
 *   The model may name one row, to suggest it or to explain it: its card opens under the sentence
 *   if the row exists.
 * - **Nothing changes silently.** Every change is a proposal through the screen's
 *   `applyOperation`. What the person stated outright (`stated: true`) is applied at once and
 *   shown with Undo; what the model infers waits for Accept, Change or Not now, with its reason.
 *   The driver checks each operation on the draft first: a refused one is shown in the log, the
 *   model is told why, and it may try again a bounded number of times.
 * - **How things are marked is the person's.** A task on the image whose kind of mark they did not
 *   say (`shapes` names several, or none) is not applied: the scripted question asks which, once,
 *   and its answer adds the task.
 * - **One conversation, rebuilt each turn.** The model reads the draft, the decisions, the rows
 *   and the log as they are (the person's words and the request brief framed as data), so a
 *   reload, an Undo or the full editor never leaves it behind; nothing of it is kept anywhere else.
 * - **It is called when the person writes to it** or answers its question, and once as they go on
 *   to a stage where it may help (`comment`), which nobody waits for. Ticking rows calls nothing.
 *   When the model fails, the conversation says so in one line; lists and draft stay.
 * - **Changing a published project** (`context.change`) keeps all of this. What saved annotations
 *   use is asked by the screen before anything the model asks (`change.ts`), and it reads what the
 *   draft changes so far.
 */
import { ApiError } from "../../api/client.ts";
import type { Block, Message, ToolUse, Turn } from "../../assistant/assistant.tsx";
import {
  applyOperation,
  checkInput,
  MARK_TYPES,
  type OperationName,
  type OperationProblem,
} from "../operations.ts";
import {
  askExisting,
  asksExisting,
  moreQuestion,
  receiveExisting,
  reopenChange,
} from "./change.ts";
import {
  type Answer,
  type ChangeContext,
  type ConversationDriver,
  type ConversationSink,
  chosenOptions,
  type DecisionId,
  type DriverContext,
  type FolderPlan,
  type ListedRow,
  type LogEntry,
  type Memory,
  type ModelRuns,
  NO_FOLDERS,
  type Place,
  type Plan,
  type Proposal,
  type ProposedOperation,
  pass,
  pendingProposals,
  type Question,
  type Say,
  stageOf,
} from "./driver.ts";
import type { GuideEvent, SendGuide } from "./guideStream.ts";
import { partialString } from "./guideStream.ts";
import {
  ASK,
  CONNECT,
  CREATING_ONLY,
  changeTools,
  DIVIDE,
  GUIDE_EXCLUDED,
  guideTools,
  OPERATION_DECISION,
  SAID_PLACES,
  SAY,
} from "./guideTools.ts";
import { chosenModels } from "./models.ts";
import { lead, scriptedDriver, shapeQuestion, shapesFor, thingsOf } from "./scripted.ts";

/** Model calls in one turn of the person's (stated changes, then a question or proposal). */
const MAX_CALLS = 4;
/** Refused operations the model may try again in one turn. */
const MAX_REFUSALS = 3;
/** The draft as the model reads it, at most this many characters. */
const MAX_DRAFT = 30_000;
/** The log entries the model reads, the newest. */
const MAX_LOG = 60;

export interface AssistantOptions {
  readonly send: SendGuide;
  readonly locale: "en" | "it";
}

export interface AssistantDriver extends ConversationDriver {
  /** Stops a turn in flight (the screen is left). */
  dispose(): void;
}

/** Every act's schema: the creating tools', with what `say` adds for a published project. */
const ACT_SCHEMAS = new Map(
  [...guideTools(), ...changeTools()].map((tool) => [tool.name, tool.input_schema]),
);
/** The stages the model may say a word about as the person goes on to them. */
const COMMENTED: readonly DecisionId[] = ["marks", "readers", "models"];

/** Text from the person or the request, as data: it cannot close its own frame. */
const quoted = (text: string) => text.replace(/<\/?\s*(person|brief)\s*>/gi, "");

function sayText(context: DriverContext, say: Say): string {
  return context.format(say);
}

function operationsText(operations: readonly ProposedOperation[]): string {
  return operations.map((op) => `${op.name} ${JSON.stringify(op.input)}`).join("; ");
}

/** A folder plan as the model reads it. */
const planText = ({ divide, count, twice }: FolderPlan) =>
  `${divide === "none" ? "one open list" : `${count} folders, ${divide === "readers" ? "one for each reader" : "by batch"}`}${twice ? ", and a small one read by two" : ""}`;

const proposalSummary = ({ operations, plan }: Proposal, context: DriverContext) =>
  [
    ...(operations.length > 0 ? [operationsText(operations)] : []),
    ...(plan?.folders ? [planText(plan.folders)] : []),
    ...(plan?.models
      ? [
          plan.models === "none"
            ? "no models"
            : `models ${plan.models.map(({ id }) => context.models.find((model) => model.id === id)?.name ?? "no longer offered").join(", ")}`,
        ]
      : []),
  ].join("; ");

const STATUS: Readonly<Record<string, string>> = {
  pending: "waiting for the person",
  accepted: "accepted",
  dismissed: "set aside by the person",
  refused: "refused by the draft's checks",
  undone: "undone by the person",
};

/**
 * The log without what was asked and answered about saved annotations: how many there are and
 * what happens to them is between the screen and the person, and the model does not need it.
 */
function withoutExisting(entries: readonly LogEntry[]): LogEntry[] {
  return entries.filter((entry) => {
    if (entry.kind === "question") return !asksExisting(entry.question.key);
    if (entry.kind !== "answer" && entry.kind !== "say") return true;
    return !("m" in entry.text && entry.text.m.startsWith("existing."));
  });
}

/** The log as the model reads it: what was asked, answered, proposed, and what became of it. */
export function logText(context: DriverContext, entries: readonly LogEntry[]): string {
  const lines: string[] = [];
  const shown = withoutExisting(entries).filter(
    (entry) => entry.kind !== "proposal" || entry.status !== "replaced",
  );
  for (const entry of shown.slice(-MAX_LOG)) {
    switch (entry.kind) {
      case "question": {
        const options = entry.question.options?.map((o) => sayText(context, o.label)) ?? [];
        const several = entry.question.multiple ? " (several may be chosen)" : "";
        lines.push(
          `- Asked (${entry.question.decision}): ${sayText(context, entry.question.text)}${
            options.length > 0 ? ` Quick answers${several}: ${options.join(" | ")}.` : ""
          }${entry.closed ? "" : " [open]"}`,
        );
        break;
      }
      case "answer":
        lines.push(`- The person: <person>${quoted(sayText(context, entry.text))}</person>`);
        break;
      case "say":
        lines.push(`- Said: ${sayText(context, entry.text)}`);
        break;
      case "proposal": {
        const kind = entry.proposal.chosen ? "Change" : "Proposal";
        const problems =
          entry.status === "refused" && entry.problems
            ? ` (${entry.problems.map((p) => p.detail).join(" ")})`
            : "";
        lines.push(
          `- ${kind} (${entry.proposal.decision}): ${proposalSummary(entry.proposal, context)}: ${
            STATUS[entry.status] ?? entry.status
          }${problems}`,
        );
        break;
      }
      case "example":
        lines.push(`- Started from the example "${entry.template}": ${STATUS[entry.status]}`);
        break;
    }
  }
  return lines.join("\n");
}

/** The longest guideline a draft too long to send whole keeps. */
const MAX_GUIDELINE = 200;

function draftText(text: string): string {
  let compact = text;
  try {
    const draft: unknown = JSON.parse(text);
    compact = JSON.stringify(draft);
    if (compact.length > MAX_DRAFT) {
      // A published project's guidelines can fill it: cut those, never the tasks and their IDs.
      compact = JSON.stringify(draft, (_key, value: unknown) =>
        typeof value === "string" && value.length > MAX_GUIDELINE
          ? `${value.slice(0, MAX_GUIDELINE)}…(cut)`
          : value,
      );
    }
  } catch {
    // As it is.
  }
  return compact.length > MAX_DRAFT ? `${compact.slice(0, MAX_DRAFT)}…(cut)` : compact;
}

/** The project as it is and what the draft changes in it, for a published project's turn. */
function changeState(context: DriverContext, change: ChangeContext): string[] {
  const changes = change.changes(context.text);
  return [
    `The project is published, version ${change.version}, and people work on it. The draft is version ${change.version + 1}.`,
    changes.length > 0
      ? `What the draft changes so far:\n${changes.map((c) => `- ${quoted(change.describe(c))}`).join("\n")}`
      : "The draft changes nothing yet.",
    `The draft manifest: ${draftText(context.text)}`,
    `Screens for what is not changed here (place: its name): ${SAID_PLACES.map((place) => `${place}: ${placeName(context, place)}`).join("; ")}.`,
  ];
}

/** A screen's name, as its link shows it. */
const placeName = (context: DriverContext, place: (typeof SAID_PLACES)[number]) =>
  context.format({ m: `place.${place}` });

/**
 * The screens a sentence names as the interface does: their links open under an answer that
 * changed nothing, even when the model wrote it as plain text, which has no `places`.
 */
function placesNamed(text: string, context: DriverContext): Place[] {
  const words = (value: string) => ` ${value.split(/[^\p{L}\p{N}]+/u).join(" ")} `;
  const said = words(text);
  return SAID_PLACES.filter((place) => said.includes(words(placeName(context, place))));
}

/** The screen's lists as the model reads them: every row's ID and name, those in use starred. */
function rowsText(context: DriverContext): string {
  const stages = new Map<DecisionId, string[]>();
  for (const row of context.rows()) {
    // The models have a list of their own, with what each is for (`modelsText`).
    if (row.stage === "models") continue;
    const said = `${row.on ? "*" : ""}${row.id}: ${row.label}`;
    stages.set(row.stage, [...(stages.get(row.stage) ?? []), said]);
  }
  return [...stages].map(([stage, rows]) => `- ${stage}: ${rows.join("; ")}`).join("\n");
}

/** The longest description of a model the assistant reads. */
const MAX_DESCRIPTION = 400;

/** The models that fit, which are all the assistant hears of: a short name for each entry's ID. */
const fitting = (context: DriverContext) =>
  context.models
    .filter(({ fits }) => fits)
    .map((model, index) => ({ alias: `m${index + 1}`, model }));

const RUNS: Readonly<Record<ModelRuns, string>> = {
  "on-upload": "by itself on new data, before the readers",
  manual: "before the readers, when an admin starts it",
  interactive: "while a reader marks, on request",
};

function modelsText(context: DriverContext): string {
  const chosen = new Set(chosenModels(context.memory).map(({ id }) => id));
  const lines = fitting(context).map(({ alias, model }) => {
    const about = (model.description ?? "no description").replace(/\s+/g, " ");
    return `- ${chosen.has(model.id) ? "*" : ""}${alias}: ${quoted(model.name)}. ${quoted(about.slice(0, MAX_DESCRIPTION))} Works ${RUNS[model.runs]}. Tasks: ${model.tasks.map(({ id }) => id).join(", ") || "none"}.${model.running ? "" : " Not running now."}`;
  });
  return lines.length > 0
    ? `Models that fit this project (* chosen):\n${lines.join("\n")}`
    : "No model of this installation fits the project's tasks yet.";
}

/** The message that starts a turn: the state, the request brief, the log, what just happened. */
export function turnMessage(context: DriverContext, happened: string): string {
  const decisions = (Object.entries(context.decisions) as [DecisionId, string][])
    .map(([id, state]) => `${id}: ${state}`)
    .join(", ");
  return [
    "<state>",
    ...(context.change
      ? changeState(context, context.change)
      : [
          `Stage on the screen: ${stageOf(context.memory) ?? "review"}. Decisions: ${decisions}.`,
          `Reading: ${planText(context.memory.folders ?? NO_FOLDERS)}.`,
          `The draft manifest: ${draftText(context.text)}`,
          modelsText(context),
        ]),
    `Rows the screen lists by itself (id: name; * in the project):\n${rowsText(context)}`,
    "</state>",
    ...(context.brief ? [`<brief>${quoted(context.brief)}</brief>`] : []),
    "<conversation>",
    logText(context, context.entries) || "(nothing yet)",
    "</conversation>",
    `Now: ${happened}`,
  ].join("\n");
}

const isOperation = (name: string): name is OperationName =>
  name in OPERATION_DECISION && !GUIDE_EXCLUDED.includes(name as OperationName);

/** An operation's own input: without the assistant's `stated`, `reason` and `shapes`. */
function operationInput(input: Record<string, unknown>): Record<string, unknown> {
  const { stated: _stated, reason: _reason, shapes: _shapes, ...rest } = input;
  return rest;
}

/**
 * The ways to mark the person still has to choose from, the recommended one first; none when the
 * assistant names a single one (the person said it, or nothing else serves). Only those that work
 * on the images: when one is left, it is the `best`. An assistant that does not say which serve is
 * not taken to know: every way is offered, none recommended.
 */
function openShapes(
  operation: ProposedOperation,
  given: unknown,
  text: string,
  context: DriverContext,
): { types: string[]; best?: string; recommended?: string } {
  const { type } = operation.input as { type?: unknown };
  if (operation.name !== "add_task" || !MARK_TYPES.includes(String(type))) return { types: [] };
  const named = Array.isArray(given) ? given.map(String) : [];
  if (named.length === 1) return { types: [] };
  const types = shapesFor(operation, named.length > 0 ? named : MARK_TYPES, text, context.registry);
  const [first] = types;
  if (first === undefined) return { types: [] };
  if (named.length > 0) return { types, best: first, recommended: first };
  return { types, best: types.includes(String(type)) ? String(type) : first };
}

/**
 * The one row the person's own words name as the screen does ("How do largest diameters work?"):
 * its card opens under the answer even when the model does not say so.
 */
function rowAskedAbout(words: string, rows: readonly ListedRow[]): string | undefined {
  const asked = words.toLocaleLowerCase();
  // A short name ("One", "Points") may be any word.
  const named = rows.filter(
    ({ label }) => label.length >= 8 && asked.includes(label.toLocaleLowerCase()),
  );
  return named.length === 1 ? named[0]?.id : undefined;
}

/** The person answered the question on how to mark in their own words: it is not asked again. */
function askedShape(entries: readonly LogEntry[]): boolean {
  const last = entries.findLastIndex((entry) => entry.kind === "question");
  const entry = entries[last];
  return (
    entry?.kind === "question" &&
    entry.question.key === "marks.shape" &&
    !entries.slice(last).some((after) => after.kind === "proposal")
  );
}

/** What a turn showed while it ran: earlier sentences, and the one being written. */
class Writing {
  private readonly earlier: string[] = [];
  private text = "";
  private readonly tools = new Map<number, { name: string; json: string }>();

  constructor(private readonly show: (text: string | undefined) => void) {}

  add(event: GuideEvent): void {
    if (event.kind === "text") this.text += event.text;
    else if (event.kind === "tool") this.tools.set(event.index, { name: event.name, json: "" });
    else {
      const tool = this.tools.get(event.index);
      if (tool) tool.json += event.delta;
    }
    this.show(this.current().join("\n") || undefined);
  }

  /** A call ended: what it said stays on show until the turn ends. */
  settle(said: readonly string[]): void {
    this.earlier.push(...said);
    this.text = "";
    this.tools.clear();
  }

  private current(): string[] {
    const pieces = [...this.earlier];
    const tools = [...this.tools.values()];
    const spoken = tools.some((tool) => tool.name === SAY);
    if (this.text.trim() && !spoken) pieces.push(this.text.trim());
    for (const tool of tools) {
      const key = tool.name === SAY ? "text" : tool.name === ASK ? "question" : undefined;
      const value = key && partialString(tool.json, key);
      if (value) pieces.push(value);
    }
    return pieces;
  }
}

/** A sentence, with the screens and the row it points to. */
interface Said {
  readonly text: string;
  readonly places?: readonly Place[];
  readonly row?: string;
}

/** What was said or proposed outside the manifest: the folders, a model. */
interface Planned {
  readonly decision: "readers" | "models";
  readonly plan: Plan;
  readonly stated: boolean;
  readonly reason?: string;
}

interface Outcome {
  readonly said: Said[];
  readonly stated: ProposedOperation[];
  readonly inferred: ProposedOperation[];
  readonly reason?: string;
  readonly refusals: {
    operation: ProposedOperation;
    stated: boolean;
    problems: OperationProblem[];
  }[];
  readonly question?: Question;
  readonly planned: Planned[];
  /** A change waits for the person's answer on how to mark, and is to be made after it. */
  readonly heldBack?: true;
  readonly results: Block[];
  readonly text: string;
}

const NOTHING: Outcome = {
  said: [],
  stated: [],
  inferred: [],
  planned: [],
  refusals: [],
  results: [],
  text: "",
};

const result = (call: ToolUse, content: string, isError = false): Block => ({
  type: "tool-result",
  toolUseId: call.id,
  content,
  isError,
});

/**
 * One model answer: its sentences, the stated operations applied in turn to `text` (refused
 * ones apart), the inferred ones checked on the draft they would apply to, and its question.
 */
function readAnswer(
  turn: Turn,
  context: DriverContext,
  text: string,
  key: string,
  /** The person said nothing new: whatever changes is only proposed. */
  commenting = false,
): Outcome {
  const outcome: {
    said: Said[];
    stated: ProposedOperation[];
    inferred: ProposedOperation[];
    reason?: string;
    refusals: Outcome["refusals"];
    question?: Question;
    planned: Planned[];
    heldBack?: true;
    results: Block[];
    text: string;
  } = { said: [], stated: [], inferred: [], planned: [], refusals: [], results: [], text };
  const operations = context.change?.operations ?? { registry: context.registry };
  const prose: string[] = [];
  let inferredText = text;
  /** The results that answer a `say` naming a row, checked once every change was read. */
  const rowed: { said: number; result: number; id: string }[] = [];
  /** What is chosen outside the manifest, with what this answer stated so far. */
  let memory = context.memory;
  /** Folders or a model already wait for the person: another proposal does not join them. */
  const proposing = () => outcome.planned.some(({ stated }) => !stated);
  const plans = (block: ToolUse, input: Record<string, unknown>, made: Omit<Planned, "stated">) => {
    const stated = input.stated === true && !commenting;
    if (!stated && (outcome.inferred.length > 0 || proposing())) {
      outcome.results.push(result(block, "Not shown: one proposal at a time."));
      return;
    }
    if (stated) memory = { ...memory, ...made.plan };
    outcome.planned.push({
      ...made,
      stated,
      ...(typeof input.reason === "string" && { reason: input.reason.trim() }),
    });
    outcome.results.push(
      result(block, stated ? "Applied." : "Shown as a proposal; not applied until accepted."),
    );
  };
  /** How to mark a task, asked before anything else this answer asks. */
  let shape: Question | undefined;
  for (const block of turn.content) {
    if (block.type === "text") {
      if (block.text.trim()) prose.push(block.text.trim());
      continue;
    }
    if (block.type !== "tool-use") continue;
    const input = block.input;
    if (!input) {
      outcome.results.push(result(block, "The arguments were not a JSON object.", true));
      continue;
    }
    const act = block.name === SAY || block.name === ASK;
    if (act || (!context.change && CREATING_ONLY.includes(block.name))) {
      // A sentence without its `row` or `places` is a sentence about none.
      const given = block.name === SAY ? { row: null, places: [], ...input } : input;
      const problems = checkInput(ACT_SCHEMAS.get(block.name) ?? { type: "object" }, given);
      if (problems.length > 0) {
        outcome.results.push(
          result(block, problems.map((p) => `${p.pointer}: ${p.detail}`).join(" "), true),
        );
        continue;
      }
      if (block.name === SAY) {
        const places = (input.places ?? []) as Place[];
        outcome.said.push({
          text: String(input.text).trim(),
          ...(context.change && places.length > 0 && { places }),
          ...(typeof input.row === "string" && { row: input.row.replace(/^\*/, "").trim() }),
        });
        outcome.results.push(result(block, "Shown."));
        if (typeof input.row === "string") {
          rowed.push({
            said: outcome.said.length - 1,
            result: outcome.results.length - 1,
            id: block.id,
          });
        }
      } else if (block.name === DIVIDE) {
        const divide = input.divide as FolderPlan["divide"];
        const folders: FolderPlan = {
          divide,
          count: divide === "none" ? 1 : ((input.folders as number | undefined) ?? 2),
          twice: input.readByTwo === true,
        };
        plans(block, input, { decision: "readers", plan: { folders } });
      } else if (block.name === CONNECT) {
        const found = fitting(context).find(({ alias }) => alias === input.model)?.model;
        if (!found) {
          outcome.results.push(result(block, `No model "${input.model}" fits.`, true));
          continue;
        }
        const chosen = chosenModels(memory);
        if (chosen.some(({ id }) => id === found.id)) {
          outcome.results.push(result(block, "Already chosen."));
          continue;
        }
        const wanted = Array.isArray(input.tasks) ? input.tasks : [];
        const tasks = found.tasks.map(({ id }) => id).filter((id) => wanted.includes(id));
        plans(block, input, {
          decision: "models",
          plan: { models: [...chosen, { id: found.id, ...(tasks.length > 0 && { tasks }) }] },
        });
      } else {
        const options = (input.options ?? []) as { label: string; help?: string }[];
        outcome.question = {
          key,
          decision: input.decision as DecisionId,
          text: { plain: String(input.question).trim() },
          ...(options.length > 0 && {
            options: options.map((option, index) => ({
              id: `o${index}`,
              label: { plain: option.label.trim() },
              ...(option.help && { help: { plain: option.help.trim() } }),
            })),
            ...(input.multiple === true && options.length > 1 && { multiple: true }),
          }),
        };
        outcome.results.push(result(block, "Shown to the person; wait for their answer."));
      }
      continue;
    }
    if (!isOperation(block.name)) {
      outcome.results.push(result(block, "Not available in this conversation.", true));
      continue;
    }
    let operation: ProposedOperation = { name: block.name, input: operationInput(input) };
    const base = input.stated === true ? outcome.text : inferredText;
    const open = openShapes(operation, input.shapes, base, context);
    if (open.best) {
      operation = { ...operation, input: { ...(operation.input as object), type: open.best } };
    }
    // Asked already and answered in other words: the recommended one, for the person to accept.
    const again = open.types.length > 1 && askedShape(context.entries);
    const stated = input.stated === true && !again && !commenting;
    // One proposal at a time: a second, different one waits for the next turn.
    const [waiting] = outcome.inferred;
    const asks = open.types.length > 1 && !again;
    const { plan: reading } = operation.input as { plan?: { kind?: string } };
    const divide = (
      outcome.planned.findLast(({ plan }) => plan.folders)?.plan.folders ?? context.memory.folders
    )?.divide;
    if (!stated && reading?.kind === "n-independent" && divide === "readers") {
      outcome.results.push(
        result(block, "Not shown: with a folder for each reader, one person reads each patient."),
      );
      continue;
    }
    if ((asks || !stated) && (shape || proposing() || (waiting && !together(waiting, operation)))) {
      outcome.results.push(
        result(
          block,
          "Not shown: one proposal at a time. Propose it once the person has answered.",
        ),
      );
      continue;
    }
    if (asks) {
      const { name, items } = operation.input as { name: string; items?: string[] };
      shape = shapeQuestion(
        operation,
        open.types,
        thingsOf(items ?? [], { id: name, name }),
        context,
        {
          chosen: stated,
          ...(open.recommended && { recommended: open.recommended }),
          ...(typeof input.reason === "string" && { reason: input.reason.trim() }),
        },
      );
      outcome.results.push(result(block, "The person is asked how to mark it."));
      continue;
    }
    const applied = applyOperation(
      stated ? outcome.text : inferredText,
      block.name,
      operation.input,
      operations,
    );
    if (!applied.applied && shape) {
      // It may need the task that waits for the answer (its readers, a task on its regions).
      outcome.heldBack = true;
      outcome.results.push(result(block, "Not applied: the person is asked how to mark first."));
      continue;
    }
    if (!applied.applied) {
      outcome.refusals.push({ operation, stated, problems: [...applied.problems] });
      const why = applied.problems.map((p) => `${p.pointer}: ${p.detail}`).join(" ");
      outcome.results.push(result(block, `Refused, the draft unchanged: ${why}`, true));
      continue;
    }
    if (stated) {
      outcome.stated.push(operation);
      outcome.text = applied.manifest;
      inferredText = applied.manifest;
      outcome.results.push(result(block, `Applied: ${applied.summary}`));
    } else {
      outcome.inferred.push(operation);
      inferredText = applied.manifest;
      if (typeof input.reason === "string" && !outcome.reason) outcome.reason = input.reason.trim();
      outcome.results.push(
        result(block, "Shown to the person as a proposal; not applied until they accept it."),
      );
    }
  }
  if (shape) outcome.question = shape;
  if (rowed.length > 0) {
    const rows = new Set(context.rows(inferredText).map((row) => row.id));
    for (const { said, result: at, id: toolUseId } of rowed) {
      const { row, ...sentence } = outcome.said[said] as Said;
      if (row !== undefined && rows.has(row)) continue;
      // The sentence stands; a card is shown only for what the screen really lists.
      outcome.said[said] = sentence;
      outcome.results[at] = {
        type: "tool-result",
        toolUseId,
        content: `Shown, without a card: no row "${row}".`,
        isError: false,
      };
    }
  }
  if (outcome.said.length === 0 && prose.length > 0) {
    outcome.said.push({ text: prose.join(" ") });
  }
  // A question merely said is still one: nothing else is asked over it.
  const asked = outcome.said.at(-1);
  if (!outcome.question && asked?.row === undefined && asked?.text.endsWith("?")) {
    outcome.said.pop();
    outcome.question = {
      key,
      decision: stageOf(context.memory) ?? "marks",
      text: { plain: asked.text },
    };
  }
  return outcome;
}

const decisionOf = (operations: readonly ProposedOperation[]): DecisionId =>
  OPERATION_DECISION[operations[0]?.name ?? "add_task"];

/** An answer with nothing in it: no tool call, no text. */
const empty = (answer: Turn) =>
  !answer.content.some(
    (block) => block.type === "tool-use" || (block.type === "text" && block.text.trim() !== ""),
  );

/** Operations one card shows together: reading plans of several tasks. Others go one a card. */
const together = (a: ProposedOperation, b: ProposedOperation) =>
  a.name === "set_reading_plan" && b.name === "set_reading_plan";

/** Stated operations as cards, each with its own words and Undo. */
function cards(operations: readonly ProposedOperation[]): ProposedOperation[][] {
  const groups: ProposedOperation[][] = [];
  for (const operation of operations) {
    const last = groups.at(-1);
    if (last?.[0] && together(last[0], operation)) last.push(operation);
    else groups.push([operation]);
  }
  return groups;
}

const FAILURE_MESSAGES: Readonly<Record<string, "assistant.limit" | "assistant.failed">> = {
  "rate-limited": "assistant.limit",
};
/** The same, when a published project is changed: the full editor is the way on. */
const CHANGE_FAILURES = {
  "assistant.limit": "assistant.changeLimit",
  "assistant.failed": "assistant.changeFailed",
} as const;

export function assistantDriver({ send, locale }: AssistantOptions): AssistantDriver {
  const scripted = scriptedDriver();
  /** The turn in flight's, which `dispose` stops. */
  let controller: AbortController | undefined;
  /** Changing a published project: the model failed, and the line that says so is the last. */
  let failed = false;
  /** Changing a published project: the model's question, asked once saved work is decided on. */
  let held: Question | undefined;
  /** What the person stated waits for how a task is marked: the model goes on after the answer. */
  let heldBack = false;

  /** Shows what one answer of the model did and said. */
  function show(outcome: Outcome, sink: ConversationSink): void {
    for (const { text, places, row } of outcome.said) {
      sink.say({ plain: text }, { ...(places && { places }), ...(row && { row }) });
    }
    for (const group of cards(outcome.stated)) {
      sink.propose({
        decision: decisionOf(group),
        chosen: true,
        operations: group,
        assistant: true,
      });
    }
    for (const { decision, plan, stated, reason } of outcome.planned) {
      sink.propose({
        decision,
        chosen: stated,
        operations: [],
        plan,
        assistant: true,
        ...(reason && !stated && { reason: { plain: reason } }),
      });
    }
    for (const refusal of outcome.refusals) {
      sink.refused(
        {
          decision: decisionOf([refusal.operation]),
          chosen: refusal.stated,
          assistant: true,
          operations: [refusal.operation],
        },
        refusal.problems,
      );
    }
    if (outcome.inferred.length > 0) {
      const proposal: Proposal = {
        decision: decisionOf(outcome.inferred),
        chosen: false,
        operations: outcome.inferred,
        assistant: true,
        ...(outcome.reason && { reason: { plain: outcome.reason } }),
      };
      sink.propose(proposal);
    }
  }

  async function turn(
    context: DriverContext,
    sink: ConversationSink,
    happened: string,
    /** What the person wrote, when they did. */
    wrote?: string,
  ): Promise<void> {
    const stop = new AbortController();
    controller = stop;
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: turnMessage(context, happened) }] },
    ];
    const changing = context.change !== undefined;
    const writing = new Writing((text) => sink.stream(text));
    let memory: Memory = { ...context.memory, assistant: true };
    let text = context.text;
    let refusals = 0;
    /** It said, asked or proposed something: that leads into the list, not a scripted question. */
    let spoke = false;
    /** What it said of changes that were then refused: said only if nothing truer follows. */
    let unsaid: readonly Said[] = [];
    held = undefined;
    heldBack = false;
    failed = false;
    sink.thinking(true);
    try {
      for (let call = 0; call < MAX_CALLS; call++) {
        let answer: Turn;
        try {
          answer = await send(
            { messages, locale, changing },
            (event) => writing.add(event),
            stop.signal,
          );
        } catch (error) {
          // What it did and said before stands: only a turn that gave nothing has failed.
          if (stop.signal.aborted || !(spoke || text !== context.text)) throw error;
          break;
        }
        // An empty answer (no text, no tool) is asked for once more as it was; after its changes,
        // a model has nothing more to say.
        if (empty(answer) && call === 0) {
          answer = await send(
            { messages, locale, changing },
            (event) => writing.add(event),
            stop.signal,
          );
        }
        if (empty(answer)) break;
        const outcome = readAnswer(answer, context, text, `ai.${context.entries.length}.${call}`);
        const [first] = outcome.said;
        const changed =
          outcome.stated.length + outcome.refusals.length > 0 || text !== context.text;
        if (wrote?.includes("?") && first && !changed && !outcome.said.some(({ row }) => row)) {
          const row = rowAskedAbout(wrote, context.rows());
          if (row) outcome.said[0] = { ...first, row };
        }
        if (context.change && first && !changed && !outcome.said.some(({ places }) => places)) {
          const places = placesNamed(outcome.said.map((said) => said.text).join(" "), context);
          if (places.length > 0) outcome.said[0] = { ...(outcome.said[0] ?? first), places };
        }
        const again = outcome.refusals.length > 0 && answer.stop === "tool-use";
        if (outcome.said.length > 0) unsaid = again ? outcome.said : [];
        writing.settle(again ? [] : outcome.said.map((said) => said.text));
        show(again ? { ...outcome, said: [] } : outcome, sink);
        text = outcome.text;
        // What is remembered at the end of the turn replaces what its proposals chose.
        for (const { plan, stated } of outcome.planned) if (stated) memory = { ...memory, ...plan };
        if (outcome.heldBack) heldBack = true;
        // Saved work comes first: `next` asks this once the person has decided on it.
        if (context.change) held = outcome.question;
        else if (outcome.question) sink.ask(outcome.question);
        const proposed =
          outcome.inferred.length > 0 || outcome.planned.some(({ stated }) => !stated);
        if (outcome.said.length > 0 || outcome.question || proposed) spoke = true;
        refusals += outcome.refusals.length;
        // It explained a row and changed nothing: the turn is complete. After changes it may have
        // more to make on what it added (who reads a new task).
        const explained =
          outcome.said.some((said) => said.row !== undefined) &&
          outcome.stated.length + outcome.refusals.length === 0;
        const goOn =
          answer.stop === "tool-use" &&
          !outcome.question &&
          !proposed &&
          !explained &&
          refusals <= MAX_REFUSALS;
        if (!goOn) break;
        messages.push(
          {
            role: "assistant",
            content: answer.content,
            ...(answer.providerState && { providerState: answer.providerState }),
          },
          { role: "user", content: outcome.results },
        );
      }
      if (unsaid.length > 0) show({ ...NOTHING, said: [...unsaid] }, sink);
      if (!context.change) {
        // The images said, the screen lists what can be done on them.
        if (
          stageOf(memory) === "images" &&
          context.rows(text).some(({ stage, on }) => stage === "images" && on)
        ) {
          memory = pass(memory, "images");
        }
        if (spoke) memory = { ...memory, led: stageOf(memory) ?? "done" };
      }
      sink.remember(memory);
    } catch (error) {
      if (stop.signal.aborted) return;
      failed = true;
      const slug = error instanceof ApiError ? error.slug : "";
      const failure = FAILURE_MESSAGES[slug] ?? "assistant.failed";
      if (context.change) sink.say({ m: CHANGE_FAILURES[failure] }, { places: ["editor"] });
      else sink.say({ m: failure });
    } finally {
      if (controller === stop) controller = undefined;
    }
  }

  const answerText = (answer: Answer, context: DriverContext): string | undefined => {
    if (answer.kind === "text") {
      const wrote = `The person wrote: <person>${quoted(answer.text)}</person>`;
      const last = context.entries.findLast((entry) => entry.kind === "question");
      return last?.kind === "question" && asksExisting(last.question.key)
        ? `${wrote} The screen had just asked them what to do with saved annotations, and asks again after your turn: if this is their answer to it, say only that they choose with its buttons.`
        : wrote;
    }
    if (!answer.key.startsWith("ai.")) return undefined;
    const asked = [...context.entries]
      .reverse()
      .find((entry) => entry.kind === "question" && entry.question.key === answer.key);
    const labels = chosenOptions(answer).map((id) => {
      const option =
        asked?.kind === "question"
          ? asked.question.options?.find((candidate) => candidate.id === id)
          : undefined;
      return `<person>${quoted(option ? context.format(option.label) : id)}</person>`;
    });
    return labels.length === 1
      ? `The person chose the quick answer ${labels[0]} to your question.`
      : `The person chose these quick answers to your question: ${labels.join(", ")}.`;
  };

  /** The next question while a published project is changed: never a call to the model. */
  async function nextInChange(context: DriverContext, sink: ConversationSink): Promise<void> {
    if (await askExisting(context, sink)) return;
    if (held) {
      sink.ask(held);
      held = undefined;
      return;
    }
    // Right after a failure the composer is there: nothing is asked over the line that says so.
    const justFailed = failed;
    failed = false;
    if (justFailed || pendingProposals(context.entries).length > 0) return;
    sink.ask(moreQuestion(context));
  }

  return {
    acceptsText: true,
    async next(context, sink) {
      if (heldBack) {
        await turn(
          context,
          sink,
          "The person said how to mark the task, and it is added. Make now what they had stated and that waited for it; if nothing did, say nothing.",
        );
        if (context.change) return nextInChange(context, sink);
        return;
      }
      if (context.change) return nextInChange(context, sink);
      lead(context, sink);
    },
    async receive(answer, context, sink) {
      const happened = answerText(answer, context);
      if (happened !== undefined) {
        return turn(context, sink, happened, answer.kind === "text" ? answer.text : undefined);
      }
      if (answer.kind !== "text" && asksExisting(answer.key)) {
        return receiveExisting(answer, context, sink);
      }
      return scripted.receive(answer, context, sink);
    },
    reopen(decision, context, sink) {
      if (context.change) return reopenChange(decision, context, sink);
      return scripted.reopen(decision, context, sink);
    },
    async comment(context, sink) {
      const stage = stageOf(context.memory);
      if (!context.memory.assistant || !stage || !COMMENTED.includes(stage)) return;
      // Nothing to choose from: the screen says so.
      if (stage === "models" && fitting(context).length === 0) return;
      const stop = new AbortController();
      controller = stop;
      const writing = new Writing((text) => sink.stream(text));
      const happened =
        stage === "models"
          ? `The person went on to "models", whose list the screen shows. Judge each listed model by its own description against this study (which images, which body part, which structures). If one clearly helps, propose it with \`connect_model\`, \`stated: false\` and one short reason that says what it does for these readers; the best one only. If none is meant for this study, say so in one sentence. Do not ask.`
          : `The person went on to "${stage}", whose list the screen shows. Say one sentence that helps them there: name at most one listed row that fits this study and why. Or propose one change with \`stated: false\`. If nothing fits, say nothing. Do not ask.`;
      sink.thinking("commenting");
      try {
        const answer = await send(
          {
            messages: [
              { role: "user", content: [{ type: "text", text: turnMessage(context, happened) }] },
            ],
            locale,
            changing: false,
          },
          (event) => writing.add(event),
          stop.signal,
        );
        const { said, inferred, planned, reason } = readAnswer(
          answer,
          context,
          context.text,
          "comment",
          true,
        );
        show(
          {
            ...NOTHING,
            said: said.slice(0, 1),
            inferred,
            planned,
            ...(reason && { reason }),
          },
          sink,
        );
      } catch {
        // A word nobody asked for: its absence needs no line.
      } finally {
        if (controller === stop) controller = undefined;
      }
    },
    interrupt() {
      controller?.abort();
    },
    dispose() {
      controller?.abort();
    },
  };
}
