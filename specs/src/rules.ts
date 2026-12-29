/**
 * The manifest rules beyond JSON Schema (README "Rules beyond JSON Schema"), for clients: rules 1
 * (unique IDs), 2 (references), 4 (bounds), 5 (versions) and 7 (encrypted text epochs). Rule 3
 * needs the plugin descriptors and rule 6 the project's annotations; the server checks all of
 * them (`ygg_api.projects.manifests`).
 *
 * Problems carry the same JSON pointers (into the manifest) and codes as the server's, so the
 * shared fixtures in `fixtures/manifest-rules/` hold for both.
 */
import type { Condition, FormField, Manifest, Task } from "./generated/types.ts";

export type ManifestRuleCode =
  | "duplicate-id"
  | "reserved-id"
  | "unknown-ref"
  | "show-if-self"
  | "show-if-cycle"
  | "bounds"
  | "version"
  | "encrypted-epoch";

export interface ManifestProblem {
  /** JSON pointer into the manifest. */
  readonly pointer: string;
  readonly code: ManifestRuleCode;
  /** English detail for logs; UIs map `code` to their own text. */
  readonly detail: string;
}

export interface ManifestRuleContext {
  /** The project's latest published version; 0 before the first. */
  readonly latestVersion: number;
  /** The project's current key epoch; 0 before it is keyed. */
  readonly epoch: number;
}

type Path = readonly (string | number)[];

const pointer = (path: Path): string =>
  path.map((part) => `/${String(part).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");

const problem = (path: Path, code: ManifestRuleCode, detail: string): ManifestProblem => ({
  pointer: pointer(path),
  code,
  detail,
});

const OPTION_LISTS = ["options", "scale", "labels", "terms"] as const;
const REGION_TYPE_PREFIXES = ["ygg.geometry.", "ygg.segmentation."];

/**
 * A confidence task (`confidenceOf`, since 1.38.0) names another task that asks for no confidence
 * itself, and is the only one to name it; it has that task's level, modality entry and
 * `regionOf`, or, for a geometry task, is the region-level task of its shapes.
 */
function confidenceProblems(
  task: Task,
  index: number,
  byId: ReadonlyMap<string, Task>,
  tasks: readonly Task[],
): ManifestProblem[] {
  const path = ["tasks", index, "confidenceOf"];
  const of = task.confidenceOf ?? "";
  const named = byId.get(of);
  if (named === undefined || named === task || named.confidenceOf !== undefined) {
    return [
      problem(path, "unknown-ref", "confidenceOf must name another task, not a confidence task."),
    ];
  }
  if (tasks.findIndex((other) => other.confidenceOf === of) !== index) {
    return [problem(path, "unknown-ref", "Another task already asks the confidence in this task.")];
  }
  const fits = named.type.startsWith("ygg.geometry.")
    ? task.level === "region" && task.regionOf === of
    : task.level === named.level &&
      task.modality === named.modality &&
      task.regionOf === named.regionOf;
  return fits
    ? []
    : [problem(path, "unknown-ref", "A confidence task is bound like the task it rates.")];
}

const AREA_TYPES = ["ygg.geometry.box@1", "ygg.geometry.polygon@1"];

/**
 * The area to annotate (`within`, since 1.77.0) is drawn in another box or polygon task on the
 * same images (the same level and modality entry), which has no area itself and whose shapes the
 * annotators see (no `knownAnswers`, which hides an admin's).
 */
function areaProblems(
  task: Task,
  index: number,
  byId: ReadonlyMap<string, Task>,
): ManifestProblem[] {
  const area = byId.get(task.within ?? "");
  const fits =
    area !== undefined &&
    area !== task &&
    AREA_TYPES.includes(area.type) &&
    area.within === undefined &&
    area.knownAnswers !== true &&
    area.level === task.level &&
    area.modality === task.modality;
  return fits
    ? []
    : [
        problem(
          ["tasks", index, "within"],
          "unknown-ref",
          "within must name a box or polygon task of the same level and modality entry, without an area or known answers of its own.",
        ),
      ];
}

interface WithId {
  readonly id: string;
}

function* unique(items: readonly WithId[], path: Path, what: string): Generator<ManifestProblem> {
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (seen.has(item.id)) {
      yield problem([...path, index, "id"], "duplicate-id", `Duplicate ${what} ID "${item.id}".`);
    }
    seen.add(item.id);
  }
}

const ids = (items: readonly WithId[]): Set<string> => new Set(items.map((item) => item.id));

function isWithIdList(value: unknown): value is WithId[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "object" && item !== null && "id" in item)
  );
}

/** Unique option, level and label IDs, and the bounds of a task's or form field's config. */
function* configured(item: Task | FormField, path: Path): Generator<ManifestProblem> {
  const config = item.config ?? {};
  for (const key of OPTION_LISTS) {
    const list = config[key];
    if (isWithIdList(list)) yield* unique(list, [...path, "config", key], key.slice(0, -1));
  }
  if (item.type === "ygg.classification.multi@1") {
    const count = isWithIdList(config.options) ? config.options.length : 0;
    const low = typeof config.minSelected === "number" ? config.minSelected : 0;
    const high = typeof config.maxSelected === "number" ? config.maxSelected : count;
    if (!(low <= high && high <= count)) {
      yield problem(
        [...path, "config"],
        "bounds",
        `Needs minSelected ≤ maxSelected ≤ ${count} options.`,
      );
    }
  }
  if (item.type === "ygg.value.number@1") {
    const low = typeof config.minimum === "number" ? config.minimum : -Infinity;
    const high = typeof config.maximum === "number" ? config.maximum : Infinity;
    if (low > high) yield problem([...path, "config"], "bounds", "Needs minimum ≤ maximum.");
  }
}

function* conditionRefs(condition: Condition, path: Path): Generator<[string, Path]> {
  switch (condition.op) {
    case "eq":
    case "in":
      yield [condition.ref, [...path, "ref"]];
      return;
    case "and":
    case "or":
      for (const [index, argument] of condition.args.entries()) {
        yield* conditionRefs(argument, [...path, "args", index]);
      }
      return;
    case "not":
      yield* conditionRefs(condition.arg, [...path, "arg"]);
  }
}

function reaches(edges: ReadonlyMap<string, Set<string>>, start: string, target: string): boolean {
  const stack = [...(edges.get(start) ?? [])];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const node = stack.pop() as string;
    if (node === target) return true;
    if (!seen.has(node)) {
      seen.add(node);
      stack.push(...(edges.get(node) ?? []));
    }
  }
  return false;
}

/** Show-if refs name another item of the same list, and the conditions form no cycle. */
function* showIf(
  items: readonly (Task | FormField)[],
  path: Path,
  what: string,
): Generator<ManifestProblem> {
  const known = ids(items);
  const edges = new Map<string, Set<string>>();
  for (const [index, item] of items.entries()) {
    if (!item.showIf) continue;
    for (const [ref, refPath] of conditionRefs(item.showIf, [...path, index, "showIf"])) {
      if (ref === item.id) {
        yield problem(refPath, "show-if-self", `A ${what} cannot depend on itself.`);
      } else if (!known.has(ref)) {
        yield problem(refPath, "unknown-ref", `No ${what} "${ref}".`);
      } else {
        const targets = edges.get(item.id) ?? new Set();
        targets.add(ref);
        edges.set(item.id, targets);
      }
    }
  }
  for (const [index, item] of items.entries()) {
    if (reaches(edges, item.id, item.id)) {
      yield problem(
        [...path, index, "showIf"],
        "show-if-cycle",
        "Show-if conditions form a cycle.",
      );
    }
  }
}

function isEncryptedText(value: object): value is { epoch: number } {
  const keys = Object.keys(value).sort();
  return keys.length === 3 && keys[0] === "enc" && keys[1] === "epoch" && keys[2] === "id";
}

function* encryptedEpochs(value: unknown, path: Path): Generator<[number, Path]> {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* encryptedEpochs(item, [...path, index]);
  } else if (typeof value === "object" && value !== null) {
    if (isEncryptedText(value)) {
      yield [value.epoch, path];
      return;
    }
    for (const [key, item] of Object.entries(value)) yield* encryptedEpochs(item, [...path, key]);
  }
}

/**
 * The reserved task ID of covers, the boxes that black out parts of pictures in exports
 * (annotation/covers-v1.md): processors' outputs may be bound to it, and no task may have it.
 */
export const COVERS_TASK = "ygg.covers";

/** The client-side manifest rules for a schema-valid `manifest`. */
export function manifestRuleProblems(
  manifest: Manifest,
  { latestVersion, epoch }: ManifestRuleContext,
): ManifestProblem[] {
  const problems: ManifestProblem[] = [];
  const add = (found: Iterable<ManifestProblem>) => problems.push(...found);
  const { modalities, tasks } = manifest;
  const structure = manifest.structure ?? {};
  const timepoints = structure.timepoints ?? [];
  const form = structure.clinicalForm ?? [];
  const processors = manifest.processors ?? [];

  // 5. Versions.
  if (manifest.manifestVersion !== latestVersion + 1) {
    add([problem(["manifestVersion"], "version", `Expected version ${latestVersion + 1}.`)]);
  }

  // 1. Unique IDs.
  add(unique(modalities, ["modalities"], "modality entry"));
  for (const [index, modality] of modalities.entries()) {
    add(unique(modality.sequences ?? [], ["modalities", index, "sequences"], "sequence"));
  }
  add(unique(timepoints, ["structure", "timepoints"], "timepoint"));
  add(unique(tasks, ["tasks"], "task"));
  for (const [index, task] of tasks.entries()) {
    if (task.id === COVERS_TASK) {
      add([problem(["tasks", index, "id"], "reserved-id", `${COVERS_TASK} is not a task's ID.`)]);
    }
  }
  add(unique(form, ["structure", "clinicalForm"], "form field"));
  add(unique(processors, ["processors"], "processor entry"));
  for (const [index, task] of tasks.entries()) add(configured(task, ["tasks", index]));
  for (const [index, field] of form.entries()) {
    add(configured(field, ["structure", "clinicalForm", index]));
  }

  // 2. References.
  const sequences = new Map(modalities.map((m) => [m.id, ids(m.sequences ?? [])]));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  for (const [index, task] of tasks.entries()) {
    if (task.modality !== undefined && !sequences.has(task.modality)) {
      add([problem(["tasks", index, "modality"], "unknown-ref", "No such modality entry.")]);
    }
    if (task.regionOf !== undefined) {
      const target = byId.get(task.regionOf);
      const fits =
        target !== undefined &&
        (target.level === "series" || target.level === "asset") &&
        (!target.type.startsWith("ygg.") ||
          REGION_TYPE_PREFIXES.some((prefix) => target.type.startsWith(prefix)));
      if (!fits) {
        add([
          problem(
            ["tasks", index, "regionOf"],
            "unknown-ref",
            "regionOf must name a series- or asset-level geometry or segmentation task.",
          ),
        ]);
      }
    }
    if (task.confidenceOf !== undefined) {
      add(confidenceProblems(task, index, byId, tasks));
    }
    if (task.within !== undefined) add(areaProblems(task, index, byId));
    // Required labels are labels of the task: a labelmap's (1.51.0), a geometry type's (1.67.0).
    const required = task.config?.requiredLabels;
    if (
      (task.type === "ygg.segmentation.labelmap@1" || task.type.startsWith("ygg.geometry.")) &&
      Array.isArray(required)
    ) {
      const labels = isWithIdList(task.config?.labels) ? ids(task.config.labels) : new Set();
      for (const [r, label] of required.entries()) {
        if (!labels.has(label)) {
          add([
            problem(
              ["tasks", index, "config", "requiredLabels", r],
              "unknown-ref",
              `No label "${String(label)}" in this task.`,
            ),
          ]);
        }
      }
    }
  }
  const timepointIds = ids(timepoints);
  for (const [index, required] of (structure.requiredSeries ?? []).entries()) {
    const path = ["structure", "requiredSeries", index];
    const entry = sequences.get(required.modality);
    if (entry === undefined) {
      add([problem([...path, "modality"], "unknown-ref", "No such modality entry.")]);
    } else if (required.sequence !== undefined && !entry.has(required.sequence)) {
      add([problem([...path, "sequence"], "unknown-ref", "No such sequence in that entry.")]);
    }
    for (const [t, timepoint] of (required.timepoints ?? []).entries()) {
      if (!timepointIds.has(timepoint)) {
        add([problem([...path, "timepoints", t], "unknown-ref", "No such timepoint.")]);
      }
    }
  }
  for (const [index, processor] of processors.entries()) {
    for (const [o, output] of (processor.outputs ?? []).entries()) {
      const path = ["processors", index, "outputs", o];
      const covers = output.task === COVERS_TASK;
      if (output.task !== undefined && !covers && !byId.has(output.task)) {
        add([problem([...path, "task"], "unknown-ref", "No such task.")]);
      }
      // A series output's binding names the modality entry its derived series go to (1.28.0).
      if (output.modality !== undefined && !sequences.has(output.modality)) {
        add([problem([...path, "modality"], "unknown-ref", "No such modality entry.")]);
      }
    }
    // An input binding names the task whose annotations the input reads (1.34.0).
    for (const [i, input] of (processor.inputs ?? []).entries()) {
      if (!byId.has(input.task)) {
        add([problem(["processors", index, "inputs", i, "task"], "unknown-ref", "No such task.")]);
      }
    }
  }
  for (const taskId of Object.keys(manifest.guides?.tasks ?? {})) {
    if (!byId.has(taskId)) {
      add([problem(["guides", "tasks", taskId], "unknown-ref", "No such task.")]);
    }
  }
  add(showIf(tasks, ["tasks"], "task"));
  add(showIf(form, ["structure", "clinicalForm"], "form field"));

  // 7. Encrypted text needs a key the project has.
  for (const [used, path] of encryptedEpochs(manifest, [])) {
    if (used > epoch) {
      add([problem([...path, "epoch"], "encrypted-epoch", `The project is at epoch ${epoch}.`)]);
    }
  }
  return problems;
}
