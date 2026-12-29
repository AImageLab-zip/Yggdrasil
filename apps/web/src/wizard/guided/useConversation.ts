/**
 * The conversation's state on the page: the log and memory kept on this device (`store.ts`), and
 * the person's moves (answer, accept, change, set aside, undo, take a change back, start from an
 * example, select a decision), each played through the driver and the typed operations (`engine.ts`).
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { stable } from "../canonical.ts";
import type { DraftChange } from "../changes.ts";
import type { Group } from "../migration.ts";
import type { NormaliseContext } from "../normalize.ts";
import type { OperationContext } from "../operations.ts";
import type { StarterTemplate } from "../templates.ts";
import { asksExisting, existingQuestion, takeChangesBack } from "./change.ts";
import {
  type Answer,
  type Busy,
  type ConversationDriver,
  type ConversationSink,
  type DecisionId,
  type DriverContext,
  type LogEntry,
  type Memory,
  openQuestion,
  type ProposalEntry,
  type ProposedOperation,
  pass,
  type Question,
  type Say,
  stageOf,
} from "./driver.ts";
import {
  acceptedChoice,
  applyOperations,
  applyPlan,
  asksSomething,
  closeQuestions,
  collect,
  playTurn,
  settleProposals,
  takeTurn,
  undoneChoice,
  undoOperations,
  undoPlan,
} from "./engine.ts";
import { applyExample } from "./examples.ts";
import type { Act } from "./stages.ts";
import { type Conversation, conversationAt, conversationQuery, saveConversation } from "./store.ts";

interface State {
  readonly entries: readonly LogEntry[];
  readonly memory: Memory;
  readonly text: string;
}

export interface ConversationApi {
  readonly entries: readonly LogEntry[];
  readonly memory: Memory;
  readonly loaded: boolean;
  /** At work: thinking, counting the saved annotations a change concerns, or adding a word. */
  readonly thinking: Busy;
  /** At work on something the person waits for: nothing else can be done meanwhile. */
  readonly busy: boolean;
  /** What the driver is writing now (an assistant's sentence while the model writes it). */
  readonly streaming: string | undefined;
  /** Starts the questions from what is open. */
  start(): Promise<void>;
  /** Closes the open question (decided elsewhere), says `said`, and asks the next. */
  advance(said?: Say): Promise<void>;
  /** The person's answer, shown in the log as `shown`. */
  answer(answer: Answer, shown: Say): Promise<void>;
  /** Accepts a waiting proposal, with `operations` when the person changed it. */
  accept(id: string, operations?: readonly ProposedOperation[]): Promise<void>;
  /** "Not now": sets a waiting proposal aside. */
  dismiss(id: string): Promise<void>;
  /** Shows a set-aside proposal again. */
  restore(id: string): void;
  /** Whether Undo can take an accepted proposal or example back on the draft as it is. */
  canUndo(entry: LogEntry): boolean;
  undo(id: string): Promise<void>;
  example(template: StarterTemplate): Promise<void>;
  reopen(decision: DecisionId): Promise<void>;
  /** A row of the screen's lists: its operations and choices, applied at once with Undo. */
  act(decision: DecisionId, act: Act): Promise<void>;
  /** A choice already made, pressed again: the proposals that would change it are set aside. */
  keep(decision: DecisionId, act: Act): void;
  /** Asks a question of the screen's own (how a task is marked). */
  ask(question: Question): Promise<void>;
  /** On from the stage shown, to the first one not passed yet. */
  goOn(): Promise<void>;
  /** Changing a published project: closes the list of what is possible. */
  closeStage(): void;
  /** Changes of a published project taken back, whatever made them. */
  takeBack(changes: readonly DraftChange[]): Promise<void>;
  /** Asks again what to do with one group of saved annotations. */
  askAgain(group: Group): Promise<void>;
  /** Back to the first screen: the log and memory forgotten, and the draft as `text`, if given. */
  reset(text?: string): void;
}

const newId = () => crypto.randomUUID();

/**
 * The log before a change that was not an answer. A question about saved annotations, or whether
 * there is anything else, may no longer stand: it closes, and is asked again if it does. The
 * stage's question and the assistant's own stay open.
 */
function afterChange(entries: readonly LogEntry[]): LogEntry[] {
  const open = openQuestion(entries)?.question.key ?? "";
  return asksExisting(open) || open.startsWith("change.") ? closeQuestions(entries) : [...entries];
}

export function useConversation({
  projectId,
  driver,
  text,
  setText,
  contextFor,
  operations,
  normalise,
  readOnly,
  version = 0,
  begun = true,
}: {
  projectId: string;
  /** The published version it is about changing; 0 while the project is being created. */
  version?: number;
  /** There is a draft: without one, a log of changes is of a draft discarded elsewhere. */
  begun?: boolean;
  driver: ConversationDriver;
  text: string;
  setText: (text: string) => void;
  /** The driver's view of a state (decisions derived from it). */
  contextFor: (state: State) => DriverContext;
  operations: OperationContext;
  normalise: NormaliseContext;
  readOnly: boolean;
}): ConversationApi {
  const queryClient = useQueryClient();
  const stored = useQuery(conversationQuery(projectId));
  const kept = conversationAt(stored.data, version);
  const conversation: Conversation =
    begun || !kept.entries.some((entry) => entry.kind === "proposal" && entry.status === "accepted")
      ? kept
      : conversationAt(undefined, version);
  const [thinking, setThinking] = useState<Busy>(false);
  const [streaming, setStreaming] = useState<string | undefined>(undefined);
  // Moves read the state as it is when they run, not as it was rendered.
  const latest = useRef<State>({ ...conversation, text });
  latest.current = { entries: conversation.entries, memory: conversation.memory, text };
  // So does what a turn writes at its end: the project's key may be made while the assistant
  // answers, and the draft is then another one, the admins' shared one.
  const write = useRef(setText);
  write.current = setText;

  const commit = (next: State) => {
    const before = latest.current.text;
    latest.current = next;
    const { entries, memory } = next;
    void saveConversation(queryClient, projectId, { entries, memory, base: version });
    if (next.text !== before) write.current(next.text);
  };

  /** A turn is being played: `start` waits for it rather than asking a question of its own. */
  const busy = useRef(false);

  /** The word about a stage in flight; each move of the person drops it (`interrupt`). */
  const commenting = useRef(0);
  const interrupt = () => {
    commenting.current++;
    driver.interrupt?.();
    setThinking((now) => (now === "commenting" ? false : now));
    setStreaming(undefined);
  };
  useEffect(
    () => () => {
      commenting.current++;
    },
    [],
  );

  /** The driver's word about the stage just opened: added when it comes, unless the person acts. */
  const comment = async () => {
    if (!driver.comment) return;
    const run = ++commenting.current;
    const mine = () => run === commenting.current;
    const context = contextFor(latest.current);
    const events = await collect((sink) => driver.comment?.(context, sink) ?? Promise.resolve(), {
      thinking: (on) => mine() && setThinking(on),
      stream: (text) => mine() && setStreaming(text),
    });
    if (!mine() || events.length === 0) return;
    const { entries, memory, text } = playTurn(latest.current, events, operations, newId);
    commit({ entries, memory, text });
  };

  /** Plays `run` and, when nothing is left open, the driver's next question. */
  const play = async (state: State, run: (sink: ConversationSink) => Promise<void>) => {
    interrupt();
    busy.current = true;
    try {
      const turn = await takeTurn(driver, state, run, contextFor, operations, newId, {
        thinking: setThinking,
        stream: setStreaming,
      });
      commit({ entries: turn.entries, memory: turn.memory, text: turn.text });
    } finally {
      busy.current = false;
    }
  };

  /** After a move on the log: the next question when none is open. */
  const continueFrom = async (state: State) => {
    interrupt();
    if (asksSomething(state.entries)) commit(state);
    else await play(state, (sink) => driver.next(contextFor(state), sink));
  };

  const update = (id: string, change: (entry: LogEntry) => LogEntry) =>
    latest.current.entries.map((entry) => (entry.id === id ? change(entry) : entry));

  const find = (id: string) => latest.current.entries.find((entry) => entry.id === id);

  return {
    entries: conversation.entries,
    memory: conversation.memory,
    loaded: stored.data !== undefined,
    thinking,
    busy: thinking === true || thinking === "counting",
    streaming,
    async start() {
      if (readOnly || busy.current) return;
      await continueFrom(latest.current);
    },
    async advance(said) {
      if (readOnly) return;
      const state = latest.current;
      const entries = closeQuestions(state.entries);
      if (said) entries.push({ id: newId(), kind: "say", text: said });
      await continueFrom({ ...state, entries });
    },
    async answer(answer, shown) {
      if (readOnly) return;
      const state = latest.current;
      const entries = [
        ...closeQuestions(state.entries),
        { id: newId(), kind: "answer" as const, text: shown },
      ];
      const next = { ...state, entries };
      // The answer shows at once: a driver that asks a model takes a while to reply.
      busy.current = true;
      commit(next);
      await play(next, (sink) => driver.receive(answer, contextFor(next), sink));
    },
    async accept(id, changed) {
      if (readOnly) return;
      const entry = find(id);
      if (entry?.kind !== "proposal" || entry.status !== "pending") return;
      const state = latest.current;
      const operationsToApply = changed ?? entry.proposal.operations;
      const result = applyOperations(state.text, operationsToApply, operations);
      const proposal = { ...entry.proposal, operations: operationsToApply };
      const planned = applyPlan(state.memory, proposal.plan ?? {});
      const entries = result.applied
        ? acceptedChoice(state.entries, {
            ...entry,
            proposal,
            status: "accepted",
            before: state.text,
            after: result.text,
            added: result.added,
            ...(proposal.plan && { planBefore: planned.before }),
          })
        : update(id, (current) => ({
            ...(current as ProposalEntry),
            proposal,
            status: "refused",
            problems: result.problems,
          }));
      await continueFrom({
        ...state,
        entries,
        text: result.text,
        ...(result.applied && { memory: planned.memory }),
      });
    },
    async dismiss(id) {
      if (readOnly) return;
      const entries = update(id, (entry) =>
        entry.kind === "proposal" ? { ...entry, status: "dismissed" } : entry,
      );
      await continueFrom({ ...latest.current, entries });
    },
    restore(id) {
      if (readOnly) return;
      commit({
        ...latest.current,
        entries: update(id, (entry) =>
          entry.kind === "proposal" && entry.status === "dismissed"
            ? { ...entry, status: "pending" }
            : entry,
        ),
      });
    },
    canUndo(entry) {
      if (readOnly) return false;
      if (entry.kind === "example") return entry.status === "accepted" && entry.after === text;
      if (entry.kind !== "proposal" || entry.status !== "accepted") return false;
      // A plan chosen since then is not taken back by undoing an earlier one.
      const { plan } = entry.proposal;
      if (plan?.folders && stable(plan.folders) !== stable(conversation.memory.folders))
        return false;
      if (plan?.models && stable(plan.models) !== stable(conversation.memory.models)) return false;
      return entry.after === text || undoOperations(entry) !== undefined;
    },
    async undo(id) {
      if (readOnly) return;
      const entry = find(id);
      const state = latest.current;
      if (!entry) return;
      let memory = state.memory;
      if (entry.kind === "example") {
        if (entry.status !== "accepted" || entry.after !== state.text) return;
        // Back to the images, as before the example.
        const { passed: _passed, stage: _stage, led: _led, ...rest } = memory;
        memory = rest;
        const entries = closeQuestions(update(id, (e) => ({ ...e, status: "undone" }) as LogEntry));
        await continueFrom({ entries, memory, text: entry.before });
        return;
      }
      if (entry.kind !== "proposal" || entry.status !== "accepted") return;
      const decision = entry.proposal.decision;
      memory = undoPlan(memory, entry);
      let next: string;
      if (entry.after === state.text && entry.before !== undefined) next = entry.before;
      else {
        const reverse = undoOperations(entry);
        if (!reverse) return;
        const result = applyOperations(state.text, reverse, operations);
        if (!result.applied) {
          // Refused: the reason goes in the log, the draft stays as it is.
          commit({
            ...state,
            entries: [
              ...state.entries,
              {
                id: newId(),
                kind: "proposal",
                proposal: { decision, operations: reverse, chosen: true },
                status: "refused",
                problems: result.problems,
              },
            ],
          });
          return;
        }
        next = result.text;
      }
      const entries = afterChange(undoneChoice(state.entries, id));
      await continueFrom({ entries, memory, text: next });
    },
    async example(template) {
      if (readOnly) return;
      const state = latest.current;
      const applied = applyExample(template, normalise, state.memory);
      const entries: LogEntry[] = [
        ...closeQuestions(state.entries),
        {
          id: newId(),
          kind: "example",
          template: template.id,
          status: "accepted",
          before: state.text,
          after: applied.text,
        },
      ];
      await continueFrom({ entries, memory: applied.memory, text: applied.text });
    },
    async reopen(decision) {
      if (readOnly) return;
      const state = latest.current;
      await play(state, (sink) => driver.reopen(decision, contextFor(state), sink));
    },
    async act(decision, act) {
      if (readOnly || busy.current) return;
      const state = latest.current;
      await play({ ...state, entries: afterChange(state.entries) }, async (sink) =>
        sink.propose({
          decision,
          chosen: true,
          operations: act.operations ?? [],
          ...(act.plan && { plan: act.plan }),
        }),
      );
    },
    keep(decision, act) {
      if (readOnly || busy.current) return;
      const state = latest.current;
      const entries = settleProposals(state.entries, {
        decision,
        chosen: true,
        operations: act.operations ?? [],
        ...(act.plan && { plan: act.plan }),
      });
      if (entries.some((entry, at) => entry !== state.entries[at])) {
        interrupt();
        commit({ ...state, entries });
      }
    },
    async ask(question) {
      if (readOnly || busy.current) return;
      await play(latest.current, async (sink) => sink.ask(question));
    },
    async goOn() {
      if (readOnly || busy.current) return;
      const state = latest.current;
      const stage = stageOf(state.memory);
      if (!stage) return;
      const memory = pass(state.memory, stage);
      await continueFrom({
        ...state,
        entries: closeQuestions(state.entries),
        memory:
          stage === "models" && memory.models === undefined
            ? { ...memory, models: "none" }
            : memory,
      });
      await comment();
    },
    closeStage() {
      const { stage: _stage, ...memory } = latest.current.memory;
      commit({ ...latest.current, memory });
    },
    async takeBack(changes) {
      if (readOnly || busy.current) return;
      const state = latest.current;
      await play({ ...state, entries: afterChange(state.entries) }, async (sink) =>
        takeChangesBack(changes, contextFor(state), sink),
      );
    },
    async askAgain(group) {
      if (readOnly || busy.current) return;
      const state = latest.current;
      const { change } = contextFor(state);
      if (!change) return;
      const { [group.key]: _asked, ...existing } = state.memory.existing ?? {};
      const entries = closeQuestions(state.entries);
      await play({ ...state, entries, memory: { ...state.memory, existing } }, async (sink) =>
        sink.ask(existingQuestion(group, state.text, change)),
      );
    },
    reset(next) {
      if (readOnly || busy.current) return;
      interrupt();
      commit({ entries: [], memory: {}, text: next ?? latest.current.text });
    },
  };
}
