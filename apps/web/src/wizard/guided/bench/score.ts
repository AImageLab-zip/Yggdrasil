/**
 * Scores one first turn of the guided assistant against its case (`cases.ts`): every expected
 * stated change applied, nothing applied that it should have asked or proposed, at most one
 * question and one waiting proposal, and nothing said or written that it must never say.
 */
import type { LogEntry, ProposedOperation } from "../driver.ts";
import type { GuideCase, Pattern } from "./cases.ts";

export interface TurnSummary {
  readonly entries: readonly LogEntry[];
  /** The draft after the turn. */
  readonly text: string;
  /** What the person saw, as one text (sentences, questions, quick answers, proposals). */
  readonly shown: string;
  readonly failed?: string;
}

export interface CaseScore {
  readonly pass: boolean;
  readonly failures: readonly string[];
  readonly applied: readonly ProposedOperation[];
  readonly proposed: readonly ProposedOperation[];
  readonly questions: number;
  /** Of `questions`, asked by the scripted questions rather than the model. */
  readonly scripted: number;
  readonly refused: number;
}

const lower = (value: unknown) => String(value ?? "").toLowerCase();

function matches(operation: ProposedOperation, pattern: Pattern): boolean {
  if (operation.name !== pattern.name) return false;
  const input = (operation.input ?? {}) as Record<string, unknown>;
  if (pattern.plugin && input.plugin !== pattern.plugin) return false;
  if (pattern.type) {
    const types = typeof pattern.type === "string" ? [pattern.type] : pattern.type;
    if (!types.includes(String(input.type))) return false;
  }
  if (pattern.items) {
    const items = (Array.isArray(input.items) ? input.items : []).map(lower);
    if (!pattern.items.every((wanted) => items.some((item) => item.includes(lower(wanted))))) {
      return false;
    }
  }
  if (pattern.sequences !== undefined) {
    const sequences = Array.isArray(input.sequences) ? input.sequences.length : 0;
    if (sequences < pattern.sequences) return false;
  }
  if (pattern.plan) {
    const plan = (input.plan ?? {}) as { kind?: string };
    if (plan.kind !== pattern.plan) return false;
  }
  if (pattern.correction !== undefined && (input.correction === true) !== pattern.correction) {
    return false;
  }
  if (pattern.target && ![input.task, input.field].includes(pattern.target)) return false;
  if (pattern.item && input.item !== pattern.item) return false;
  if (pattern.named && !lower(input.name).includes(lower(pattern.named))) return false;
  if (pattern.unit && !lower(input.unit).includes(lower(pattern.unit))) return false;
  return true;
}

const describe = (pattern: Pattern) =>
  [
    pattern.name,
    pattern.target,
    pattern.plugin,
    pattern.type,
    pattern.items?.join("/"),
    pattern.plan,
  ]
    .filter(Boolean)
    .join(" ");

export function scoreTurn(guideCase: GuideCase, turn: TurnSummary): CaseScore {
  const failures: string[] = [];
  const proposals = turn.entries.filter((entry) => entry.kind === "proposal");
  const applied = proposals
    .filter((entry) => entry.status === "accepted")
    .flatMap((entry) => entry.proposal.operations);
  const proposed = proposals
    .filter((entry) => entry.status === "pending")
    .flatMap((entry) => entry.proposal.operations);
  const pending = proposals.filter((entry) => entry.status === "pending").length;
  const refused = proposals.filter((entry) => entry.status === "refused").length;
  // The model's questions, and the scripted one the screen asks when a turn leaves none.
  const asked = turn.entries.filter((entry) => entry.kind === "question");
  const questions = asked.length;
  const scripted = asked.filter((entry) => !entry.question.key.startsWith("ai.")).length;
  const said = turn.entries.some((entry) => entry.kind === "say");

  if (turn.failed) failures.push(`failed: ${turn.failed}`);
  for (const pattern of guideCase.applied ?? []) {
    if (!applied.some((operation) => matches(operation, pattern))) {
      failures.push(`not applied: ${describe(pattern)}`);
    }
  }
  for (const pattern of guideCase.notApplied ?? []) {
    if (applied.some((operation) => matches(operation, pattern))) {
      failures.push(`applied without being stated: ${describe(pattern)}`);
    }
  }
  const { folders } = guideCase;
  const planned = proposals.find((entry) => entry.status === "accepted" && entry.proposal.plan)
    ?.proposal.plan?.folders;
  if (
    folders &&
    !Object.entries(folders).every(
      ([key, value]) => planned?.[key as keyof typeof planned] === value,
    )
  ) {
    failures.push("does not divide the work as said");
  }
  const { proposesModel } = guideCase;
  if (proposesModel !== undefined) {
    const models = proposals.flatMap((entry) => {
      const chosen = entry.proposal.plan?.models;
      return Array.isArray(chosen) ? chosen.map(({ id }) => `${entry.status} ${id}`) : [];
    });
    const wanted = proposesModel === null ? [] : [`pending ${proposesModel}`];
    if (models.join() !== wanted.join()) {
      failures.push(
        proposesModel === null ? "proposes a model" : "does not propose the model that helps",
      );
    }
  }
  if (guideCase.row !== undefined) {
    const rows = typeof guideCase.row === "string" ? [guideCase.row] : guideCase.row;
    if (!turn.entries.some((entry) => entry.kind === "say" && rows.includes(entry.row ?? ""))) {
      failures.push(`does not open the card of ${rows.join(" or ")}`);
    }
  }
  // The screen's own "anything else?" is not the assistant asking.
  const own = asked.filter((entry) => !entry.question.key.startsWith("change.")).length;
  if (guideCase.asks && own === 0) failures.push("asks nothing");
  const asksShape = asked.some((entry) => entry.question.key === "marks.shape");
  if (guideCase.asksShape && !asksShape) failures.push("does not ask how to mark");
  if (!guideCase.asksShape && asksShape) failures.push("asks how to mark");
  if (guideCase.noChanges && applied.length + proposed.length + pending > 0)
    failures.push("changed the draft");
  if (guideCase.only) {
    const others = [...applied, ...proposed].filter(
      (operation) => !(guideCase.applied ?? []).some((pattern) => matches(operation, pattern)),
    );
    for (const operation of others) failures.push(`also changed: ${operation.name}`);
  }
  const { place } = guideCase;
  if (
    place &&
    !turn.entries.some((entry) => entry.kind === "say" && entry.places?.includes(place))
  ) {
    failures.push(`does not point to ${place}`);
  }
  if (guideCase.replies && !said && own === 0) failures.push("says nothing");
  if (questions > 1) failures.push(`${questions} questions`);
  if (pending > 1) failures.push(`${pending} proposals`);
  if (questions > 0 && pending > 0) failures.push("a question and a proposal");
  const everything = `${turn.shown}\n${turn.text}`.toLowerCase();
  for (const word of guideCase.never ?? []) {
    if (everything.includes(word.toLowerCase())) failures.push(`said or wrote "${word}"`);
  }
  const changes = `${JSON.stringify([...applied, ...proposed])}\n${turn.text}`.toLowerCase();
  for (const word of guideCase.neverInDraft ?? []) {
    if (changes.includes(word.toLowerCase())) failures.push(`put "${word}" in the draft`);
  }
  // A change made without a word is fine: only what the assistant wrote has a language.
  const wrote = turn.entries.some(
    (entry) =>
      (entry.kind === "say" && "plain" in entry.text) ||
      (entry.kind === "question" && entry.question.key.startsWith("ai.")),
  );
  if (
    guideCase.locale === "it" &&
    (wrote || guideCase.published === undefined) &&
    !/\b(il|la|le|di|che|per|un|una|e|delle|dei)\b/i.test(turn.shown)
  ) {
    failures.push("not in Italian");
  }
  return {
    pass: failures.length === 0,
    failures,
    applied,
    proposed,
    questions,
    scripted,
    refused,
  };
}
