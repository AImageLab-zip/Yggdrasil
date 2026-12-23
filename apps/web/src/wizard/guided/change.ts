/**
 * Changing a published project in the same conversation: what is asked when no question of the
 * assistant's is open.
 *
 * - **Saved work first.** A change that takes away what annotations or patients' answers use is
 *   counted by this browser (`migration.ts`) and asked about at once, one group at a time: archive
 *   them, change them to what remains, or keep what was there. The person decides; the assistant
 *   is never asked and never answers this.
 * - Then a waiting proposal, then "Anything else?", which leads to the review.
 * - The scripted questions for images, marks and readers stay behind the decisions strip; models
 *   and privacy are said to be changed elsewhere, with links.
 *
 * Deterministic and without a language model: `assistant.ts` puts the model in front of it, and
 * without one it still asks about saved work.
 */
import { type DraftChange, takeBack } from "../changes.ts";
import { type Group, takenAway, undecidedGroups } from "../migration.ts";
import { type Draft, type DraftField, readDraft } from "../model.ts";
import {
  type Answer,
  type ChangeContext,
  type ConversationDriver,
  type ConversationSink,
  chosenOptions,
  type DecisionId,
  type DriverContext,
  existingDecisions,
  type Memory,
  pendingProposals,
  type Question,
  type QuestionOption,
  type Say,
} from "./driver.ts";
import type { GuidedMessageKey } from "./messages.ts";
import { scriptedDriver } from "./scripted.ts";

const EXISTING = "existing:";

const say = (m: GuidedMessageKey, v?: Record<string, string | number>): Say =>
  v ? { m, v } : { m };

/** Whether a question is about saved annotations or answers. */
export const asksExisting = (key: string) => key.startsWith(EXISTING);

const plainName = (
  item: { readonly id: string; readonly name?: unknown } | undefined,
  id: string,
) => (typeof item?.name === "string" && item.name !== "" ? item.name : id);

const holdersOf = (draft: Draft, holder: Group["holder"]): readonly DraftField[] =>
  holder === "task" ? draft.tasks : (draft.structure?.clinicalForm ?? []);

/** The name an option, level or label of a task or form field has in `text`. */
export function itemName(text: string, group: Group, id: string): string {
  const item = holdersOf(readDraft(text), group.holder).find((h) => h.id === group.holderId);
  for (const list of Object.values(item?.config ?? {})) {
    if (!Array.isArray(list)) continue;
    const found = (list as { id?: unknown; name?: unknown }[]).find((entry) => entry?.id === id);
    if (found) return plainName({ id, name: found.name }, id);
  }
  return id;
}

/** The task's or form field's name in the published version, which the person knows it by. */
export const holderName = (base: string, group: Group): string =>
  plainName(
    holdersOf(readDraft(base), group.holder).find((h) => h.id === group.holderId),
    group.holderId,
  );

/** What a group's question carries, for the answer that keeps what was there. */
type Source = Pick<Group, "holder" | "holderId" | "reason" | "id">;

/** The changes that took from the published version what `group`'s annotations use. */
export function changesBehind(group: Source, changes: readonly DraftChange[]): DraftChange[] {
  return changes.filter((change) => {
    if (change.kind !== "holder" && change.kind !== "item") return false;
    if (change.holder !== group.holder || change.id !== group.holderId) return false;
    if (group.reason === "item") return change.kind === "item" && change.item === group.id;
    if (group.reason === "removed") return change.kind === "holder" && change.what === "removed";
    if (group.reason === "redefined") {
      return change.kind === "holder" && (change.what === "type" || change.what === "changed");
    }
    // Unreadable uses: whatever was removed from it, or any change to a type this app lacks.
    return group.reason === "unknown-type" || change.what === "removed";
  });
}

const QUESTIONS: Readonly<Record<Group["reason"], GuidedMessageKey>> = {
  item: "existing.item",
  removed: "existing.removed",
  redefined: "existing.redefined",
  "unknown-type": "existing.redefined",
  unreadable: "existing.unreadable",
};

/** What to do with one group of saved annotations or answers: nothing is preselected. */
export function existingQuestion(group: Group, text: string, change: ChangeContext): Question {
  const { count, holder } = group;
  const name = holderName(change.base, group);
  const item = group.id === undefined ? "" : itemName(change.base, group, group.id);
  const options: QuestionOption[] = [
    // Keeping what was there comes first: the one that loses nothing if chosen by accident.
    ...(changesBehind(group, change.changes(text)).length > 0
      ? [
          {
            id: "keep",
            label: item ? say("existing.keepItem", { item }) : say("existing.keepHolder", { name }),
            help: say("existing.keep.help"),
          },
        ]
      : []),
    {
      id: "archive",
      label: say("existing.archive", { count }),
      help: say("existing.archive.help"),
    },
    ...group.targets.map((id) => ({
      id: `map:${id}`,
      label: say("existing.map", { count, to: itemName(text, group, id) }),
      ...(holder === "task" && { help: say("existing.map.help") }),
    })),
  ];
  return {
    key: `${EXISTING}${group.key}`,
    decision: "marks",
    text: say(QUESTIONS[group.reason], { count, holder, name, item }),
    help: say("existing.help"),
    options,
    context: {
      holder,
      holderId: group.holderId,
      reason: group.reason,
      ...(group.id !== undefined && { id: group.id }),
    },
  };
}

/** Decisions about what the draft no longer takes away are forgotten, not kept for later. */
export function pruneExisting(memory: Memory, text: string, context: DriverContext): Memory {
  if (!memory.existing || !context.change) return memory;
  const { keys } = takenAway(context.change.base, text, context.registry);
  const kept = Object.entries(memory.existing).filter(([key]) => keys.has(key));
  if (kept.length === Object.keys(memory.existing).length) return memory;
  return { ...memory, existing: Object.fromEntries(kept) };
}

const lastSays = (context: DriverContext, m: GuidedMessageKey): boolean => {
  const said = context.entries.findLast((entry) => entry.kind === "say");
  return said?.kind === "say" && "m" in said.text && said.text.m === m;
};

/**
 * Asks about the first group of saved work nobody decided on yet; false when there is none (or
 * they could not be counted, which the log then says: the review counts again).
 */
export async function askExisting(
  context: DriverContext,
  sink: ConversationSink,
): Promise<boolean> {
  const { change, text } = context;
  if (!change) return false;
  const memory = pruneExisting(context.memory, text, context);
  if (memory !== context.memory) sink.remember(memory);
  if (takenAway(change.base, text, context.registry).keys.size === 0) return false;
  sink.thinking("counting");
  try {
    const { groups, unreadablePatients } = await change.existing(text);
    if (unreadablePatients > 0 && !lastSays(context, "existing.blocked")) {
      sink.say(say("existing.blocked", { count: unreadablePatients }));
    }
    const [group] = undecidedGroups(groups, existingDecisions(memory));
    if (!group) return false;
    sink.ask(existingQuestion(group, text, change));
    return true;
  } catch {
    if (!lastSays(context, "existing.failed")) sink.say(say("existing.failed"));
    return false;
  } finally {
    sink.thinking(false);
  }
}

/** The person's answer about saved work: remembered, or the change behind it taken back. */
export function receiveExisting(
  answer: Answer,
  context: DriverContext,
  sink: ConversationSink,
): void {
  const { change, text } = context;
  const [option] = chosenOptions(answer);
  if (!change || answer.kind === "text" || option === undefined) return;
  const key = answer.key.slice(EXISTING.length);
  if (option !== "keep") {
    const to = option.startsWith("map:") ? option.slice("map:".length) : null;
    sink.remember({ ...context.memory, existing: { ...context.memory.existing, [key]: to } });
    return;
  }
  const { holder, holderId, reason, id } = answer.context ?? {};
  const group = { holder, holderId, reason, id } as Source;
  takeChangesBack(changesBehind(group, change.changes(text)), context, sink);
}

/** Takes `changes` back, in the log; refused, the log says so and the draft stays. */
export function takeChangesBack(
  changes: readonly DraftChange[],
  context: Pick<DriverContext, "change" | "text">,
  sink: Pick<ConversationSink, "replace" | "say">,
): void {
  const { change, text } = context;
  if (!change || changes.length === 0) return;
  const said = changes.map(change.describe).join("; ");
  const taken = takeBack(change.base, text, changes, change.operations);
  if (taken.problems.length > 0) sink.say(say("change.notTakenBack", { change: said }));
  else sink.replace(taken.text, say("change.takenBack", { change: said }));
}

/** Whether the draft differs from the published version. */
const changed = (context: DriverContext) => (context.change?.changes(context.text).length ?? 0) > 0;

/** "Anything else?", with the review as its one quick answer; "What…?" before any change. */
export function moreQuestion(context: DriverContext): Question {
  if (!changed(context)) {
    return { key: "change.open", decision: "marks", text: say("change.open") };
  }
  return {
    key: "change.more",
    decision: "marks",
    text: say("change.more"),
    help: say("change.more.help"),
    options: [{ id: "review", label: say("change.review"), help: say("change.review.help") }],
  };
}

/** The next thing to ask: saved work, a waiting proposal's answer, anything else. */
export async function nextChange(context: DriverContext, sink: ConversationSink): Promise<void> {
  if (await askExisting(context, sink)) return;
  if (pendingProposals(context.entries).length === 0) sink.ask(moreQuestion(context));
}

/** Selecting a decision in the strip: its scripted question, or where it is changed instead. */
export async function reopenChange(
  scripted: ConversationDriver,
  decision: DecisionId,
  context: DriverContext,
  sink: ConversationSink,
): Promise<void> {
  if (decision === "models") sink.say(say("change.models"), ["processors"]);
  else if (decision === "privacy") {
    sink.say(say("change.privacy"), ["people", "details", "encryption"]);
  } else await scripted.reopen(decision, context, sink);
}

/** Changing a published project without a language model: no text box, saved work still asked. */
export function changeDriver(): ConversationDriver {
  const scripted = scriptedDriver();
  return {
    acceptsText: false,
    async next(context, sink) {
      await nextChange(context, sink);
    },
    async receive(answer, context, sink) {
      if (answer.kind !== "text" && asksExisting(answer.key))
        receiveExisting(answer, context, sink);
      else await scripted.receive(answer, context, sink);
    },
    reopen: (decision, context, sink) => reopenChange(scripted, decision, context, sink),
  };
}
