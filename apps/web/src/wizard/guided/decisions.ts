/**
 * The five decisions' states, derived from the draft, the conversation and what version 1 needs
 * outside the manifest. Pure: the screen, the driver and the tests read the same derivation.
 */

import { parseManifest } from "../canonical.ts";
import type { DraftChange } from "../changes.ts";
import type { DraftProblem } from "../check.ts";
import {
  DECISIONS,
  type DecisionId,
  type DecisionState,
  type LogEntry,
  type Memory,
  pendingProposals,
} from "./driver.ts";
import { readingSet } from "./scripted.ts";

/** What version 1 needs besides the manifest (spec §11): known once loaded. */
export interface PrivacyFacts {
  /** The project has a public title. */
  readonly titled: boolean;
  /** How many sites it has; undefined while loading. */
  readonly sites: number | undefined;
  /** No declaration is awaited: an end-to-end encrypted project's admin makes one. */
  readonly declared: boolean;
  /** The project key exists (a server-encrypted project has it from its creation). */
  readonly keyed: boolean;
}

/** What Privacy still lacks, in the order the person meets it. */
export type PrivacyPart = "title" | "sites" | "declaration" | "encryption";

export interface DecisionStatus {
  readonly state: DecisionState;
  /** The draft's problems that belong to this decision (only shown once it has content). */
  readonly problems: readonly DraftProblem[];
  /** Changing a published project: how many changes the draft makes to it. */
  readonly changed?: number;
}

export interface DecisionInput {
  readonly text: string;
  /** The draft's blocking problems: the client's checks and the server's dry run. */
  readonly problems: readonly DraftProblem[];
  readonly memory: Memory;
  readonly entries: readonly LogEntry[];
  readonly privacy: PrivacyFacts;
}

const READING = /^\/tasks\/[0-9]+\/(readers|split|correction|independent|assignment)(\/|$)/;

/** The decision a problem of the draft belongs to, from where it points. */
export function decisionOf(pointer: string): DecisionId {
  if (pointer.startsWith("/modalities")) return "images";
  if (READING.test(pointer)) return "readers";
  if (pointer.startsWith("/settings")) return "privacy";
  if (pointer.startsWith("/processors")) return "models";
  return "marks";
}

/** What Privacy still needs before the project can be created. */
export function privacyMissing(facts: PrivacyFacts): PrivacyPart[] {
  return [
    ...(facts.titled ? [] : (["title"] as const)),
    ...(facts.sites === 0 ? (["sites"] as const) : []),
    ...(facts.declared ? [] : (["declaration"] as const)),
    ...(facts.keyed ? [] : (["encryption"] as const)),
  ];
}

/** Whether each decision has what it needs, before problems and proposals are counted. */
function decided(input: DecisionInput): Record<DecisionId, boolean> {
  const manifest = parseManifest(input.text) ?? {};
  const count = (list: unknown) => (Array.isArray(list) ? list.length : 0);
  const modalities = count(manifest.modalities);
  const tasks = count(manifest.tasks);
  const structure = (manifest.structure ?? {}) as { clinicalForm?: unknown };
  const marks = tasks + count(structure.clinicalForm) > 0;
  return {
    images: modalities > 0,
    marks,
    readers: marks && (tasks === 0 || input.memory.readersDone === true || readingSet(input.text)),
    models: input.memory.models !== undefined,
    privacy: input.privacy.sites !== undefined && privacyMissing(input.privacy).length === 0,
  };
}

/**
 * Each decision's state: a problem in what it decided needs attention; otherwise a proposal
 * waiting makes it violet; then decided or open.
 */
export function decisionStates(input: DecisionInput): Record<DecisionId, DecisionStatus> {
  const done = decided(input);
  const waiting = new Set(pendingProposals(input.entries).map((entry) => entry.proposal.decision));
  const result = {} as Record<DecisionId, DecisionStatus>;
  for (const decision of DECISIONS) {
    const problems = done[decision]
      ? input.problems.filter((problem) => decisionOf(problem.pointer) === decision)
      : [];
    const state: DecisionState =
      problems.length > 0
        ? "attention"
        : waiting.has(decision)
          ? "proposed"
          : done[decision]
            ? "decided"
            : "open";
    result[decision] = { state, problems };
  }
  return result;
}

/** The decision a change of a published project belongs to. */
export function decisionOfChange(change: DraftChange): DecisionId {
  if (change.kind === "modality" || change.key === "modalityOrder") return "images";
  if (change.key === "timepoints" || change.key === "requiredSeries") return "images";
  if (change.kind === "holder" && change.what === "plan") return "readers";
  if (change.kind === "setting") return "privacy";
  return change.key === "processors" ? "models" : "marks";
}

/**
 * The decisions of a published project: all made, each with how many changes the draft makes to
 * it. A problem, or saved work nobody decided on yet (`undecided`), needs attention.
 */
export function changeStates({
  problems,
  entries,
  changes,
  undecided,
}: Pick<DecisionInput, "problems" | "entries"> & {
  readonly changes: readonly DraftChange[];
  readonly undecided: boolean;
}): Record<DecisionId, DecisionStatus> {
  const waiting = new Set(pendingProposals(entries).map((entry) => entry.proposal.decision));
  const result = {} as Record<DecisionId, DecisionStatus>;
  for (const decision of DECISIONS) {
    const own = problems.filter((problem) => decisionOf(problem.pointer) === decision);
    const state: DecisionState =
      own.length > 0 || (undecided && decision === "marks")
        ? "attention"
        : waiting.has(decision)
          ? "proposed"
          : "decided";
    const changed = changes.filter((change) => decisionOfChange(change) === decision).length;
    result[decision] = { state, problems: own, changed };
  }
  return result;
}

/** Whether "Review and create" opens: there is something to review (images and tasks). */
export function canReview(states: Readonly<Record<DecisionId, DecisionStatus>>): boolean {
  return states.images.state !== "open" && states.marks.state !== "open";
}

/** Whether the project can be created: every decision decided, nothing waiting or wrong. */
export function canCreate(states: Readonly<Record<DecisionId, DecisionStatus>>): boolean {
  return DECISIONS.every((decision) => states[decision].state === "decided");
}
