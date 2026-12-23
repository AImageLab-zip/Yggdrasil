/**
 * The conversation's state on the page: the log and memory kept on this device (`store.ts`), and
 * the person's moves (answer, accept, change, set aside, undo, take a change back, start from an
 * example, select a decision), each played through the driver and the typed operations (`engine.ts`).
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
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
  type Say,
} from "./driver.ts";
import {
  applyOperations,
  asksSomething,
  closeQuestions,
  takeTurn,
  undoOperations,
} from "./engine.ts";
import { applyExample } from "./examples.ts";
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
  /** At work: thinking, or counting the saved annotations a change concerns. */
  readonly thinking: Busy;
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
  /** Changes of a published project taken back, whatever made them. */
  takeBack(changes: readonly DraftChange[]): Promise<void>;
  /** Asks again what to do with one group of saved annotations. */
  askAgain(group: Group): Promise<void>;
  /** Back to the first screen: the log and memory forgotten, and the draft as `text`, if given. */
  reset(text?: string): void;
}

const newId = () => crypto.randomUUID();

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

  const commit = (next: State) => {
    const before = latest.current.text;
    latest.current = next;
    const { entries, memory } = next;
    void saveConversation(queryClient, projectId, { entries, memory, base: version });
    if (next.text !== before) setText(next.text);
  };

  /** A turn is being played: `start` waits for it rather than asking a question of its own. */
  const busy = useRef(false);

  /** Plays `run` and, when nothing is left open, the driver's next question. */
  const play = async (state: State, run: (sink: ConversationSink) => Promise<void>) => {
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
      const entries = update(id, (current) =>
        result.applied
          ? {
              ...(current as ProposalEntry),
              proposal,
              status: "accepted",
              before: state.text,
              after: result.text,
              added: result.added,
            }
          : {
              ...(current as ProposalEntry),
              proposal,
              status: "refused",
              problems: result.problems,
            },
      );
      await continueFrom({ ...state, entries, text: result.text });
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
        memory = { ...memory, marksDone: false, readersDone: false };
        const entries = closeQuestions(update(id, (e) => ({ ...e, status: "undone" }) as LogEntry));
        await continueFrom({ entries, memory, text: entry.before });
        return;
      }
      if (entry.kind !== "proposal" || entry.status !== "accepted") return;
      const decision = entry.proposal.decision;
      if (decision === "readers") memory = { ...memory, readersDone: false };
      if (decision === "marks") memory = { ...memory, marksDone: false };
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
      const entries = closeQuestions(
        update(id, (e) => ({ ...(e as ProposalEntry), status: "undone" })),
      );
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
    async takeBack(changes) {
      if (readOnly || busy.current) return;
      const state = latest.current;
      // A question about saved annotations, or whether there is anything else, may no longer
      // stand: it closes and is asked again if it does. The assistant's own stays open.
      const open = openQuestion(state.entries)?.question.key ?? "";
      const entries =
        asksExisting(open) || open.startsWith("change.")
          ? closeQuestions(state.entries)
          : [...state.entries];
      await play({ ...state, entries }, async (sink) =>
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
      commit({ entries: [], memory: {}, text: next ?? latest.current.text });
    },
  };
}
