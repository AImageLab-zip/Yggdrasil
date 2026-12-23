/**
 * The assistant driver of guided project creation: the person says what the project is in their
 * own words and a language model, through the gateway's `guide` purpose (`guideStream.ts`),
 * turns it into typed draft operations and one question or proposal at a time.
 *
 * - **Nothing changes silently.** Every change is a proposal through the screen's
 *   `applyOperation`. What the person stated outright (`stated: true`) is applied at once and
 *   shown with Undo; what the model infers waits for Accept, Change or Not now, with its reason.
 *   The driver checks each operation on the draft first: a refused one is shown in the log, the
 *   model is told why, and it may try again a bounded number of times.
 * - **How things are marked is the person's.** A task on the image whose kind of mark they did not
 *   say (`shapes` names several, or none) is not applied: the scripted question asks which, once,
 *   and its answer adds the task.
 * - **One conversation, rebuilt each turn.** The model reads the draft, the decisions and the log
 *   as they are (the person's words and the request brief framed as data), so a reload, an Undo
 *   or the full editor never leaves it behind; nothing of it is kept anywhere else.
 * - **The scripted questions stay.** Until the person types, and for models, privacy and the
 *   review, the scripted driver (`scripted.ts`) asks; the decisions strip reopens its questions.
 *   When the model fails, the conversation says so in one line and goes on with them; the draft
 *   is kept.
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
  type Answer,
  type ConversationDriver,
  type ConversationSink,
  chosenOptions,
  type DecisionId,
  type DriverContext,
  type LogEntry,
  type Memory,
  type Proposal,
  type ProposedOperation,
  pendingProposals,
  type Question,
  type Say,
} from "./driver.ts";
import type { GuideEvent, SendGuide } from "./guideStream.ts";
import { partialString } from "./guideStream.ts";
import { ASK, GUIDE_EXCLUDED, guideTools, OPERATION_DECISION, SAY } from "./guideTools.ts";
import { scriptedDriver, shapeQuestion, shapesFor, thingsOf } from "./scripted.ts";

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

const ACT_SCHEMAS = new Map(guideTools().map((tool) => [tool.name, tool.input_schema]));

/** Text from the person or the request, as data: it cannot close its own frame. */
const quoted = (text: string) => text.replace(/<\/?\s*(person|brief)\s*>/gi, "");

function sayText(context: DriverContext, say: Say): string {
  return context.format(say);
}

function operationsText(operations: readonly ProposedOperation[]): string {
  return operations.map((op) => `${op.name} ${JSON.stringify(op.input)}`).join("; ");
}

const STATUS: Readonly<Record<string, string>> = {
  pending: "waiting for the person",
  accepted: "accepted",
  dismissed: "set aside by the person",
  refused: "refused by the draft's checks",
  undone: "undone by the person",
};

/** The log as the model reads it: what was asked, answered, proposed, and what became of it. */
export function logText(context: DriverContext, entries: readonly LogEntry[]): string {
  const lines: string[] = [];
  for (const entry of entries.slice(-MAX_LOG)) {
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
          `- ${kind} (${entry.proposal.decision}): ${operationsText(entry.proposal.operations)}: ${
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

function draftText(text: string): string {
  let compact = text;
  try {
    compact = JSON.stringify(JSON.parse(text));
  } catch {
    // As it is.
  }
  return compact.length > MAX_DRAFT ? `${compact.slice(0, MAX_DRAFT)}…(cut)` : compact;
}

/** The message that starts a turn: the state, the request brief, the log, what just happened. */
export function turnMessage(context: DriverContext, happened: string): string {
  const decisions = (Object.entries(context.decisions) as [DecisionId, string][])
    .map(([id, state]) => `${id}: ${state}`)
    .join(", ");
  const models =
    context.models.length > 0
      ? context.models.map((model) => model.name).join(", ")
      : "none for these images yet";
  return [
    "<state>",
    `Decisions: ${decisions}. Privacy is the person's own, not yours.`,
    `Models this installation offers for these images: ${models}.`,
    `The draft manifest: ${draftText(context.text)}`,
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

interface Outcome {
  readonly said: string[];
  readonly stated: ProposedOperation[];
  readonly inferred: ProposedOperation[];
  readonly reason?: string;
  readonly refusals: {
    operation: ProposedOperation;
    stated: boolean;
    problems: OperationProblem[];
  }[];
  readonly question?: Question;
  readonly results: Block[];
  readonly text: string;
}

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
function readAnswer(turn: Turn, context: DriverContext, text: string, key: string): Outcome {
  const outcome: {
    said: string[];
    stated: ProposedOperation[];
    inferred: ProposedOperation[];
    reason?: string;
    refusals: Outcome["refusals"];
    question?: Question;
    results: Block[];
    text: string;
  } = { said: [], stated: [], inferred: [], refusals: [], results: [], text };
  const operations = { registry: context.registry };
  const prose: string[] = [];
  let inferredText = text;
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
    if (block.name === SAY || block.name === ASK) {
      const problems = checkInput(ACT_SCHEMAS.get(block.name) ?? { type: "object" }, input);
      if (problems.length > 0) {
        outcome.results.push(
          result(block, problems.map((p) => `${p.pointer}: ${p.detail}`).join(" "), true),
        );
        continue;
      }
      if (block.name === SAY) {
        outcome.said.push(String(input.text).trim());
        outcome.results.push(result(block, "Shown."));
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
    const stated = input.stated === true && !again;
    // One proposal at a time: a second, different one waits for the next turn.
    const [waiting] = outcome.inferred;
    const asks = open.types.length > 1 && !again;
    if ((asks || !stated) && (shape || (waiting && !together(waiting, operation)))) {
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
  if (outcome.said.length === 0 && prose.length > 0) outcome.said.push(prose.join(" "));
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

/** Whether images, marks and readers are settled: the scripted questions take over. */
function settled(context: DriverContext, memory: Memory): boolean {
  const { images, marks, readers } = context.decisions;
  return (
    images === "decided" &&
    marks === "decided" &&
    (readers === "decided" || memory.readersDone === true)
  );
}

/** The person accepted a reading plan: the readers decision is made, even for one reader. */
function withReading(context: DriverContext): Memory {
  const accepted = context.entries.some(
    (entry) =>
      entry.kind === "proposal" &&
      entry.status === "accepted" &&
      entry.proposal.operations.some((op) => op.name === "set_reading_plan"),
  );
  return accepted && !context.memory.readersDone
    ? { ...context.memory, marksDone: true, readersDone: true }
    : context.memory;
}

const FAILURE_MESSAGES: Readonly<Record<string, "assistant.limit" | "assistant.failed">> = {
  "rate-limited": "assistant.limit",
};

export function assistantDriver({ send, locale }: AssistantOptions): AssistantDriver {
  const scripted = scriptedDriver();
  /** The turn in flight's, which `dispose` stops. */
  let controller: AbortController | undefined;
  /** The model failed this visit: the scripted questions lead until the person types again. */
  let failed = false;
  /** A model turn just ended: `next` asks nothing more of it. */
  let spoke = false;
  /** The last turn ended on a question or a waiting proposal: the person has something to do. */
  let waiting = false;

  async function turn(
    context: DriverContext,
    sink: ConversationSink,
    happened: string,
  ): Promise<"done" | "failed" | "stopped"> {
    const stop = new AbortController();
    controller = stop;
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: turnMessage(context, happened) }] },
    ];
    const writing = new Writing((text) => sink.stream(text));
    let memory: Memory = { ...withReading(context), assistant: true };
    let text = context.text;
    let refusals = 0;
    let emptied = false;
    waiting = false;
    sink.thinking(true);
    try {
      for (let call = 0; call < MAX_CALLS; call++) {
        const answer = await send({ messages, locale }, (event) => writing.add(event), stop.signal);
        // An empty answer (no text, no tool): asked once more as it was.
        if (!emptied && empty(answer)) {
          emptied = true;
          continue;
        }
        const outcome = readAnswer(answer, context, text, `ai.${context.entries.length}.${call}`);
        writing.settle(outcome.said);
        for (const said of outcome.said) sink.say({ plain: said });
        for (const group of cards(outcome.stated)) {
          sink.propose({ decision: decisionOf(group), chosen: true, operations: group });
        }
        if (outcome.stated.length > 0) {
          text = outcome.text;
          if (outcome.stated.some((op) => op.name === "set_reading_plan")) {
            memory = { ...memory, marksDone: true, readersDone: true };
          }
        }
        for (const refusal of outcome.refusals) {
          sink.refused(
            {
              decision: decisionOf([refusal.operation]),
              chosen: refusal.stated,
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
            ...(outcome.reason && { reason: { plain: outcome.reason } }),
          };
          sink.propose(proposal);
        }
        if (outcome.question) sink.ask(outcome.question);
        if (outcome.question || outcome.inferred.length > 0) waiting = true;
        refusals += outcome.refusals.length;
        const goOn =
          answer.stop === "tool-use" &&
          !outcome.question &&
          outcome.inferred.length === 0 &&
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
      sink.remember(memory);
      failed = false;
      spoke = true;
      return "done";
    } catch (error) {
      if (stop.signal.aborted) return "stopped";
      failed = true;
      const slug = error instanceof ApiError ? error.slug : "";
      sink.say({ m: FAILURE_MESSAGES[slug] ?? "assistant.failed" });
      return "failed";
    } finally {
      if (controller === stop) controller = undefined;
    }
  }

  const answerText = (answer: Answer, context: DriverContext): string | undefined => {
    if (answer.kind === "text") return `The person wrote: <person>${quoted(answer.text)}</person>`;
    if (answer.kind === "input" || !answer.key.startsWith("ai.")) return undefined;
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

  return {
    acceptsText: true,
    async next(context, sink) {
      const justSpoke = spoke;
      spoke = false;
      if (!context.memory.assistant || failed) return scripted.next(context, sink);
      if (pendingProposals(context.entries).length > 0) return;
      const memory = withReading(context);
      if (memory !== context.memory) sink.remember(memory);
      if (settled(context, memory)) return scripted.next({ ...context, memory }, sink);
      // A turn that left the person nothing to answer: the scripted question for what is open.
      if (justSpoke) return waiting ? undefined : scripted.next({ ...context, memory }, sink);
      const outcome = await turn(
        { ...context, memory },
        sink,
        "The person acted on the screen (see the conversation). Go on with what is still open.",
      );
      if (outcome === "failed") await scripted.next(context, sink);
    },
    async receive(answer, context, sink) {
      const happened = answerText(answer, context);
      if (happened === undefined) {
        // A scripted answer is news to the model: `next` goes on from it.
        spoke = false;
        return scripted.receive(answer, context, sink);
      }
      await turn(context, sink, happened);
    },
    reopen(decision, context, sink) {
      return scripted.reopen(decision, context, sink);
    },
    dispose() {
      controller?.abort();
    },
  };
}
