/**
 * The conversation's moves, without React: applying a proposal's operations (all or none),
 * undoing one, and playing a driver's turn into the log. The screen (`GuidedSetup.tsx`) holds the
 * state and saves it; the tests drive these directly.
 */
import { parseManifest, serialize } from "../canonical.ts";
import {
  applyOperation,
  type OperationContext,
  type OperationProblem,
  type ReadingPlan,
} from "../operations.ts";
import type {
  Busy,
  ConversationDriver,
  ConversationSink,
  DriverContext,
  LogEntry,
  Memory,
  Place,
  Plan,
  Proposal,
  ProposalEntry,
  ProposedOperation,
  Question,
  Say,
} from "./driver.ts";

export interface Applied {
  readonly applied: boolean;
  /** The draft after every operation; the given text when any was refused. */
  readonly text: string;
  readonly problems: readonly OperationProblem[];
  /** Each operation's own summary, in English. */
  readonly summaries: readonly string[];
  /** The tasks and modality entries the operations added. */
  readonly added: { readonly tasks: readonly string[]; readonly modalities: readonly string[] };
}

const idsOf = (text: string, member: "tasks" | "modalities"): string[] => {
  const list = parseManifest(text)?.[member];
  return Array.isArray(list)
    ? list.flatMap((item) =>
        typeof item === "object" && item !== null && typeof item.id === "string" ? [item.id] : [],
      )
    : [];
};

/** `memory` with what `plan` chooses, and what it replaced, for Undo. */
export function applyPlan(memory: Memory, plan: Plan): { memory: Memory; before: Plan } {
  return {
    memory: { ...memory, ...plan },
    before: {
      ...("folders" in plan && memory.folders !== undefined && { folders: memory.folders }),
      ...("models" in plan && memory.models !== undefined && { models: memory.models }),
    },
  };
}

/** `memory` with an accepted proposal's plan taken back. */
export function undoPlan(memory: Memory, entry: ProposalEntry): Memory {
  const { plan } = entry.proposal;
  if (!plan) return memory;
  const { folders, models, ...rest } = memory;
  return {
    ...rest,
    ...(!("folders" in plan) && folders !== undefined && { folders }),
    ...(!("models" in plan) && models !== undefined && { models }),
    ...entry.planBefore,
  };
}

/**
 * What a proposal decides, as keys two proposals share when the later one settles the earlier:
 * the same task's reading or option, the folders, the models.
 */
function decidesOf({ operations, plan }: Proposal): Set<string> {
  const keys = new Set<string>();
  for (const { name, input } of operations) {
    const given = (input ?? {}) as Record<string, unknown>;
    const about =
      given.task ?? given.field ?? given.modality ?? given.type ?? given.plugin ?? given.regionOf;
    keys.add(name === "set_reading_plan" ? `reading:${given.task}` : `${name}:${about ?? ""}`);
  }
  if (plan?.folders) keys.add("folders");
  if (plan?.models) keys.add("models");
  return keys;
}

/** Whether `made`, now the person's choice, answers what `waiting` proposes. */
function settles(made: Proposal, waiting: Proposal): boolean {
  const decided = decidesOf(made);
  // A folder for each reader says that one person reads each patient.
  const alone = made.plan?.folders?.divide === "readers";
  return [...decidesOf(waiting)].some(
    (key) => decided.has(key) || (alone && key.startsWith("reading:")),
  );
}

/** The waiting proposals that `made` answers, set aside as "Not now" would. */
export function settleProposals(entries: readonly LogEntry[], made: Proposal): LogEntry[] {
  return entries.map((entry) =>
    entry.kind === "proposal" && entry.status === "pending" && settles(made, entry.proposal)
      ? { ...entry, status: "dismissed" }
      : entry,
  );
}

/** Whether a proposal only sets one thing as a whole, which a later one then replaces. */
function replaceable({ operations, plan }: Proposal): boolean {
  if (plan) return operations.length === 0;
  return (
    operations.length > 0 &&
    operations.every(
      ({ name, input }) =>
        name === "set_reading_plan" && (input as { correction?: unknown }).correction === undefined,
    )
  );
}

/**
 * The log once `made` is accepted as the line `id`: the waiting proposals it answers set aside,
 * and the earlier line that set the same as a whole replaced by it.
 */
function madeChoice(entries: readonly LogEntry[], made: Proposal, id: string): LogEntry[] {
  const settled = settleProposals(entries, made);
  if (!replaceable(made)) return settled;
  const keys = decidesOf(made);
  return settled.map((entry) =>
    entry.kind === "proposal" &&
    entry.status === "accepted" &&
    replaceable(entry.proposal) &&
    [...decidesOf(entry.proposal)].every((key) => keys.has(key))
      ? { ...entry, status: "replaced", replacedBy: id }
      : entry,
  );
}

/** The log once the accepted line `id` is undone: what it had replaced stands again. */
export const undoneChoice = (entries: readonly LogEntry[], id: string): LogEntry[] =>
  entries.map((entry) => {
    if (entry.kind !== "proposal") return entry;
    if (entry.id === id) return { ...entry, status: "undone" };
    if (entry.status !== "replaced" || entry.replacedBy !== id) return entry;
    const { replacedBy: _by, ...back } = entry;
    return { ...back, status: "accepted" };
  });

/** An accepted proposal in the log: what it changed, and what it settles or replaces. */
export function acceptedChoice(entries: readonly LogEntry[], accepted: ProposalEntry): LogEntry[] {
  const others = madeChoice(
    entries.filter((entry) => entry.id !== accepted.id),
    accepted.proposal,
    accepted.id,
  );
  // One accepted from the log keeps its place.
  const at = entries.findIndex((entry) => entry.id === accepted.id);
  return at === -1 ? [...others, accepted] : others.toSpliced(at, 0, accepted);
}

/** Applies `operations` in turn to `text`: all of them, or none when one is refused. */
export function applyOperations(
  text: string,
  operations: readonly ProposedOperation[],
  context: OperationContext,
): Applied {
  let current = text;
  const summaries: string[] = [];
  for (const operation of operations) {
    const result = applyOperation(current, operation.name, operation.input, context);
    if (!result.applied) {
      return {
        applied: false,
        text,
        problems: result.problems,
        summaries: [],
        added: { tasks: [], modalities: [] },
      };
    }
    current = result.manifest;
    summaries.push(result.summary);
  }
  const before = { tasks: idsOf(text, "tasks"), modalities: idsOf(text, "modalities") };
  return {
    applied: true,
    text: current,
    problems: [],
    summaries,
    added: {
      tasks: idsOf(current, "tasks").filter((id) => !before.tasks.includes(id)),
      modalities: idsOf(current, "modalities").filter((id) => !before.modalities.includes(id)),
    },
  };
}

/**
 * The draft as the first screen starts it again: what the conversation set up (images, tasks,
 * the patient form and timepoints, models, guides) taken out; the manifest's version and the
 * project's settings (retention, ethics reference, submission: the Details stage's) kept.
 */
export function startOverText(text: string): string {
  const manifest = parseManifest(text) ?? {};
  return serialize({
    manifestVersion: manifest.manifestVersion ?? 1,
    modalities: [],
    tasks: [],
    ...(manifest.settings !== undefined && { settings: manifest.settings }),
  });
}

/** Whether starting over loses something: an answer, a change or a draft with parts in it. */
export function startOverLoses(entries: readonly LogEntry[], text: string): boolean {
  return entries.some((entry) => entry.kind !== "question") || startOverText(text) !== text;
}

interface TaskShape {
  id: string;
  readers?: number;
  correction?: boolean;
}

/** A task's reading plan, in `set_reading_plan`'s vocabulary. */
export function planOfTask(task: TaskShape): ReadingPlan {
  if ((task.readers ?? 1) > 1) return { kind: "n-independent", n: task.readers ?? 2 };
  return { kind: "one-reader" };
}

/**
 * The operations that undo an applied proposal on the draft as it is now: removing what it
 * added, putting back the plans and settings it replaced. Undefined when there are none, so Undo
 * is only offered while the draft is still exactly what the proposal left (then `before` is put
 * back as it was).
 */
export function undoOperations(entry: ProposalEntry): ProposedOperation[] | undefined {
  const before = entry.before === undefined ? undefined : parseManifest(entry.before);
  if (!before || !entry.added) return undefined;
  const undo: ProposedOperation[] = [];
  for (const operation of entry.proposal.operations) {
    const input = operation.input as Record<string, unknown>;
    switch (operation.name) {
      case "add_modality":
        break;
      case "add_task":
      case "add_form_field":
        break;
      case "set_reading_plan": {
        const tasks = (Array.isArray(before.tasks) ? before.tasks : []) as TaskShape[];
        const task = tasks.find((candidate) => candidate.id === input.task);
        if (!task) return undefined;
        undo.push({
          name: "set_reading_plan",
          input: { task: task.id, plan: planOfTask(task), correction: task.correction === true },
        });
        break;
      }
      case "set_timepoints": {
        const { timepoints } = (before.structure ?? {}) as { timepoints?: { name?: unknown }[] };
        const names = (timepoints ?? []).map(({ name }) => name);
        if (!names.every((name) => typeof name === "string")) return undefined;
        undo.push({ name: "set_timepoints", input: { names } });
        break;
      }
      case "set_settings": {
        const settings = (before.settings ?? {}) as Record<string, unknown>;
        const back: Record<string, unknown> = {};
        for (const key of Object.keys(input)) back[key] = settings[key] ?? null;
        undo.push({ name: "set_settings", input: back });
        break;
      }
      default:
        return undefined;
    }
  }
  // What was added goes last, newest first: tasks before the images they are on.
  for (const task of [...entry.added.tasks].reverse()) {
    const field = entry.proposal.operations.some((op) => op.name === "add_form_field");
    undo.push(
      field
        ? { name: "remove_form_field", input: { field: task } }
        : { name: "remove_task", input: { task } },
    );
  }
  for (const modality of [...entry.added.modalities].reverse()) {
    undo.push({ name: "remove_modality", input: { modality } });
  }
  return undo;
}

// --- Turns ------------------------------------------------------------------------------------

type TurnEvent =
  | { readonly ask: Question }
  | { readonly propose: Proposal }
  | { readonly refused: Proposal; readonly problems: readonly OperationProblem[] }
  | { readonly say: Say; readonly places?: readonly Place[]; readonly row?: string }
  | { readonly replace: string; readonly said: Say }
  | { readonly remember: Memory };

/** What a turn shows while it runs: thinking, and the text being written. */
export interface TurnDisplay {
  readonly thinking?: (on: Busy) => void;
  readonly stream?: (text: string | undefined) => void;
}

/** Runs one of the driver's methods and returns what it did, in order. */
export async function collect(
  run: (sink: ConversationSink) => Promise<void>,
  display: TurnDisplay | ((on: Busy) => void) = {},
): Promise<TurnEvent[]> {
  const { thinking = () => {}, stream = () => {} } =
    typeof display === "function" ? { thinking: display } : display;
  const events: TurnEvent[] = [];
  const sink: ConversationSink = {
    ask: (question) => events.push({ ask: question }),
    propose: (proposal) => events.push({ propose: proposal }),
    refused: (proposal, problems) => events.push({ refused: proposal, problems }),
    say: (text, { places, row } = {}) =>
      events.push({ say: text, ...(places?.length && { places }), ...(row && { row }) }),
    replace: (text, said) => events.push({ replace: text, said }),
    remember: (memory) => events.push({ remember: memory }),
    thinking,
    stream,
  };
  try {
    await run(sink);
  } finally {
    thinking(false);
    stream(undefined);
  }
  return events;
}

export interface Turn {
  readonly entries: readonly LogEntry[];
  readonly memory: Memory;
  readonly text: string;
  /** A chosen proposal was refused: what followed it in the turn was dropped. */
  readonly refused: boolean;
}

/** The log with any open question closed (a new one takes its place). */
export function closeQuestions(entries: readonly LogEntry[]): LogEntry[] {
  return entries.map((entry) =>
    entry.kind === "question" && !entry.closed ? { ...entry, closed: true } : entry,
  );
}

/**
 * The log, memory and draft after a turn's events: questions asked (closing the open one), chosen
 * proposals applied at once (refused ones logged, the draft unchanged, and the rest of the turn
 * dropped), other proposals left waiting, things said and remembered.
 */
export function playTurn(
  state: Omit<Turn, "refused">,
  events: readonly TurnEvent[],
  context: OperationContext,
  newId: () => string,
): Turn {
  let entries = [...state.entries];
  let { memory, text } = state;
  for (const event of events) {
    if ("ask" in event) {
      const last = entries[entries.length - 1];
      entries =
        last?.kind === "question" && last.question.key === event.ask.key
          ? // The same question again, with nothing after it: it opens again in place.
            [...entries.slice(0, -1), { ...last, question: event.ask, closed: false }]
          : [...closeQuestions(entries), { id: newId(), kind: "question", question: event.ask }];
    } else if ("say" in event) {
      const { say: text, places, row } = event;
      entries.push({
        id: newId(),
        kind: "say",
        text,
        ...(places && { places }),
        ...(row && { row }),
      });
    } else if ("replace" in event) {
      entries.push({ id: newId(), kind: "say", text: event.said });
      text = event.replace;
    } else if ("refused" in event) {
      entries.push({
        id: newId(),
        kind: "proposal",
        proposal: event.refused,
        status: "refused",
        problems: event.problems,
      });
    } else if ("remember" in event) {
      memory = event.remember;
    } else if (event.propose.chosen) {
      const result = applyOperations(text, event.propose.operations, context);
      if (!result.applied) {
        entries.push({
          id: newId(),
          kind: "proposal",
          proposal: event.propose,
          status: "refused",
          problems: result.problems,
        });
        return { entries, memory, text, refused: true };
      }
      const planned = applyPlan(memory, event.propose.plan ?? {});
      entries = acceptedChoice(entries, {
        id: newId(),
        kind: "proposal",
        proposal: event.propose,
        status: "accepted",
        before: text,
        after: result.text,
        added: result.added,
        ...(event.propose.plan && { planBefore: planned.before }),
      });
      text = result.text;
      memory = planned.memory;
    } else {
      entries.push({ id: newId(), kind: "proposal", proposal: event.propose, status: "pending" });
    }
  }
  return { entries, memory, text, refused: false };
}

/** Whether the turn left a question open, so the driver need not be asked for the next one. */
export function asksSomething(entries: readonly LogEntry[]): boolean {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.kind === "question") return !entry.closed;
  }
  return false;
}

/**
 * Plays `run`'s turn, then, when no question is left open, the driver's next one: the
 * driver leads into the stage the conversation is at, or asks nothing more.
 */
export async function takeTurn(
  driver: ConversationDriver,
  state: Omit<Turn, "refused">,
  run: (sink: ConversationSink) => Promise<void>,
  contextFor: (state: Omit<Turn, "refused">) => DriverContext,
  operations: OperationContext,
  newId: () => string,
  display?: TurnDisplay | ((on: Busy) => void),
): Promise<Turn> {
  const first = playTurn(state, await collect(run, display), operations, newId);
  if (asksSomething(first.entries)) return first;
  const context = contextFor(first);
  const second = playTurn(
    first,
    await collect((sink) => driver.next(context, sink), display),
    operations,
    newId,
  );
  return { ...second, refused: first.refused || second.refused };
}
