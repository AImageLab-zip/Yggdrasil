/**
 * The manifest normaliser: what the wizard's steps apply after every edit (`tidy`, which binds
 * confidence tasks), the level a task can be annotated at, and the deprecated members new
 * drafts no longer write (a task's `review`, contracts 1.36.0, and `split`, 1.83.0; the manifest's `processors`, which
 * a project's pipeline holds since 1.63.0). Pure TypeScript without React or the app's plugins:
 * the registry is an argument, so the draft operations (`operations.ts`) and tests use it too.
 *
 * `enterDraft` is the one way a manifest text enters the draft from outside the hand editor (an
 * assistant's draft, a starter template, an imported file): it normalises, writes the canonical
 * text, and lists what it changed. Old published versions are read as they are: nothing here
 * runs on them until an admin edits.
 */
import type { AnnotationTypePlugin, PluginRegistry, TaskLevel } from "@yggdrasil/plugin-api";
import { annotatableLevels } from "@yggdrasil/plugin-api/task-levels";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import { parseManifest, pointerOf, serialize, stable } from "./canonical.ts";
import type { Draft, DraftTask } from "./model.ts";

/** What the normaliser needs to know beyond the manifest. */
export interface NormaliseContext {
  readonly registry: PluginRegistry;
  /**
   * The project has no pipeline yet, so the server still reads its manifest's processors
   * (contracts 1.63.0): a draft keeps them. Otherwise the normaliser drops them.
   */
  readonly legacyProcessors?: boolean;
}

/**
 * What the normaliser changed, at a JSON pointer into the manifest it was given:
 * - `deprecated-review`: a task's `review` (ignored since contracts 1.36.0) dropped;
 * - `deprecated-split`: a task's `split` (ignored since contracts 1.83.0) dropped;
 * - `deprecated-processors`: the manifest's `processors` dropped (the pipeline holds them);
 * - `video-mask-level`: a mask task on a video entry moved from the series to the asset level;
 * - `task-level`: a task moved between the series and the asset level, to the one it can be
 *   annotated at (a mask on 2D images: asset);
 * - `confidence-bound`: a confidence task bound like the task it rates (level, modality entry,
 *   `regionOf`, independence), without workflow options of its own;
 * - `confidence-dropped`: a confidence task whose task is gone, or that rates a task another
 *   confidence task already rates, dropped;
 * - `default-dropped`: a member that only restates its default, or an empty optional list or
 *   object, dropped;
 * - `inapplicable-dropped`: a member that does not apply where it is (correction on a geometry or
 *   region task, community correction with a correction stage, AI help or repeats where they
 *   cannot be) dropped;
 * - `implied-value`: a member the rest implies, set (`independent: false` with `derive: any`).
 */
export type NormalisationCode =
  | "deprecated-review"
  | "deprecated-split"
  | "deprecated-processors"
  | "video-mask-level"
  | "task-level"
  | "confidence-bound"
  | "confidence-dropped"
  | "default-dropped"
  | "inapplicable-dropped"
  | "implied-value";

export interface Normalisation {
  readonly code: NormalisationCode;
  /** JSON pointer into the manifest before normalising. */
  readonly pointer: string;
}

export interface EnteredDraft {
  /**
   * The text the draft takes: the given text when normalising changes nothing (an exported JSON
   * file, or a starter template, keeps its exact bytes), else the canonical text of the
   * normalised manifest.
   */
  readonly text: string;
  readonly normalisations: readonly Normalisation[];
}

/**
 * The one way a manifest text from outside the hand editor enters the draft. A text that is no
 * manifest-shaped JSON object comes back as it is, for the checks to refuse.
 */
export function enterDraft(text: string, context: NormaliseContext): EnteredDraft {
  const parsed = parseManifest(text);
  if (!parsed || !normalisable(parsed)) return { text, normalisations: [] };
  const { manifest, normalisations } = normalizeManifest(parsed, context);
  if (normalisations.length === 0 && stable(manifest) === stable(parsed)) {
    return { text, normalisations: [] };
  }
  return { text: serialize(manifest), normalisations };
}

const isHolder = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const holders = (value: unknown): boolean => Array.isArray(value) && value.every(isHolder);

/** Whether the normaliser can walk `manifest` without guessing (else the checks speak). */
export function normalisable(manifest: Record<string, unknown>): boolean {
  const structure = manifest.structure;
  return (
    holders(manifest.modalities) &&
    holders(manifest.tasks) &&
    (manifest.tasks as Record<string, unknown>[]).every((task) => typeof task.type === "string") &&
    (structure === undefined ||
      (isHolder(structure) &&
        ["timepoints", "requiredSeries", "clinicalForm"].every(
          (key) => structure[key] === undefined || holders(structure[key]),
        ))) &&
    (manifest.processors === undefined || holders(manifest.processors)) &&
    (manifest.guides === undefined || isHolder(manifest.guides))
  );
}

/**
 * The normalised copy of a manifest-shaped object (`normalisable`), and what changed. Applying it
 * again changes nothing.
 */
export function normalizeManifest(
  input: Record<string, unknown>,
  context: NormaliseContext,
): { manifest: Record<string, unknown>; normalisations: Normalisation[] } {
  const manifest = structuredClone(input);
  const draft = manifest as unknown as Draft;
  const found: Normalisation[] = [];
  const note = (code: NormalisationCode, path: (string | number)[]) =>
    found.push({ code, pointer: pointerOf(path) });
  const inputTasks = draft.tasks.slice();
  const taskIndex = (task: DraftTask | undefined) => (task ? inputTasks.indexOf(task) : -1);

  if ("processors" in manifest && !context.legacyProcessors) {
    delete manifest.processors;
    note("deprecated-processors", ["processors"]);
  }
  for (const [index, task] of draft.tasks.entries()) {
    if ("review" in task) {
      delete task.review;
      note("deprecated-review", ["tasks", index, "review"]);
    }
    if ("split" in task) {
      delete task.split;
      note("deprecated-split", ["tasks", index, "split"]);
    }
    const moved = fixTaskLevel(context.registry, draft.modalities, task);
    if (moved) note(moved, ["tasks", index, "level"]);
  }
  const ratings = draft.tasks
    .filter((task) => task.confidenceOf !== undefined)
    .map((task) => ({ task, before: stable(task) }));
  bindConfidenceTasks(draft);
  for (const { task, before } of ratings) {
    const index = taskIndex(task);
    if (!draft.tasks.includes(task)) note("confidence-dropped", ["tasks", index]);
    else if (stable(task) !== before) note("confidence-bound", ["tasks", index]);
  }

  // What `tidy` changes on top: defaults, inapplicable members, implied values.
  const bound = structuredClone(manifest);
  tidy(draft);
  for (const change of differences(bound, manifest, [])) {
    const path = [...change.path];
    // Tasks keep their order once bound: map the index back to the input's.
    if (path[0] === "tasks" && typeof path[1] === "number") {
      path[1] = taskIndex(draft.tasks[path[1]]);
    }
    const code: NormalisationCode =
      change.kind !== "removed"
        ? "implied-value"
        : restatesDefault(change.path.at(-1), change.value)
          ? "default-dropped"
          : "inapplicable-dropped";
    note(code, path);
  }
  return { manifest, normalisations: found };
}

/** Defaults the steps leave out (`tidy`), and empty lists and objects. */
function restatesDefault(member: string | number | undefined, value: unknown): boolean {
  if (Array.isArray(value) || isHolder(value)) return empty(value);
  const defaults: Readonly<Record<string, unknown>> = {
    readers: 1,
    required: false,
    correction: false,
    autoAccept: false,
    assignment: "open",
    independent: true,
    knownAnswers: false,
    name: "",
  };
  return typeof member === "string" && member in defaults && defaults[member] === value;
}

/** An empty list, or an object holding only empty lists and objects. */
const empty = (value: unknown): boolean =>
  Array.isArray(value) ? value.length === 0 : isHolder(value) && Object.values(value).every(empty);

interface Difference {
  readonly path: readonly (string | number)[];
  readonly kind: "removed" | "added" | "changed";
  readonly value: unknown;
}

/** Where `after` differs from `before`: removed and added members, changed values. */
function differences(
  before: unknown,
  after: unknown,
  path: readonly (string | number)[],
): Difference[] {
  if (stable(before) === stable(after)) return [];
  if (isHolder(before) && isHolder(after)) {
    return [
      ...Object.keys(before).flatMap((key) =>
        key in after
          ? differences(before[key], after[key], [...path, key])
          : [{ path: [...path, key], kind: "removed" as const, value: before[key] }],
      ),
      ...Object.keys(after)
        .filter((key) => !(key in before))
        .map((key) => ({ path: [...path, key], kind: "added" as const, value: after[key] })),
    ];
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    return before.flatMap((item, index) => differences(item, after[index], [...path, index]));
  }
  return [{ path, kind: "changed", value: before }];
}

/** The coordinate space of videos (and other timed series). */
const TIMED_SPACE = "media-time";

/** Whether readers mark the image itself: a shape or a mask. */
const isMarked = (type: AnnotationTypePlugin) => Boolean(type.shape ?? type.labelmap);

/**
 * The level a new task of `type` starts at on series of `modality` (`annotatableLevels`): the
 * series, but the image for what is marked on still pictures, as a series may hold several and a
 * mark of the series would not say which one it is on.
 */
export function startingLevel(
  type: AnnotationTypePlugin,
  modality: ModalityDescriptor | undefined,
): TaskLevel | undefined {
  const levels = annotatableLevels(type, modality);
  const spaces = modality?.coordinateSpaces ?? [];
  const still = spaces.includes("pixel") && !spaces.includes(TIMED_SPACE);
  if (still && isMarked(type) && levels.includes("asset")) return "asset";
  return (["series", "asset"] as const).find((level) => levels.includes(level));
}

/**
 * Moves a series- or asset-level task to the other of the two when it can be annotated only there
 * (`annotatableLevels`; the server refuses it otherwise): a mask on 2D images or videos lies on
 * one image or frame. Says which rule moved it, null when it stays.
 */
export function fixTaskLevel(
  registry: PluginRegistry,
  entries: readonly { readonly id: string; readonly plugin: string }[],
  task: { level: TaskLevel; readonly type: string; readonly modality?: string | undefined },
): "video-mask-level" | "task-level" | null {
  const type = registry.annotationType(task.type);
  const entry = entries.find((candidate) => candidate.id === task.modality);
  if (!type || (task.level !== "series" && task.level !== "asset")) return null;
  const modality = entry && registry.modality(entry.plugin)?.descriptor;
  const levels = annotatableLevels(type, modality);
  const other = task.level === "series" ? "asset" : "series";
  if (levels.includes(task.level) || !levels.includes(other)) return null;
  const video = task.level === "series" && modality?.coordinateSpaces.includes(TIMED_SPACE);
  task.level = other;
  return video ? "video-mask-level" : "task-level";
}

/** Drops members that only restate a default, and empty optional lists and objects. */
export function tidy(draft: Draft): void {
  const structure = draft.structure;
  if (structure) {
    for (const key of ["timepoints", "requiredSeries", "clinicalForm"] as const) {
      if (structure[key]?.length === 0) delete structure[key];
    }
    if (Object.keys(structure).length === 0) delete draft.structure;
  }
  for (const entry of draft.modalities) {
    if (entry.sequences?.length === 0) delete entry.sequences;
    if (entry.deid?.options?.length === 0) delete entry.deid.options;
  }
  for (const item of [...draft.tasks, ...(structure?.clinicalForm ?? [])]) {
    if (item.config && Object.keys(item.config).length === 0) delete item.config;
    if (item.required === false) delete item.required;
  }
  const areas = new Set(draft.tasks.map(({ within }) => within));
  for (const task of draft.tasks) {
    // The area to annotate (contracts 1.77.0) limits drawn tasks, and is shown to everyone.
    if (!/^ygg\.(geometry|segmentation)\./.test(task.type)) delete task.within;
    if (areas.has(task.id)) delete task.knownAnswers;
    if (task.readers === 1) delete task.readers;
    // Review gave way to correction (contracts 1.36.0): the field is ignored, so it goes.
    delete task.review;
    // So is the automatic split, which folders of patients replaced (contracts 1.83.0).
    delete task.split;
    if (
      task.correction === false ||
      task.level === "region" ||
      task.type.startsWith("ygg.geometry.")
    ) {
      delete task.correction;
    }
    if (task.autoAccept === false) delete task.autoAccept;
    if (task.assignment === "open") delete task.assignment;
    // Community correction (contracts 1.65.0): shown work, no correction stage, not on regions.
    if (task.derive !== "any" || task.level === "region" || task.correction === true) {
      delete task.derive;
    } else {
      task.independent = false;
    }
    if (task.independent === true) delete task.independent;
    if (task.knownAnswers === false || task.confidenceOf !== undefined) delete task.knownAnswers;
    if (task.level === "region" || task.confidenceOf !== undefined) delete task.randomAssist;
    if (!repeatable(task)) delete task.repeat;
  }
  bindConfidenceTasks(draft);
  for (const processor of draft.processors ?? []) {
    if (processor.outputs?.length === 0) delete processor.outputs;
    if (processor.inputs?.length === 0) delete processor.inputs;
    if (processor.name === "") delete processor.name;
  }
  if (draft.processors?.length === 0) delete draft.processors;
  const guides = draft.guides;
  if (guides) {
    if (guides.tasks && Object.keys(guides.tasks).length === 0) delete guides.tasks;
    if (Object.keys(guides).length === 0) delete draft.guides;
  }
}

/**
 * Keeps each confidence task (`confidenceOf`) bound like the task it rates (manifest rule 2): its
 * level, modality entry and `regionOf`, or for a geometry task the region level of its shapes;
 * independent like it, without workflow options of its own. One whose task is gone, or rated
 * twice, goes.
 */
export function bindConfidenceTasks(draft: Draft): void {
  const rated = new Set<string>();
  draft.tasks = draft.tasks.filter((task) => {
    const of = task.confidenceOf;
    if (of === undefined) return true;
    const named = draft.tasks.find((other) => other.id === of);
    if (!named || named === task || named.confidenceOf !== undefined || rated.has(of)) {
      return false;
    }
    rated.add(of);
    if (named.type.startsWith("ygg.geometry.")) {
      task.level = "region";
      task.regionOf = named.id;
      delete task.modality;
    } else {
      task.level = named.level;
      for (const key of ["modality", "regionOf"] as const) {
        const value = named[key];
        if (value === undefined) delete task[key];
        else task[key] = value;
      }
    }
    if (named.independent === false) task.independent = false;
    else delete task.independent;
    for (const key of [
      "required",
      "readers",
      "split",
      "correction",
      "derive",
      "importedVisibility",
      "consensus",
      "assignment",
      "autoAccept",
      "frameRate",
      "showIf",
    ] as const) {
      delete task[key];
    }
    return true;
  });
}

/** Type families never repeated: phases, intervals and signal events. */
const UNREPEATED = /^ygg\.(temporal|signal)\./;

/**
 * Whether a task may have hidden repeat items (manifest `repeat`): a required task without a
 * show-if condition, at the patient, study, series or asset level, not of a temporal or signal
 * type, and no confidence task.
 */
export function repeatable(
  task: Pick<DraftTask, "required" | "showIf" | "level" | "type" | "confidenceOf">,
): boolean {
  return (
    task.required === true &&
    task.showIf === undefined &&
    task.level !== "region" &&
    task.confidenceOf === undefined &&
    !UNREPEATED.test(task.type)
  );
}
