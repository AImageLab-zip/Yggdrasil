/**
 * The conversation about a project: what the log holds, the five decisions, and the seam a
 * conversation driver plugs into. It creates a project (no version yet), or changes a published
 * one (`DriverContext.change`): the same log, operations and screen, with the published version
 * to compare with and, when a change takes away what saved annotations use, one question on what
 * to do with them (`change.ts`).
 *
 * A driver asks questions (with quick answers or a short typed input), proposes typed draft
 * operations (`operations.ts`), says things, and reports that it is thinking. The screen applies
 * proposals through `applyOperation` only, shows refusals in the log, and hands the person's
 * answers back to the driver. The scripted driver (`scripted.ts`) works without a language model;
 * an assistant driver plugs into the same interface and turns on the free-text composer by
 * saying it `acceptsText`.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import type { DraftChange } from "../changes.ts";
import type { Decisions, Group } from "../migration.ts";
import type { OperationContext, OperationName, OperationProblem } from "../operations.ts";
import type { GuidedMessageKey } from "./messages.ts";

/**
 * The five decisions, in the order the conversation walks them, each a stage of the screen.
 * `privacy` is called "Details" on the screen: the title, the sites, retention, the ethics
 * reference. Kept conversations name it so.
 */
export const DECISIONS = ["images", "marks", "readers", "models", "privacy"] as const;
export type DecisionId = (typeof DECISIONS)[number];

/**
 * A decision's state: nothing chosen yet, a proposal waiting for the person (violet), decided
 * (green), or a problem that needs the person (amber outline).
 */
export type DecisionState = "open" | "proposed" | "decided" | "attention";

/**
 * Text in the log, kept as data so a restored log reads in the current language: a message of
 * the screen's catalog, text as written (the person's own words, an assistant's), or the name or
 * description of a registered modality plugin.
 */
export type Say =
  | { readonly m: GuidedMessageKey; readonly v?: Readonly<Record<string, string | number>> }
  | { readonly plain: string }
  | { readonly modality: string; readonly part: "name" | "description" }
  /** Several texts as one list ("CT, X-rays and photos"): the answers to a multiple choice. */
  | { readonly list: readonly Say[] };

/** A quick answer: an option tile with its one line on what it means in practice. */
export interface QuestionOption {
  readonly id: string;
  readonly label: Say;
  readonly help?: Say;
  /**
   * In a question with several answers, one that cannot go with the others ("Forms only, no
   * images", "No models for now"): it answers on its own, at once.
   */
  readonly exclusive?: boolean;
  /** The one advised for what the person described. */
  readonly recommended?: boolean;
}

export interface Question {
  /** The script's key for it (`stage.images`, `marks.shape`…), which an answer names. */
  readonly key: string;
  readonly decision: DecisionId;
  readonly text: Say;
  readonly help?: Say;
  readonly options?: readonly QuestionOption[];
  /** The person may choose several of the options, unless they exclude each other. */
  readonly multiple?: boolean;
  /** What the driver needs back with the answer (the operation a marking question completes). */
  readonly context?: Readonly<Record<string, string>>;
}

export interface ProposedOperation {
  readonly name: OperationName;
  readonly input: unknown;
}

/**
 * How the work is divided into folders of patients (spec §6), made empty once the project
 * exists: folders are no part of the manifest, so the conversation keeps the plan.
 */
export interface FolderPlan {
  /** `none`: one open list; a folder for each reader; or a number of batches. */
  readonly divide: "none" | "readers" | "batches";
  /** How many folders (1 for an open list, which has none). */
  readonly count: number;
  /** One more, small folder that two people read, to measure their agreement. */
  readonly twice: boolean;
}

/** A model of the installation's catalog, chosen for the project. */
export interface ModelChoice {
  /** Its catalog entry. */
  readonly id: string;
  /** The tasks it is for, where somebody picked them; else the ones that fit it best. */
  readonly tasks?: readonly string[];
}

/** What is chosen outside the manifest, kept by the conversation and carried out at creation. */
export interface Plan {
  readonly folders?: FolderPlan;
  /** Models from the installation's catalog, or none for now. */
  readonly models?: "none" | readonly ModelChoice[];
}

export interface Proposal {
  readonly decision: DecisionId;
  /** Applied in order, all or none. */
  readonly operations: readonly ProposedOperation[];
  /** What it chooses outside the manifest, applied with the operations. */
  readonly plan?: Plan;
  /**
   * The person chose it (a quick answer): applied at once, shown as accepted with Undo. Otherwise
   * it waits for Accept, Change or Not now.
   */
  readonly chosen: boolean;
  /** Why it is proposed, in one line. */
  readonly reason?: Say;
  /** The assistant made it: the log puts it under its name even when it says nothing else. */
  readonly assistant?: true;
}

/** The person's answer to the question with `key`. */
export type Answer =
  | {
      readonly kind: "option";
      readonly key: string;
      readonly option: string;
      readonly context?: Readonly<Record<string, string>>;
    }
  /** Several options of a question that takes several (`multiple`), in the order offered. */
  | {
      readonly kind: "options";
      readonly key: string;
      readonly options: readonly string[];
      readonly context?: Readonly<Record<string, string>>;
    }
  /** Free text, only to a driver that `acceptsText`. */
  | { readonly kind: "text"; readonly text: string };

/** What the conversation remembers besides the draft: choices that live outside the manifest. */
export interface Memory extends Plan {
  /** The stages the person went on from, with "Go on" or by saying what they decide. */
  readonly passed?: readonly DecisionId[];
  /** The stage the person went back to, or opened to see what is possible. */
  readonly stage?: DecisionId;
  /** The stage already led into in the log: its question, or the assistant's own words. */
  readonly led?: DecisionId | "done";
  /** The person talked to the assistant (typed free text): it leads the conversation since. */
  readonly assistant?: boolean;
  /**
   * What to do with saved annotations and answers that use what the draft takes away, as the
   * person answered: by group (`migration.ts`), the ID to change them to, or null to archive them.
   */
  readonly existing?: Readonly<Record<string, string | null>>;
}

/** One open list: how a project without folders is read. */
export const NO_FOLDERS: FolderPlan = { divide: "none", count: 1, twice: false };

/** The stage a new project's conversation is at; undefined once every one was passed. */
export function stageOf(memory: Memory): DecisionId | undefined {
  return memory.stage ?? DECISIONS.find((decision) => !memory.passed?.includes(decision));
}

/** The person goes on from `decision`: to the first stage not passed yet. */
export function pass(memory: Memory, ...decisions: readonly DecisionId[]): Memory {
  const { stage: _stage, ...rest } = memory;
  return { ...rest, passed: [...new Set([...(memory.passed ?? []), ...decisions])] };
}

/** `Memory.existing` as the migration reads it. */
export const existingDecisions = (memory: Memory): Decisions =>
  new Map(Object.entries(memory.existing ?? {}));

/** When a model works: by itself on new data, when a person starts it, or while they mark. */
export type ModelRuns = "on-upload" | "manual" | "interactive";

/** A model the installation offers that reads the draft's images (`models.ts`). */
export interface ModelOffer {
  readonly id: string;
  readonly name: string;
  /** Its author's words on what it is for. */
  readonly description?: string;
  /** The project's tasks can hold everything it writes, and it has all it reads. */
  readonly fits: boolean;
  readonly runs: ModelRuns;
  /** Its processor was heard of lately: something would pick up its work. */
  readonly running: boolean;
  /** The tasks that can hold what it writes, and which of them it would be connected to. */
  readonly tasks: readonly { readonly id: string; readonly name: string }[];
  readonly bound: readonly string[];
  /** What it needs before it fits, in the interface's language; and the tasks that would do. */
  readonly needs?: string;
  readonly adds?: readonly ProposedOperation[];
}

/** Saved work that uses what the draft takes away, counted by this browser. */
export interface Existing {
  readonly groups: readonly Group[];
  /** Patients' forms that could not be read: no form field can change until they can. */
  readonly unreadablePatients: number;
}

/** What changing a published project adds to the context. */
export interface ChangeContext {
  /** The published version, and its text as the admin reads it. */
  readonly version: number;
  readonly base: string;
  /** Counts the saved annotations and answers that use what `text` takes from `base`. */
  readonly existing: (text: string) => Promise<Existing>;
  /** What the draft changes in it so far, and a change in the interface's words. */
  readonly changes: (text: string) => readonly DraftChange[];
  readonly describe: (change: DraftChange) => string;
  /** How a change is taken back and checked (`takeBack`). */
  readonly operations: OperationContext;
}

/** What the driver reads of a row of the screen's lists (`stages.ts`). */
export interface ListedRow {
  readonly id: string;
  readonly stage: DecisionId;
  readonly label: string;
  /** Already in the draft or the plan. */
  readonly on: boolean;
}

export interface DriverContext {
  /** Set when the project is published and the draft is its next version. */
  readonly change?: ChangeContext;
  /** The draft, exact JSON text. */
  readonly text: string;
  readonly registry: PluginRegistry;
  readonly decisions: Readonly<Record<DecisionId, DecisionState>>;
  /** The log so far (what was asked, answered, proposed and what became of it). */
  readonly entries: readonly LogEntry[];
  readonly memory: Memory;
  /** The installation's models that read the draft's images: those that fit first. */
  readonly models: readonly ModelOffer[];
  /** Everything the screen lists, stage by stage, for this draft or for `text`. */
  readonly rows: (text?: string) => readonly ListedRow[];
  /** The project's request brief, when it has one. */
  readonly brief?: string;
  /** A message in the interface's language (names the driver writes into the draft). */
  readonly format: (say: Say) => string;
}

/** Screens where what this conversation does not change is changed, shown as links in the log. */
export const PLACES = ["people", "folders", "processors", "details", "quota", "editor"] as const;
export type Place = (typeof PLACES)[number];

/**
 * What a driver is at: thinking or counting saved annotations while the person waits, or adding a
 * word about the stage just opened, which the person need not wait for.
 */
export type Busy = boolean | "counting" | "commenting";

/** Where a driver's turns go: the screen's log. */
export interface ConversationSink {
  ask(question: Question): void;
  propose(proposal: Proposal): void;
  /**
   * A proposal the driver tried and the operations refused (it checks its own before proposing):
   * shown as refused, the draft unchanged; the rest of the turn goes on.
   */
  refused(proposal: Proposal, problems: readonly OperationProblem[]): void;
  /** `places`: links to where it is done; `row`: the row it is about, whose card opens under it. */
  say(text: Say, about?: { readonly places?: readonly Place[]; readonly row?: string }): void;
  remember(memory: Memory): void;
  /** Changes taken back: the draft as `text`, and what was done, in the log. */
  replace(text: string, said: Say): void;
  thinking(on: Busy): void;
  /**
   * What the driver is writing this turn, as it grows (an assistant's sentence while the model
   * writes it); undefined once written. Shown, not kept: the turn's `say`s are what the log keeps.
   */
  stream(text: string | undefined): void;
}

/**
 * A conversation driver. The screen calls `next` whenever no question is open (after an answer,
 * after a proposal was applied or set aside, on a restored visit), `receive` with each answer, and
 * `reopen` when the person selects a decision in the strip.
 */
export interface ConversationDriver {
  /** Whether it reads free text: the composer's text box shows only then. */
  readonly acceptsText: boolean;
  next(context: DriverContext, sink: ConversationSink): Promise<void>;
  receive(answer: Answer, context: DriverContext, sink: ConversationSink): Promise<void>;
  reopen(decision: DecisionId, context: DriverContext, sink: ConversationSink): Promise<void>;
  /**
   * A word about the stage the person just went on to: one sentence, or one proposal. The screen
   * does not wait for it, and drops it when the person acts first (`interrupt`).
   */
  comment?(context: DriverContext, sink: ConversationSink): Promise<void>;
  interrupt?(): void;
}

// --- The log ----------------------------------------------------------------------------------

interface EntryBase {
  readonly id: string;
}

export interface QuestionEntry extends EntryBase {
  readonly kind: "question";
  readonly question: Question;
  /** Answered or passed over (a later question took its place). */
  readonly closed?: boolean;
}

export interface AnswerEntry extends EntryBase {
  readonly kind: "answer";
  readonly text: Say;
}

export interface SayEntry extends EntryBase {
  readonly kind: "say";
  readonly text: Say;
  readonly places?: readonly Place[];
  /** The row whose "How it works" card shows under it, by ID. */
  readonly row?: string;
}

/**
 * `replaced`: accepted, then chosen again (another folder plan): the newer line stands for both,
 * and undoing that one brings this back.
 */
export type ProposalStatus =
  | "pending"
  | "accepted"
  | "dismissed"
  | "refused"
  | "undone"
  | "replaced";

export interface ProposalEntry extends EntryBase {
  readonly kind: "proposal";
  readonly proposal: Proposal;
  readonly status: ProposalStatus;
  /** The draft before and after it was applied (accepted, undone). */
  readonly before?: string;
  readonly after?: string;
  /** The line that took its place (`replaced`). */
  readonly replacedBy?: string;
  /** What its `plan` replaced (accepted), for Undo. */
  readonly planBefore?: Plan;
  /** What the draft's applied operations added (task and modality IDs), for Undo and the preview. */
  readonly added?: { readonly tasks: readonly string[]; readonly modalities: readonly string[] };
  /** Why it was refused (the operation's own problems), the draft unchanged. */
  readonly problems?: readonly OperationProblem[];
}

/** A starter template the person started from: its parts, accepted together. */
export interface ExampleEntry extends EntryBase {
  readonly kind: "example";
  readonly template: string;
  readonly status: "accepted" | "undone";
  readonly before: string;
  readonly after: string;
}

export type LogEntry = QuestionEntry | AnswerEntry | SayEntry | ProposalEntry | ExampleEntry;

/** The options an answer chose: one, or several of a multiple choice. */
export function chosenOptions(answer: Answer): readonly string[] {
  if (answer.kind === "option") return [answer.option];
  if (answer.kind === "options") return answer.options;
  return [];
}

/** The question still waiting for an answer: the last one, unless closed. */
export function openQuestion(entries: readonly LogEntry[]): QuestionEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.kind === "question") return entry.closed ? undefined : entry;
  }
  return undefined;
}

/** The proposals waiting for Accept, Change or Not now. */
export function pendingProposals(entries: readonly LogEntry[]): ProposalEntry[] {
  return entries.filter(
    (entry): entry is ProposalEntry => entry.kind === "proposal" && entry.status === "pending",
  );
}
