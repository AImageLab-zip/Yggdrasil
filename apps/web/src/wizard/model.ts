/**
 * The manifest draft as the structure, modalities and tasks steps edit it: loose types (a draft
 * may break the schema while it is being written; `checkManifest` reports that), one edit at a
 * time through `useDraft`, defaults left out so the result reads like the starter templates, and
 * ID renames that follow every reference to the renamed item.
 */
import type { TaskLevel } from "@yggdrasil/plugin-api";
import type { Condition, ConsensusRule, Name, Task, Text } from "@yggdrasil/specs";
import { useCallback } from "react";
import { freshId, slugOf } from "./ids.ts";
import { editManifest, parseManifest } from "./manifest.ts";
import { bindConfidenceTasks, repeatable, tidy } from "./normalize.ts";
import type { WizardState } from "./parts.tsx";

export interface Named {
  id: string;
  name: Name;
}

export interface DraftModality {
  id: string;
  plugin: string;
  name?: Name;
  formats?: string[];
  sequences?: Named[];
  deid?: { profile: string; options?: string[] };
  layout?: string;
  hangingProtocol?: string;
}

export interface DraftRequiredSeries {
  modality: string;
  sequence?: string;
  timepoints?: string[];
}

/** A clinical form field; tasks add a level and their bindings. */
export interface DraftField {
  id: string;
  name: Name;
  type: string;
  config?: Record<string, unknown>;
  required?: boolean;
  showIf?: Condition;
}

export interface DraftTask extends DraftField {
  level: TaskLevel;
  modality?: string;
  regionOf?: string;
  /** The task that draws the area this one is annotated in (contracts 1.77.0). */
  within?: string;
  readers?: number;
  /** Deprecated and ignored (contracts 1.36.0): dropped when the draft is written. */
  review?: "none" | "reviewer" | "adjudicator";
  autoAccept?: boolean;
  /** A correction stage after the readers' (spec §6). */
  correction?: boolean;
  /** Multiple annotators. */
  assignment?: "open" | "assigned";
  independent?: boolean;
  /** What annotators start from (contracts 1.65.0): `any` also others' submitted annotations. */
  derive?: Task["derive"];
  /** When annotators see the task's imported annotations (contracts 1.66.0); absent: by independence. */
  importedVisibility?: Task["importedVisibility"];
  consensus?: ConsensusRule;
  /** Deprecated and ignored since contracts 1.83.0: a tidied draft has none. */
  split?: Task["split"];
  /** Annotation frame rate on videos. */
  frameRate?: number;
  /** Research options (contracts 1.38.0): AI help offered on a seeded share of the items. */
  randomAssist?: Task["randomAssist"];
  /** Admins' answers are known answers (gold items). */
  knownAnswers?: boolean;
  /** This task asks the readers' confidence in the named task's answer. */
  confidenceOf?: string;
  /** Research option (contracts 1.43.0): hidden repeat items, read a second time. */
  repeat?: Task["repeat"];
}

/** A processor entry (spec §10): its descriptor, keys and token come with its registration. */
export interface DraftProcessor {
  id: string;
  name?: Name;
  trigger: "manual" | "on-upload" | "interactive";
  access: "per-job" | "full-project";
  /** An annotation output names a `task`, a series output (1.28.0) a `modality` entry. */
  outputs?: { output: string; task?: string; modality?: string }[];
  /** Input IDs of the descriptor bound to the tasks they read (1.34.0). */
  inputs?: { input: string; task: string }[];
}

export interface Draft {
  manifestVersion: number;
  modalities: DraftModality[];
  structure?: {
    timepoints?: Named[];
    requiredSeries?: DraftRequiredSeries[];
    clinicalForm?: DraftField[];
  };
  tasks: DraftTask[];
  processors?: DraftProcessor[];
  guides?: { intro?: Text; tasks?: Record<string, Text> };
}

export { bindConfidenceTasks, freshId, repeatable, slugOf };

/** The draft text as a `Draft`; members the steps rely on default to empty lists. */
export function readDraft(text: string): Draft {
  const draft = (parseManifest(text) ?? {}) as unknown as Draft;
  if (!Array.isArray(draft.modalities)) draft.modalities = [];
  if (!Array.isArray(draft.tasks)) draft.tasks = [];
  return draft;
}

/**
 * The draft and an `edit` that changes it in place and saves the canonical text. Each call starts
 * from the current text, so make one call per user action. A published manifest is read-only
 * until an edit starts.
 */
export function useDraft(wizard: WizardState): {
  draft: Draft;
  edit: (change: (draft: Draft) => void) => void;
} {
  const { text, setText, readOnly } = wizard;
  const edit = useCallback(
    (change: (draft: Draft) => void) => {
      if (readOnly) return;
      setText(
        editManifest(text, (manifest) => {
          const draft = manifest as unknown as Draft;
          if (!Array.isArray(draft.modalities)) draft.modalities = [];
          if (!Array.isArray(draft.tasks)) draft.tasks = [];
          change(draft);
          tidy(draft);
        }),
      );
    },
    [text, setText, readOnly],
  );
  return { draft: readDraft(text), edit };
}

/** The draft's structure, created if missing. */
export function structureOf(draft: Draft): NonNullable<Draft["structure"]> {
  draft.structure ??= {};
  return draft.structure;
}

/**
 * The ID a new item takes when its name changes from `before` to `after`: it follows the name
 * while it is still the counter ID it was given (`<counter>-<n>`) or the one an earlier name made;
 * once the admin typed an ID of their own it stays. Undefined when the ID stays as it is.
 */
export function idFollowingName(
  id: string,
  before: string,
  after: string,
  counter: string,
  used: Iterable<string>,
): string | undefined {
  const made = slugOf(before);
  const automatic =
    new RegExp(`^${counter}-\\d+$`).test(id) ||
    (made !== "" && (id === made || new RegExp(`^${made}-\\d+$`).test(id)));
  if (!automatic) return undefined;
  const base = slugOf(after);
  if (base === "") return undefined;
  const next = freshId(
    base,
    [...used].filter((other) => other !== id),
  );
  return next === id ? undefined : next;
}

/** The old and new ID when `next` renames exactly one item of `previous` in place. */
export function renamed(
  previous: readonly { id: string }[],
  next: readonly { id: string }[],
): [string, string] | undefined {
  if (previous.length !== next.length) return undefined;
  const changed = previous.flatMap((item, i) => {
    const id = next[i]?.id;
    return id !== undefined && id !== item.id ? [[item.id, id] as [string, string]] : [];
  });
  return changed.length === 1 ? changed[0] : undefined;
}

/**
 * Whether references to `from` may follow a rename to `to`: `from` named one item and `to` names
 * none other. While an ID is typed through another item's ID, references stay where they were.
 */
function followable(ids: readonly string[], from: string, to: string): boolean {
  return ids.filter((id) => id === from).length === 1 && !ids.includes(to);
}

function renameInCondition(condition: Condition, from: string, to: string): void {
  switch (condition.op) {
    case "eq":
    case "in":
      if (condition.ref === from) condition.ref = to;
      return;
    case "and":
    case "or":
      for (const argument of condition.args) renameInCondition(argument, from, to);
      return;
    case "not":
      renameInCondition(condition.arg, from, to);
  }
}

/** What an ID names, for `renameId`. */
export type IdKind = "modality" | "timepoint" | "task" | "field" | { sequenceOf: string };

/**
 * Updates the references to an item renamed from `from` to `to` (the item itself is already
 * renamed in `ids`, the IDs of its list before the edit).
 */
export function renameRefs(
  draft: Draft,
  kind: IdKind,
  ids: readonly string[],
  from: string,
  to: string,
): void {
  if (!followable(ids, from, to)) return;
  const required = draft.structure?.requiredSeries ?? [];
  if (kind === "modality") {
    for (const task of draft.tasks) if (task.modality === from) task.modality = to;
    for (const series of required) if (series.modality === from) series.modality = to;
  } else if (kind === "timepoint") {
    for (const series of required) {
      series.timepoints = series.timepoints?.map((id) => (id === from ? to : id));
    }
  } else if (kind === "task") {
    for (const task of draft.tasks) {
      if (task.regionOf === from) task.regionOf = to;
      if (task.confidenceOf === from) task.confidenceOf = to;
      if (task.within === from) task.within = to;
      if (task.showIf) renameInCondition(task.showIf, from, to);
    }
    for (const binding of (draft.processors ?? []).flatMap((p) => [
      ...(p.outputs ?? []),
      ...(p.inputs ?? []),
    ])) {
      if (binding.task === from) binding.task = to;
    }
    const guides = draft.guides?.tasks;
    if (guides && from in guides) {
      guides[to] = guides[from] as Text;
      delete guides[from];
    }
  } else if (kind === "field") {
    for (const field of draft.structure?.clinicalForm ?? []) {
      if (field.showIf) renameInCondition(field.showIf, from, to);
    }
  } else {
    for (const series of required) {
      if (series.modality === kind.sequenceOf && series.sequence === from) series.sequence = to;
    }
  }
}

/** Removes `id` from the references that cannot outlive it. Show-if refs stay, and are flagged. */
export function dropRefs(draft: Draft, kind: "modality" | "timepoint" | "task", id: string): void {
  const structure = draft.structure;
  if (kind === "modality" && structure?.requiredSeries) {
    structure.requiredSeries = structure.requiredSeries.filter((s) => s.modality !== id);
  } else if (kind === "timepoint") {
    for (const series of structure?.requiredSeries ?? []) {
      series.timepoints = series.timepoints?.filter((t) => t !== id);
      if (series.timepoints?.length === 0) delete series.timepoints;
    }
  } else if (kind === "task") {
    if (draft.guides?.tasks) delete draft.guides.tasks[id];
    // The task's confidence task goes with it.
    const rating = draft.tasks.filter((task) => task.confidenceOf === id).map((task) => task.id);
    draft.tasks = draft.tasks.filter((task) => task.confidenceOf !== id);
    // Without the task that draws the area, tasks are annotated on whole images again.
    for (const task of draft.tasks) if (task.within === id) delete task.within;
    for (const other of rating) if (draft.guides?.tasks) delete draft.guides.tasks[other];
    for (const processor of draft.processors ?? []) {
      processor.outputs = processor.outputs?.filter((binding) => binding.task !== id);
      processor.inputs = processor.inputs?.filter((binding) => binding.task !== id);
    }
  }
}
