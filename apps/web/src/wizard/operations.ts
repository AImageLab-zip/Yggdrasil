/**
 * Typed draft operations: the only way the project assistant changes a manifest draft (and a way
 * any other caller can). Each operation takes the draft's text, a plugin registry and its input,
 * and returns the new draft, the problems left, a summary in words and a structured diff. Pure and
 * deterministic, without React or the app's plugins: the registry is an argument.
 *
 * - **One encoding per intent.** Each operation writes the members `specs/manifest/
 *   canonical-encodings.md` names, and the result passes through the normaliser
 *   (`normalize.ts`), as a draft entering from outside does.
 * - **Never more than asked.** IDs of existing items never change; nothing is removed that the
 *   input did not name. Where a removal would leave references behind (a task another task's
 *   condition names, a timepoint a required series names), the operation is refused and says
 *   which, instead of removing those too.
 * - **Valid stays valid.** An operation whose result has a blocking problem the draft did not
 *   have is refused, the draft unchanged: from a draft without blocking problems, every applied
 *   operation leaves one without.
 *
 * Input is checked against each operation's own schema (`OPERATIONS[name].input`, a JSON Schema
 * subset that `checkInput` reads without compiling code, so a strict CSP holds), which a tool
 * runner can hand to a model as the tool's input schema.
 */
import type { PluginRegistry, TaskLevel } from "@yggdrasil/plugin-api";
import { pluginRef } from "@yggdrasil/plugin-api/refs";
import type { Condition, ManifestRuleContext, Name, Text } from "@yggdrasil/specs";
import { nextLabelColor } from "@yggdrasil/ui/palette";
import { addAreaTask, areaChoices, limitedBy, takesArea } from "./area.ts";
import { parseManifest, pointerOf, serialize, stable } from "./canonical.ts";
import { blocksPublishing, checkDraft, type DraftProblem } from "./check.ts";
import { freshId, slugOf } from "./ids.ts";
import type { Draft, DraftField, DraftModality, DraftTask, Named } from "./model.ts";
import {
  type Normalisation,
  normalisable,
  normalizeManifest,
  repeatable,
  startingLevel,
} from "./normalize.ts";

// --- Results ----------------------------------------------------------------------------------

export interface OperationContext {
  readonly registry: PluginRegistry;
  /** The checks' context; by default the draft's own version follows a published one. */
  readonly rules?: ManifestRuleContext;
  /** The published version's text, for withdrawn types (rule 3). */
  readonly previous?: string;
  /** The published manifest still holds its processors (no pipeline yet): keep them. */
  readonly legacyProcessors?: boolean;
}

/** A problem with the input (`/input/…`) or with the draft the operation would make. */
export interface OperationProblem {
  readonly where: "input" | "draft";
  /** JSON pointer into the input or the manifest. */
  readonly pointer: string;
  readonly code: string;
  /** English, for the proposal card and for the model. */
  readonly detail: string;
}

/** One change between the draft before and after: items with IDs are matched by ID. */
export interface DiffEntry {
  readonly op: "add" | "remove" | "replace" | "reorder";
  /** Into the draft before (`remove`, `replace`, `reorder`) or after (`add`). */
  readonly pointer: string;
  readonly before?: unknown;
  readonly after?: unknown;
}

export interface OperationResult {
  /** The draft after the operation, canonical; the given text when it was refused. */
  readonly manifest: string;
  readonly applied: boolean;
  /**
   * Refused: why. Applied: the draft's blocking problems left (none, unless the draft had some
   * before: an empty draft lacks a modality entry until one is added).
   */
  readonly problems: readonly OperationProblem[];
  /** What changed, in English, for the assistant's proposal card. Empty when refused. */
  readonly summary: string;
  readonly diff: readonly DiffEntry[];
  /** What the normaliser adjusted besides (`normalize.ts`). */
  readonly normalisations: readonly Normalisation[];
}

// --- Input schemas ----------------------------------------------------------------------------

/** The JSON Schema subset `checkInput` reads. */
export type InputSchema =
  | { readonly type: "string"; readonly minLength?: number; readonly maxLength?: number }
  | { readonly type: "integer" | "number"; readonly minimum?: number; readonly maximum?: number }
  | { readonly type: "boolean" | "null" }
  | { readonly enum: readonly (string | number | boolean | null)[] }
  | {
      readonly type: "array";
      readonly items: InputSchema;
      readonly minItems?: number;
      readonly maxItems?: number;
    }
  | {
      readonly type: "object";
      readonly properties?: Readonly<Record<string, InputSchema>>;
      readonly required?: readonly string[];
      /** Absent: no other member. `true`: any (a show-if condition, checked by the manifest's). */
      readonly additionalProperties?: true;
    }
  | { readonly anyOf: readonly InputSchema[] };

const str = (maxLength = 200): InputSchema => ({ type: "string", minLength: 1, maxLength });
const id = str(64);
const int = (minimum: number, maximum: number): InputSchema => ({
  type: "integer",
  minimum,
  maximum,
});
const bool: InputSchema = { type: "boolean" };
const list = (items: InputSchema, minItems = 0, maxItems = 500): InputSchema => ({
  type: "array",
  items,
  minItems,
  maxItems,
});
const object = (
  properties: Record<string, InputSchema>,
  required: readonly string[] = [],
): InputSchema => ({ type: "object", properties, required });
const orNull = (schema: InputSchema): InputSchema => ({ anyOf: [schema, { type: "null" }] });
const term = object({ name: str(), system: str(), code: str() }, ["name", "system", "code"]);
/** A task or a clinical form field, by ID: exactly one of the two. */
const holder = { task: id, field: id };
/** What a new task or form field's config starts from, by its type (`configOf`). */
const configInput = {
  /** Option, level or label names, in order (choices, ordinal scales, shapes, masks, marks). */
  items: list(str(), 0, 500),
  /** Ontology terms. */
  terms: list(term, 0, 5000),
  /** Numbers. */
  unit: str(32),
  minimum: { type: "number" } as InputSchema,
  maximum: { type: "number" } as InputSchema,
  integer: bool,
  /** Several terms or options at once (terms; multiple choice is its own type). */
  multiple: bool,
};
const condition: InputSchema = { type: "object", additionalProperties: true };

/** The reading plans, one vocabulary (`canonical-encodings.md`). */
export type ReadingPlan =
  | { readonly kind: "one-reader" }
  | { readonly kind: "n-independent"; readonly n: number };

// --- Inputs -------------------------------------------------------------------------------------

type ItemsInput = {
  readonly items?: readonly string[];
  readonly terms?: readonly { name: string; system: string; code: string }[];
  readonly unit?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly integer?: boolean;
  readonly multiple?: boolean;
};
type HolderInput = { readonly task?: string; readonly field?: string };

export interface OperationInputs {
  add_modality: {
    plugin: string;
    name?: string;
    formats?: string[];
    sequences?: string[];
    layout?: string;
  };
  update_modality: {
    modality: string;
    name?: string;
    formats?: string[] | null;
    sequences?: string[];
    layout?: string | null;
  };
  remove_modality: { modality: string };
  add_task: ItemsInput & {
    type: string;
    name: string;
    level?: TaskLevel;
    modality?: string;
    regionOf?: string;
    required?: boolean;
    guideline?: string;
  };
  update_task: {
    task: string;
    name?: string;
    type?: string;
    required?: boolean;
    guideline?: string | null;
  };
  remove_task: { task: string };
  add_items: HolderInput & {
    items?: string[];
    terms?: { name: string; system: string; code: string }[];
  };
  update_item: HolderInput & { item: string; name?: string; guideline?: string | null };
  remove_items: HolderInput & { items: string[] };
  reorder_items: HolderInput & { order: string[] };
  set_reading_plan: { task: string; plan: ReadingPlan; correction?: boolean };
  set_area: {
    task: string;
    limited: boolean;
    area?: string;
    name?: string;
    label?: string;
    shape?: "outline" | "box";
  };
  set_show_if: HolderInput & { condition: Condition | null };
  set_study_options: {
    task: string;
    confidence?: boolean;
    name?: string;
    levels?: string[];
    knownAnswers?: boolean;
    repeatPercent?: number | null;
  };
  add_form_field: ItemsInput & { type: string; name: string; required?: boolean };
  update_form_field: { field: string; name?: string; required?: boolean };
  remove_form_field: { field: string };
  set_timepoints: { names: string[] };
  set_required_series: {
    series: { modality: string; sequence?: string; timepoints?: string[] }[];
  };
  set_settings: {
    submission?: "auto" | "explicit" | null;
    retentionMonths?: number | null;
    ethicsReference?: string | null;
    pseudonymPattern?: string | null;
    processLog?: "off" | "aggregate" | "full" | null;
  };
  set_intro_guide: { text: string | null };
}

export type OperationName = keyof OperationInputs;

interface Operation<K extends OperationName> {
  /** For the tool definition: what it does, in one or two sentences. */
  readonly description: string;
  readonly input: InputSchema;
  /** Changes `draft` in place and says what changed, or refuses. */
  readonly run: (draft: Draft, input: OperationInputs[K], registry: PluginRegistry) => Outcome;
}

type Outcome = { readonly summary: string } | { readonly refused: OperationProblem[] };

const refuse = (pointer: string, code: string, detail: string): Outcome => ({
  refused: [{ where: "input", pointer, code, detail }],
});

// --- Helpers ------------------------------------------------------------------------------------

/** A name in the summary: its text, or a placeholder for encrypted text. */
function shown(name: Name | Text | undefined): string {
  return typeof name === "string" ? `"${name}"` : "(encrypted)";
}

const quotedList = (names: readonly string[]) => names.map((name) => `"${name}"`).join(", ");

function findTask(draft: Draft, taskId: string): [DraftTask, number] | undefined {
  const index = draft.tasks.findIndex((task) => task.id === taskId);
  const task = draft.tasks[index];
  return task ? [task, index] : undefined;
}

function form(draft: Draft): DraftField[] {
  return draft.structure?.clinicalForm ?? [];
}

/** The task or form field an input names, with its pointer and a word for it. */
function holderOf(
  draft: Draft,
  input: HolderInput,
): { item: DraftField; path: (string | number)[]; what: string } | Outcome {
  if ((input.task === undefined) === (input.field === undefined)) {
    return refuse("/input", "holder", "Name either a task or a clinical form field.");
  }
  if (input.task !== undefined) {
    const found = findTask(draft, input.task);
    if (!found) return refuse("/input/task", "unknown-ref", `No task "${input.task}".`);
    return { item: found[0], path: ["tasks", found[1]], what: "task" };
  }
  const index = form(draft).findIndex((field) => field.id === input.field);
  const field = form(draft)[index];
  if (!field) return refuse("/input/field", "unknown-ref", `No form field "${input.field}".`);
  return { item: field, path: ["structure", "clinicalForm", index], what: "form field" };
}

const isOutcome = (value: object): value is Outcome => "refused" in value || "summary" in value;

/** The config list a built-in type keeps its options, levels, labels or terms in. */
export function listKeyOf(type: string): "options" | "scale" | "labels" | "terms" | undefined {
  const base = type.slice(0, type.indexOf("@"));
  if (base === "ygg.classification.single" || base === "ygg.classification.multi") {
    return "options";
  }
  if (base === "ygg.classification.ordinal") return "scale";
  if (base === "ygg.ontology.term") return "terms";
  if (/^ygg\.(geometry|segmentation|temporal|signal)\./.test(base)) return "labels";
  return undefined;
}

const SINGULAR = { options: "option", scale: "level", labels: "label", terms: "term" } as const;

interface ConfigItem {
  id: string;
  name: Name;
  color?: string;
  guideline?: Text;
  code?: { system: string; code: string };
}

/** New items for `names`, with IDs made from them, and colours for labels in palette order. */
function newItems(
  key: "options" | "scale" | "labels" | "terms",
  existing: readonly ConfigItem[],
  names: readonly string[],
  terms: readonly { name: string; system: string; code: string }[] = [],
): ConfigItem[] {
  const used = existing.map((item) => item.id);
  const colors = existing.flatMap((item) => (item.color ? [item.color] : []));
  const made: ConfigItem[] = [];
  const entries = key === "terms" ? terms.map((t) => t.name) : names;
  for (const [index, name] of entries.entries()) {
    const base = slugOf(name) || `${SINGULAR[key]}-${existing.length + index + 1}`;
    const itemId = freshId(base, used);
    used.push(itemId);
    const item: ConfigItem = { id: itemId, name };
    if (key === "labels") {
      item.color = nextLabelColor(colors);
      colors.push(item.color);
    }
    const coded = terms[index];
    if (key === "terms" && coded) item.code = { system: coded.system, code: coded.code };
    made.push(item);
  }
  return made;
}

/** A new task's or form field's config for its type: the smallest the type's schema accepts. */
function configOf(
  type: string,
  input: ItemsInput,
  registry: PluginRegistry,
): Record<string, unknown> | undefined {
  const key = listKeyOf(type);
  const config: Record<string, unknown> = {};
  if (key) config[key] = newItems(key, [], input.items ?? [], input.terms);
  if (type === "ygg.value.number@1") {
    for (const member of ["unit", "minimum", "maximum", "integer"] as const) {
      if (input[member] !== undefined) config[member] = input[member];
    }
  }
  if (input.multiple && type === "ygg.ontology.term@1") config.multiple = true;
  if (!key && !type.startsWith("ygg.")) {
    // A catalog plugin's type gives its own.
    const given = registry.annotationType(type)?.defaultConfig;
    if (given) return structuredClone(given as Record<string, unknown>);
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

/** Modality entries whose plugin offers `type`, or that a third-party type names. */
function entriesFor(draft: Draft, type: string, registry: PluginRegistry): DraftModality[] {
  const named = registry.annotationType(type)?.modalities ?? [];
  return draft.modalities.filter((entry) => {
    const plugin = registry.modality(entry.plugin);
    return (
      !plugin || plugin.descriptor.annotationTypes.includes(type) || named.includes(entry.plugin)
    );
  });
}

/** Every task and form field whose show-if condition names `ref`. */
function conditionsNaming(items: readonly DraftField[], ref: string): DraftField[] {
  const names = (condition: Condition): boolean => {
    switch (condition.op) {
      case "eq":
      case "in":
        return condition.ref === ref;
      case "and":
      case "or":
        return condition.args.some(names);
      case "not":
        return names(condition.arg);
    }
  };
  return items.filter((item) => item.showIf !== undefined && names(item.showIf));
}

function setOrDelete<T extends object, K extends keyof T>(
  holder: T,
  key: K,
  value: T[K] | null | undefined,
): void {
  if (value === null || value === undefined) delete holder[key];
  else holder[key] = value;
}

function setGuideline(draft: Draft, taskId: string, text: string | null): void {
  if (text === null) {
    if (draft.guides?.tasks) delete draft.guides.tasks[taskId];
    return;
  }
  draft.guides ??= {};
  draft.guides.tasks ??= {};
  draft.guides.tasks[taskId] = text;
}

/** IDs kept for names already present (by name), fresh ones for new names, in the given order. */
function namedList(existing: readonly Named[], names: readonly string[], base: string): Named[] {
  const used = existing.map((item) => item.id);
  return names.map((name, index) => {
    const kept = existing.find((item) => item.name === name);
    if (kept) return kept;
    const made = freshId(slugOf(name) || `${base}-${index + 1}`, used);
    used.push(made);
    return { id: made, name };
  });
}

// --- Operations ---------------------------------------------------------------------------------

/**
 * The ways to mark what readers find on an image that share one encoding (labels), so a task can
 * change from one to another: a point, a box, an outline of each object, a painted mask.
 */
export const MARK_TYPES: readonly string[] = [
  "ygg.geometry.point@1",
  "ygg.geometry.box@1",
  "ygg.geometry.polygon@1",
  "ygg.segmentation.labelmap@1",
];

/** Formats by their descriptor's ID: also named as people write them ("PNG", "NIfTI"). */
function formatIds(formats: readonly string[], known: readonly { id: string; name: string }[]) {
  return formats.map((given) => {
    const named = given.toLowerCase();
    return (
      known.find((format) => format.id === named || format.name.toLowerCase() === named)?.id ??
      given
    );
  });
}

const op = <K extends OperationName>(operation: Operation<K>) => operation;

export const OPERATIONS: { readonly [K in OperationName]: Operation<K> } = {
  add_modality: op<"add_modality">({
    description:
      "Add a modality entry of a plugin (`ygg.volume@1`), optionally with a name, the formats and layout its descriptor offers, and sequences.",
    input: object(
      {
        plugin: str(100),
        name: str(),
        formats: list(str(64), 1, 50),
        sequences: list(str(), 1, 100),
        layout: str(64),
      },
      ["plugin"],
    ),
    run: (draft, input, registry) => {
      const plugin = registry.modality(input.plugin);
      if (!plugin) {
        return refuse("/input/plugin", "unknown-plugin", `No modality plugin ${input.plugin}.`);
      }
      const { descriptor, deid } = plugin;
      const entry: DraftModality = {
        id: freshId(
          descriptor.id.slice(descriptor.id.lastIndexOf(".") + 1),
          draft.modalities.map((m) => m.id),
        ),
        plugin: pluginRef(descriptor),
      };
      if (input.name !== undefined) entry.name = input.name;
      if (input.formats) entry.formats = formatIds(input.formats, descriptor.formats);
      if (input.sequences) {
        if (!descriptor.supportsSequences) {
          return refuse("/input/sequences", "plugin-id", `${descriptor.id} has no sequences.`);
        }
        entry.sequences = namedList([], input.sequences, "sequence");
      }
      // The first de-identification profile with the catalog's default options, as the step does.
      const profile = deid?.profiles[0];
      if (profile) {
        const options = deid.options.filter((o) => o.default).map((o) => o.id);
        entry.deid = { profile: profile.id, ...(options.length > 0 && { options }) };
      }
      if (input.layout !== undefined) entry.layout = input.layout;
      draft.modalities.push(entry);
      return {
        summary: `Added modality entry "${entry.id}" (${entry.plugin})${input.name ? ` named "${input.name}"` : ""}.`,
      };
    },
  }),

  update_modality: op<"update_modality">({
    description:
      "Change a modality entry's name, accepted formats (null: all), sequences (by name; kept names keep their IDs) or default layout (null: the plugin's). Its ID stays.",
    input: object(
      {
        modality: id,
        name: str(),
        formats: orNull(list(str(64), 1, 50)),
        sequences: list(str(), 0, 100),
        layout: orNull(str(64)),
      },
      ["modality"],
    ),
    run: (draft, input, registry) => {
      const entry = draft.modalities.find((m) => m.id === input.modality);
      if (!entry) {
        return refuse("/input/modality", "unknown-ref", `No modality entry "${input.modality}".`);
      }
      const said: string[] = [];
      if (input.name !== undefined) {
        entry.name = input.name;
        said.push(`renamed it "${input.name}"`);
      }
      if (input.formats !== undefined) {
        const known = registry.modality(entry.plugin)?.descriptor.formats ?? [];
        setOrDelete(entry, "formats", input.formats && formatIds(input.formats, known));
        said.push(input.formats ? `formats ${input.formats.join(", ")}` : "all formats");
      }
      if (input.sequences !== undefined) {
        const next = namedList(entry.sequences ?? [], input.sequences, "sequence");
        const gone = (entry.sequences ?? []).filter((s) => !next.includes(s)).map((s) => s.id);
        const required = (draft.structure?.requiredSeries ?? []).findIndex(
          (series) =>
            series.modality === entry.id &&
            series.sequence !== undefined &&
            gone.includes(series.sequence),
        );
        if (required !== -1) {
          return refuse(
            "/input/sequences",
            "in-use",
            `Required series ${required + 1} names a sequence this removes: change the required series first.`,
          );
        }
        entry.sequences = next;
        said.push(`sequences ${quotedList(input.sequences)}`);
      }
      if (input.layout !== undefined) {
        setOrDelete(entry, "layout", input.layout);
        said.push(input.layout ? `layout ${input.layout}` : "the plugin's layout");
      }
      return { summary: `Modality entry "${entry.id}": ${said.join("; ") || "unchanged"}.` };
    },
  }),

  remove_modality: op<"remove_modality">({
    description:
      "Remove a modality entry. Refused while a task or a required series uses it: remove or rebind those first.",
    input: object({ modality: id }, ["modality"]),
    run: (draft, input) => {
      const index = draft.modalities.findIndex((m) => m.id === input.modality);
      if (index === -1) {
        return refuse("/input/modality", "unknown-ref", `No modality entry "${input.modality}".`);
      }
      const tasks = draft.tasks.filter((t) => t.modality === input.modality).map((t) => t.id);
      const series = (draft.structure?.requiredSeries ?? []).filter(
        (s) => s.modality === input.modality,
      ).length;
      if (tasks.length > 0 || series > 0) {
        const uses = [
          ...(tasks.length > 0 ? [`tasks ${quotedList(tasks)}`] : []),
          ...(series > 0 ? [`${series} required series`] : []),
        ];
        return refuse("/input/modality", "in-use", `Used by ${uses.join(" and ")}.`);
      }
      draft.modalities.splice(index, 1);
      return { summary: `Removed modality entry "${input.modality}".` };
    },
  }),

  add_task: op<"add_task">({
    description:
      "Add an annotation task of a type (`ygg.segmentation.labelmap@1`) with its items by name (options, ordinal levels from lowest, labels with palette colours, terms). Level: leave it out, and it is `region` with regionOf; with a modality entry, named or the only one that fits, the one the type is annotated at there (series; asset, one image, for what is marked on 2D images and for masks of videos); patient for a type that allows it otherwise.",
    input: object(
      {
        type: str(100),
        name: str(),
        level: { enum: ["patient", "study", "series", "asset", "region"] },
        modality: id,
        regionOf: id,
        required: bool,
        guideline: str(20000),
        ...configInput,
      },
      ["type", "name"],
    ),
    run: (draft, input, registry) => {
      const plugin = registry.annotationType(input.type);
      if (!plugin && input.type.startsWith("ygg.")) {
        return refuse("/input/type", "unknown-plugin", `No annotation type ${input.type}.`);
      }
      const levels: readonly TaskLevel[] = plugin?.levels ?? [
        "patient",
        "study",
        "series",
        "asset",
        "region",
      ];
      let level = input.level;
      let modality = input.modality;
      if (level === undefined) {
        if (input.regionOf !== undefined) level = "region";
        else if (modality === undefined && levels.includes("patient")) level = "patient";
      }
      if (
        (level === undefined || level === "series" || level === "asset") &&
        modality === undefined
      ) {
        // The only entry whose viewers offer the type, else the caller names one.
        const fits = entriesFor(draft, input.type, registry);
        if (fits.length !== 1) {
          return refuse("/input/modality", "modality", "Name the modality entry it annotates.");
        }
        modality = fits[0]?.id;
      }
      if (modality !== undefined && !draft.modalities.some((entry) => entry.id === modality)) {
        return refuse(
          "/input/modality",
          "modality",
          `No modality entry ${modality}: add it first.`,
        );
      }
      if (level === undefined) {
        const entry = draft.modalities.find(({ id }) => id === modality);
        const descriptor = entry && registry.modality(entry.plugin)?.descriptor;
        level = (plugin && startingLevel(plugin, descriptor)) ?? "series";
      }
      const task: DraftTask = {
        id: freshId(
          slugOf(input.name) || "task",
          draft.tasks.map((t) => t.id),
        ),
        name: input.name,
        type: input.type,
        level,
      };
      if (level === "region") {
        if (input.regionOf === undefined) {
          return refuse("/input/regionOf", "required", "A region task names its regionOf task.");
        }
        task.regionOf = input.regionOf;
      } else if (modality !== undefined) {
        task.modality = modality;
      }
      const config = configOf(input.type, input, registry);
      if (config) task.config = config;
      if (input.required) task.required = true;
      draft.tasks.push(task);
      if (input.guideline !== undefined) setGuideline(draft, task.id, input.guideline);
      const key = listKeyOf(input.type);
      const items = key ? (config?.[key] as ConfigItem[]) : [];
      return {
        summary: `Added task ${shown(task.name)} ("${task.id}", ${task.type}, ${task.level} level${task.modality ? ` of "${task.modality}"` : ""}${task.regionOf ? ` of the shapes of "${task.regionOf}"` : ""})${items.length > 0 && key ? ` with ${SINGULAR[key]}s ${quotedList(items.map((i) => String(i.name)))}` : ""}.`,
      };
    },
  }),

  update_task: op<"update_task">({
    description:
      "Rename a task, make it required or optional, set its guideline (null removes it), or change how things are marked (`type`: from a point, box, outline or mask task to another of them; labels and readers stay, a correction stage only on a mask). Its ID stays.",
    input: object(
      {
        task: id,
        name: str(),
        type: { enum: MARK_TYPES },
        required: bool,
        guideline: orNull(str(20000)),
      },
      ["task"],
    ),
    run: (draft, input, registry) => {
      const found = findTask(draft, input.task);
      if (!found) return refuse("/input/task", "unknown-ref", `No task "${input.task}".`);
      const [task] = found;
      const said: string[] = [];
      if (input.name !== undefined) {
        task.name = input.name;
        said.push(`renamed "${input.name}"`);
      }
      if (input.type !== undefined && input.type !== task.type) {
        if (!MARK_TYPES.includes(task.type)) {
          return refuse("/input/type", "type", `${task.type} cannot become ${input.type}.`);
        }
        if (!entriesFor(draft, input.type, registry).some((entry) => entry.id === task.modality)) {
          return refuse("/input/type", "modality", `Its images do not offer ${input.type}.`);
        }
        task.type = input.type;
        // The labels are what the four share; the other members belong to one type.
        task.config = { labels: task.config?.labels ?? [] };
        if (task.correction && !input.type.startsWith("ygg.segmentation.")) {
          delete task.correction;
          said.push("correction stage removed");
        }
        said.push(`now ${input.type}`);
      }
      if (input.required !== undefined) {
        setOrDelete(task, "required", input.required || undefined);
        said.push(input.required ? "required" : "optional");
      }
      if (input.guideline !== undefined) {
        setGuideline(draft, task.id, input.guideline);
        said.push(input.guideline === null ? "guideline removed" : "guideline set");
      }
      return { summary: `Task "${task.id}": ${said.join("; ") || "unchanged"}.` };
    },
  }),

  remove_task: op<"remove_task">({
    description:
      "Remove a task and its guideline. Refused while another task rates it, describes its regions, is limited to the area it draws or shows only on its answer.",
    input: object({ task: id }, ["task"]),
    run: (draft, input) => {
      const found = findTask(draft, input.task);
      if (!found) return refuse("/input/task", "unknown-ref", `No task "${input.task}".`);
      const dependents = new Set([
        ...draft.tasks
          .filter((t) =>
            [t.regionOf, t.confidenceOf, t.within].some((named) => named === input.task),
          )
          .map((t) => t.id),
        ...conditionsNaming(draft.tasks, input.task).map((t) => t.id),
      ]);
      if (dependents.size > 0) {
        return refuse(
          "/input/task",
          "in-use",
          `Tasks ${quotedList([...dependents])} depend on it: change or remove them first.`,
        );
      }
      draft.tasks.splice(found[1], 1);
      if (draft.guides?.tasks) delete draft.guides.tasks[input.task];
      return { summary: `Removed task ${shown(found[0].name)} ("${input.task}").` };
    },
  }),

  add_items: op<"add_items">({
    description:
      "Add options, ordinal levels (above the highest), labels (palette colours in order) or terms to a task or clinical form field, by name.",
    input: object({ ...holder, items: list(str(), 1, 500), terms: list(term, 1, 5000) }),
    run: (draft, input) => {
      const found = holderOf(draft, input);
      if (isOutcome(found)) return found;
      const key = listKeyOf(found.item.type);
      if (!key)
        return refuse("/input", "no-items", `A ${found.item.type} ${found.what} has no items.`);
      if (
        (key === "terms") !== (input.terms !== undefined) ||
        (key !== "terms") !== (input.items !== undefined)
      ) {
        return refuse(
          "/input",
          "items",
          key === "terms" ? "Give terms, each with its code." : "Give the items' names.",
        );
      }
      found.item.config ??= {};
      const existing = (found.item.config[key] as ConfigItem[] | undefined) ?? [];
      const made = newItems(key, existing, input.items ?? [], input.terms);
      found.item.config[key] = [...existing, ...made];
      return {
        summary: `Added ${SINGULAR[key]}s ${quotedList(made.map((m) => String(m.name)))} to ${found.what} "${found.item.id}".`,
      };
    },
  }),

  update_item: op<"update_item">({
    description:
      "Rename an option, level, label or term of a task or form field, or set its guideline (null removes it). Its ID stays.",
    input: object({ ...holder, item: id, name: str(), guideline: orNull(str(20000)) }, ["item"]),
    run: (draft, input) => {
      const found = holderOf(draft, input);
      if (isOutcome(found)) return found;
      const key = listKeyOf(found.item.type);
      const items = key ? (found.item.config?.[key] as ConfigItem[] | undefined) : undefined;
      const item = items?.find((candidate) => candidate.id === input.item);
      if (!item || !key) return refuse("/input/item", "unknown-ref", `No item "${input.item}".`);
      const said: string[] = [];
      if (input.name !== undefined) {
        item.name = input.name;
        said.push(`renamed "${input.name}"`);
      }
      if (input.guideline !== undefined) {
        setOrDelete(item, "guideline", input.guideline);
        said.push(input.guideline === null ? "guideline removed" : "guideline set");
      }
      return {
        summary: `${SINGULAR[key]} "${item.id}" of ${found.what} "${found.item.id}": ${said.join("; ") || "unchanged"}.`,
      };
    },
  }),

  remove_items: op<"remove_items">({
    description:
      "Remove options, levels, labels or terms of a task or form field by ID. Refused for a label the task requires (requiredLabels).",
    input: object({ ...holder, items: list(id, 1, 500) }, ["items"]),
    run: (draft, input) => {
      const found = holderOf(draft, input);
      if (isOutcome(found)) return found;
      const key = listKeyOf(found.item.type);
      const items = key ? (found.item.config?.[key] as ConfigItem[] | undefined) : undefined;
      if (!items || !key || !found.item.config) {
        return refuse("/input", "no-items", `This ${found.what} has no items.`);
      }
      const missing = input.items.filter((wanted) => !items.some((i) => i.id === wanted));
      if (missing.length > 0) {
        return refuse("/input/items", "unknown-ref", `No items ${quotedList(missing)}.`);
      }
      const required = found.item.config.requiredLabels;
      if (Array.isArray(required) && input.items.some((i) => required.includes(i))) {
        return refuse(
          "/input/items",
          "in-use",
          "The task requires one of these labels (requiredLabels): change that first.",
        );
      }
      found.item.config[key] = items.filter((i) => !input.items.includes(i.id));
      return {
        summary: `Removed ${SINGULAR[key]}s ${quotedList(input.items)} from ${found.what} "${found.item.id}".`,
      };
    },
  }),

  reorder_items: op<"reorder_items">({
    description:
      "Put a task's or form field's options, levels (lowest first), labels or terms in a new order: every ID once.",
    input: object({ ...holder, order: list(id, 1, 5000) }, ["order"]),
    run: (draft, input) => {
      const found = holderOf(draft, input);
      if (isOutcome(found)) return found;
      const key = listKeyOf(found.item.type);
      const items = key ? (found.item.config?.[key] as ConfigItem[] | undefined) : undefined;
      if (!items || !key || !found.item.config) {
        return refuse("/input", "no-items", `This ${found.what} has no items.`);
      }
      const byId = new Map(items.map((i) => [i.id, i]));
      if (
        input.order.length !== items.length ||
        new Set(input.order).size !== items.length ||
        !input.order.every((i) => byId.has(i))
      ) {
        return refuse("/input/order", "order", "Name every item's ID exactly once.");
      }
      found.item.config[key] = input.order.map((i) => byId.get(i) as ConfigItem);
      return {
        summary: `Reordered the ${SINGULAR[key]}s of ${found.what} "${found.item.id}": ${input.order.join(", ")}.`,
      };
    },
  }),

  set_reading_plan: op<"set_reading_plan">({
    description:
      "Who reads each item of a task: `one-reader`; `n-independent` (n readers each). With `correction`, a correction stage follows the readers (not for geometry or region tasks).",
    input: object(
      {
        task: id,
        plan: object(
          {
            kind: { enum: ["one-reader", "n-independent"] },
            n: int(1, 20),
          },
          ["kind"],
        ),
        correction: bool,
      },
      ["task", "plan"],
    ),
    run: (draft, input) => {
      const found = findTask(draft, input.task);
      if (!found) return refuse("/input/task", "unknown-ref", `No task "${input.task}".`);
      const [task] = found;
      const plan = input.plan as ReadingPlan & { n?: number };
      if (plan.kind === "n-independent" && plan.n === undefined) {
        return refuse("/input/plan/n", "required", "Say how many readers each item takes.");
      }
      // One encoding per plan (canonical-encodings.md); the rest of the workflow stays.
      delete task.readers;
      let said = "one reader per item";
      if (plan.kind === "n-independent") {
        task.readers = plan.n;
        said = `${plan.n} independent readers per item`;
      }
      if (input.correction !== undefined) {
        setOrDelete(task, "correction", input.correction || undefined);
        said += input.correction ? ", then a correction stage" : ", no correction stage";
      }
      return { summary: `Task "${task.id}": ${said}.` };
    },
  }),

  set_area: op<"set_area">({
    description:
      "Limit a drawn task (shapes or masks, on 2D images or slides) to an area of each image that a coordinator marks, or lift the limit (`limited: false`). For “only the region I mark must be annotated”. Uses the outline or box task `area` names, else the one that already draws an area on those images, else adds one, drawn by assigned people (the admins until someone is assigned): `name` and `label` are its names in the person's language, `shape` how it is drawn (outline by default). Annotators then see the area, the rest dimmed; an image waits until its area is drawn. Not on volumes, videos, ultrasound or meshes.",
    input: object(
      {
        task: id,
        limited: bool,
        area: id,
        name: str(),
        label: str(),
        shape: { enum: ["outline", "box"] },
      },
      ["task", "limited"],
    ),
    run: (draft, input, registry) => {
      const found = findTask(draft, input.task);
      if (!found) return refuse("/input/task", "unknown-ref", `No task "${input.task}".`);
      const [task] = found;
      if (!input.limited) {
        delete task.within;
        return { summary: `Task "${task.id}" is annotated on the whole image.` };
      }
      if (!takesArea(draft, task, registry)) {
        return refuse(
          "/input/task",
          "inapplicable",
          "Only tasks drawn on 2D images (at the asset level) or slides can be limited to an area.",
        );
      }
      const choices = areaChoices(draft, task);
      const area =
        input.area === undefined
          ? choices.find((choice) => limitedBy(draft, choice).length > 0)
          : choices.find((choice) => choice.id === input.area);
      if (input.area !== undefined && !area) {
        return refuse(
          "/input/area",
          "unknown-ref",
          `"${input.area}" is no outline or box task on the same images.`,
        );
      }
      if (area) {
        task.within = area.id;
        return { summary: `Task "${task.id}" is annotated only inside what "${area.id}" draws.` };
      }
      const made = addAreaTask(draft, task, {
        name: input.name ?? "Area to annotate",
        label: input.label ?? "Area",
        type: input.shape === "box" ? "ygg.geometry.box@1" : "ygg.geometry.polygon@1",
      });
      return {
        summary: `Added task ${shown(made.name)} ("${made.id}"), drawn by assigned people (the admins until someone is assigned); task "${task.id}" is annotated only inside it.`,
      };
    },
  }),

  set_show_if: op<"set_show_if">({
    description:
      "Show a task or form field only when a condition on other tasks' (or fields') answers holds (the manifest's show-if AST); null shows it always.",
    input: object({ ...holder, condition: orNull(condition) }, ["condition"]),
    run: (draft, input) => {
      const found = holderOf(draft, input);
      if (isOutcome(found)) return found;
      setOrDelete(found.item, "showIf", input.condition);
      return {
        summary:
          input.condition === null
            ? `${found.what} "${found.item.id}" is always shown.`
            : `${found.what} "${found.item.id}" is shown only when its condition holds.`,
      };
    },
  }),

  set_study_options: op<"set_study_options">({
    description:
      "Options of a study of the readers, for one task, off by default. `confidence`: each reader also says how sure they are of each answer (`name` is that question, `levels` its scale from least sure, both in the person's language; 1 to 5 without them). `knownAnswers`: an admin's answers are the reference readers are measured against, which they never see. `repeatPercent`: that share of the items comes back later, unannounced, for a second reading (null: none; a required task only).",
    input: object(
      {
        task: id,
        confidence: bool,
        name: str(),
        levels: list(str(), 2, 10),
        knownAnswers: bool,
        repeatPercent: orNull(int(1, 50)),
      },
      ["task"],
    ),
    run: (draft, input) => {
      const found = findTask(draft, input.task);
      if (!found) return refuse("/input/task", "unknown-ref", `No task "${input.task}".`);
      const [task, index] = found;
      if (task.confidenceOf !== undefined) {
        return refuse("/input/task", "inapplicable", "It is itself a confidence question.");
      }
      const said: string[] = [];
      const rating = draft.tasks.find((other) => other.confidenceOf === task.id);
      if (input.confidence === false && rating) {
        draft.tasks = draft.tasks.filter((other) => other !== rating);
        said.push("no confidence question");
      } else if (input.confidence && !rating) {
        const name =
          input.name ?? `Confidence: ${typeof task.name === "string" ? task.name : task.id}`;
        const levels = input.levels ?? ["1", "2", "3", "4", "5"];
        draft.tasks.splice(index + 1, 0, {
          id: freshId(
            `${task.id}-confidence`,
            draft.tasks.map((other) => other.id),
          ),
          name,
          type: "ygg.classification.ordinal@1",
          level: task.level,
          config: { scale: levels.map((level, at) => ({ id: String(at + 1), name: level })) },
          confidenceOf: task.id,
        });
        said.push("readers say how confident they are");
      }
      if (input.knownAnswers !== undefined) {
        setOrDelete(task, "knownAnswers", input.knownAnswers || undefined);
        said.push(input.knownAnswers ? "admins' answers are known answers" : "no known answers");
      }
      if (input.repeatPercent !== undefined) {
        if (input.repeatPercent === null) delete task.repeat;
        else {
          if (!repeatable(task)) {
            return refuse(
              "/input/repeatPercent",
              "inapplicable",
              "Only a required task that is always shown can be repeated, and nothing marked in time.",
            );
          }
          task.repeat = { ...task.repeat, percent: input.repeatPercent };
        }
        said.push(
          input.repeatPercent === null ? "no repeats" : `${input.repeatPercent}% read twice`,
        );
      }
      return { summary: `Task "${task.id}": ${said.join("; ") || "unchanged"}.` };
    },
  }),

  add_form_field: op<"add_form_field">({
    description:
      "Add a field to the clinical form, answered once per patient (demographics, history, lab values): a type with its items by name, as add_task.",
    input: object({ type: str(100), name: str(), required: bool, ...configInput }, [
      "type",
      "name",
    ]),
    run: (draft, input, registry) => {
      if (!registry.annotationType(input.type) && input.type.startsWith("ygg.")) {
        return refuse("/input/type", "unknown-plugin", `No annotation type ${input.type}.`);
      }
      draft.structure ??= {};
      draft.structure.clinicalForm ??= [];
      const fields = draft.structure.clinicalForm;
      const field: DraftField = {
        id: freshId(
          slugOf(input.name) || "field",
          fields.map((f) => f.id),
        ),
        name: input.name,
        type: input.type,
      };
      const config = configOf(input.type, input, registry);
      if (config) field.config = config;
      if (input.required) field.required = true;
      fields.push(field);
      return {
        summary: `Added clinical form field ${shown(field.name)} ("${field.id}", ${field.type}).`,
      };
    },
  }),

  update_form_field: op<"update_form_field">({
    description: "Rename a clinical form field, or make it required or optional. Its ID stays.",
    input: object({ field: id, name: str(), required: bool }, ["field"]),
    run: (draft, input) => {
      const field = form(draft).find((f) => f.id === input.field);
      if (!field) return refuse("/input/field", "unknown-ref", `No form field "${input.field}".`);
      const said: string[] = [];
      if (input.name !== undefined) {
        field.name = input.name;
        said.push(`renamed "${input.name}"`);
      }
      if (input.required !== undefined) {
        setOrDelete(field, "required", input.required || undefined);
        said.push(input.required ? "required" : "optional");
      }
      return { summary: `Form field "${field.id}": ${said.join("; ") || "unchanged"}.` };
    },
  }),

  remove_form_field: op<"remove_form_field">({
    description:
      "Remove a clinical form field. Refused while another field shows only on its answer.",
    input: object({ field: id }, ["field"]),
    run: (draft, input) => {
      const fields = form(draft);
      const index = fields.findIndex((f) => f.id === input.field);
      if (index === -1) {
        return refuse("/input/field", "unknown-ref", `No form field "${input.field}".`);
      }
      const dependents = conditionsNaming(fields, input.field).map((f) => f.id);
      if (dependents.length > 0) {
        return refuse(
          "/input/field",
          "in-use",
          `Fields ${quotedList(dependents)} depend on it: change them first.`,
        );
      }
      fields.splice(index, 1);
      return { summary: `Removed clinical form field "${input.field}".` };
    },
  }),

  set_timepoints: op<"set_timepoints">({
    description:
      "Set the timepoints studies are taken at, in order, by name: kept names keep their IDs. Refused while a required series names one it removes.",
    input: object({ names: list(str(), 0, 100) }, ["names"]),
    run: (draft, input) => {
      draft.structure ??= {};
      const before = draft.structure.timepoints ?? [];
      const next = namedList(before, input.names, "timepoint");
      const gone = before.filter((t) => !next.includes(t)).map((t) => t.id);
      const named = (draft.structure.requiredSeries ?? []).findIndex((s) =>
        (s.timepoints ?? []).some((t) => gone.includes(t)),
      );
      if (named !== -1) {
        return refuse(
          "/input/names",
          "in-use",
          `Required series ${named + 1} names a timepoint this removes: change it first.`,
        );
      }
      draft.structure.timepoints = next;
      return {
        summary:
          input.names.length === 0 ? "No timepoints." : `Timepoints: ${quotedList(input.names)}.`,
      };
    },
  }),

  set_required_series: op<"set_required_series">({
    description:
      "Set the series every study must contain: each of a modality entry, optionally of one of its sequences, optionally only at some timepoints (IDs).",
    input: object(
      {
        series: list(
          object({ modality: id, sequence: id, timepoints: list(id, 1, 100) }, ["modality"]),
          0,
          100,
        ),
      },
      ["series"],
    ),
    run: (draft, input) => {
      draft.structure ??= {};
      draft.structure.requiredSeries = input.series.map((series) => ({
        modality: series.modality,
        ...(series.sequence !== undefined && { sequence: series.sequence }),
        ...(series.timepoints !== undefined && { timepoints: [...series.timepoints] }),
      }));
      return {
        summary:
          input.series.length === 0
            ? "No required series."
            : `Required series: ${input.series
                .map(
                  (s) =>
                    `"${s.modality}"${s.sequence ? ` ${s.sequence}` : ""}${s.timepoints ? ` at ${s.timepoints.join(", ")}` : ""}`,
                )
                .join("; ")}.`,
      };
    },
  }),

  set_settings: op<"set_settings">({
    description:
      "Set project settings: submission (`auto` | `explicit`), retentionMonths, ethicsReference, pseudonymPattern, processLog (`off` | `aggregate` | `full`). null returns one to its default.",
    input: object({
      submission: orNull({ enum: ["auto", "explicit"] }),
      retentionMonths: orNull(int(1, 1200)),
      ethicsReference: orNull(str()),
      pseudonymPattern: orNull(str(64)),
      processLog: orNull({ enum: ["off", "aggregate", "full"] }),
    }),
    run: (draft, input) => {
      const manifest = draft as Draft & { settings?: Record<string, unknown> };
      const settings = { ...(manifest.settings ?? {}) };
      const said: string[] = [];
      for (const [key, value] of Object.entries(input)) {
        if (value === undefined) continue;
        // The defaults are left out, as the basics step does.
        const isDefault =
          value === null ||
          (key === "submission" && value === "auto") ||
          (key === "processLog" && value === "full");
        if (isDefault) delete settings[key];
        else settings[key] = value;
        said.push(`${key} ${isDefault ? "default" : JSON.stringify(value)}`);
      }
      if (Object.keys(settings).length > 0) manifest.settings = settings;
      else delete manifest.settings;
      return { summary: `Settings: ${said.join("; ") || "unchanged"}.` };
    },
  }),

  set_intro_guide: op<"set_intro_guide">({
    description:
      "Set the project's introduction, which every annotator reads first (null removes it).",
    input: object({ text: orNull(str(20000)) }, ["text"]),
    run: (draft, input) => {
      if (input.text === null) {
        if (draft.guides) delete draft.guides.intro;
      } else {
        draft.guides ??= {};
        draft.guides.intro = input.text;
      }
      return {
        summary: input.text === null ? "Removed the introduction." : "Set the introduction.",
      };
    },
  }),
};

// --- Running ------------------------------------------------------------------------------------

/** What is wrong with `value` against `schema`, at pointers under `/input`. */
export function checkInput(
  schema: InputSchema,
  value: unknown,
  path = "/input",
): OperationProblem[] {
  const problem = (detail: string): OperationProblem[] => [
    { where: "input", pointer: path, code: "input", detail },
  ];
  if ("anyOf" in schema) {
    return schema.anyOf.some((option) => checkInput(option, value, path).length === 0)
      ? []
      : problem("Not one of the accepted forms.");
  }
  if ("enum" in schema) {
    return schema.enum.includes(value as string)
      ? []
      : problem(`One of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}.`);
  }
  switch (schema.type) {
    case "null":
      return value === null ? [] : problem("Must be null.");
    case "boolean":
      return typeof value === "boolean" ? [] : problem("Must be true or false.");
    case "string":
      if (typeof value !== "string") return problem("Must be a string.");
      if (value.trim().length < (schema.minLength ?? 0)) return problem("Must not be empty.");
      if (value.length > (schema.maxLength ?? Number.POSITIVE_INFINITY)) {
        return problem(`At most ${schema.maxLength} characters.`);
      }
      return [];
    case "integer":
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return problem("Must be a number.");
      if (schema.type === "integer" && !Number.isInteger(value)) {
        return problem("Must be a whole number.");
      }
      if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) {
        return problem(`Must be between ${schema.minimum} and ${schema.maximum}.`);
      }
      return [];
    case "array":
      if (!Array.isArray(value)) return problem("Must be a list.");
      if (value.length < (schema.minItems ?? 0)) return problem(`At least ${schema.minItems}.`);
      if (value.length > (schema.maxItems ?? Infinity))
        return problem(`At most ${schema.maxItems}.`);
      return value.flatMap((item, index) => checkInput(schema.items, item, `${path}/${index}`));
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return problem("Must be an object.");
      }
      const record = value as Record<string, unknown>;
      const properties = schema.properties ?? {};
      return [
        ...(schema.required ?? [])
          .filter((key) => record[key] === undefined)
          .map(
            (key): OperationProblem => ({
              where: "input",
              pointer: `${path}/${key}`,
              code: "input",
              detail: "Required.",
            }),
          ),
        ...Object.entries(record).flatMap(([key, member]) => {
          const inner = properties[key];
          if (inner) return checkInput(inner, member, `${path}/${pointerOf([key]).slice(1)}`);
          return schema.additionalProperties
            ? []
            : [
                {
                  where: "input" as const,
                  pointer: `${path}/${key}`,
                  code: "input",
                  detail: "Not a member of this operation's input.",
                },
              ];
        }),
      ];
    }
  }
}

/** The draft text as a `Draft`, or undefined when it is not one the operations can walk. */
function readDraftText(text: string): Draft | undefined {
  const parsed = parseManifest(text);
  if (!parsed) return undefined;
  parsed.modalities ??= [];
  parsed.tasks ??= [];
  return normalisable(parsed) ? (parsed as unknown as Draft) : undefined;
}

const problemKey = (p: { pointer: string; code: string }) => `${p.pointer} ${p.code}`;

function draftProblems(text: string, context: OperationContext): DraftProblem[] {
  const version = (parseManifest(text)?.manifestVersion as number | undefined) ?? 1;
  const rules = context.rules ?? {
    latestVersion: version - 1,
    epoch: Number.MAX_SAFE_INTEGER,
  };
  return checkDraft(text, rules, context.registry, context.previous).filter(blocksPublishing);
}

const asOperationProblem = (p: DraftProblem): OperationProblem => ({
  where: "draft",
  pointer: p.pointer,
  code: p.code,
  detail: p.detail,
});

/** The blocking problems `next` has and `text` did not: why a change of the draft is refused. */
export function newProblems(
  text: string,
  next: string,
  context: OperationContext,
): readonly OperationProblem[] {
  const had = new Set(draftProblems(text, context).map(problemKey));
  return draftProblems(next, context)
    .filter((p) => !had.has(problemKey(p)))
    .map(asOperationProblem);
}

/**
 * Applies operation `name` with `input` to the draft `text`. Refused (the text unchanged, the
 * problems saying why) for invalid input, an operation that names what the draft lacks or would
 * leave references behind, or a result with a blocking problem the draft did not have.
 */
export function applyOperation<K extends OperationName>(
  text: string,
  name: K,
  input: unknown,
  context: OperationContext,
): OperationResult {
  const refused = (problems: OperationProblem[]): OperationResult => ({
    manifest: text,
    applied: false,
    problems,
    summary: "",
    diff: [],
    normalisations: [],
  });
  const operation = OPERATIONS[name] as Operation<K> | undefined;
  if (!operation) {
    return refused([
      { where: "input", pointer: "", code: "unknown-operation", detail: `No ${name}.` },
    ]);
  }
  const invalid = checkInput(operation.input, input);
  if (invalid.length > 0) return refused(invalid);
  const before = readDraftText(text);
  if (!before) {
    return refused([
      { where: "draft", pointer: "", code: "json", detail: "The draft is not a manifest." },
    ]);
  }
  const draft = structuredClone(before);
  const outcome = operation.run(draft, input as OperationInputs[K], context.registry);
  if ("refused" in outcome) return refused(outcome.refused);
  const { manifest, normalisations } = normalizeManifest(
    draft as unknown as Record<string, unknown>,
    { registry: context.registry, legacyProcessors: context.legacyProcessors ?? false },
  );
  // What the operation wrote must stand: a member the normaliser drops as inapplicable there
  // (a correction stage on a geometry task, …) is refused, not silently lost.
  const wrote = jsonDiff(before, draft)
    .filter((entry) => entry.op === "add" || entry.op === "replace")
    .map((entry) => entry.pointer);
  const lost = normalisations.filter(
    (n) =>
      n.code === "inapplicable-dropped" &&
      wrote.some((at) => n.pointer === at || n.pointer.startsWith(`${at}/`)),
  );
  if (lost.length > 0) {
    return refused(
      lost.map((n) => ({
        where: "draft",
        pointer: n.pointer,
        code: "inapplicable",
        detail: "This does not apply here (the manifest's rules leave it out).",
      })),
    );
  }
  const next = serialize(manifest);
  const added = newProblems(text, next, context);
  if (added.length > 0) return refused([...added]);
  const left = draftProblems(next, context);
  return {
    manifest: next,
    applied: true,
    problems: left.map(asOperationProblem),
    summary: outcome.summary,
    diff: jsonDiff(before, manifest),
    normalisations,
  };
}

/** The tools a model may call, from the operations' own descriptions and input schemas. */
export function operationTools(): {
  name: OperationName;
  description: string;
  input: InputSchema;
}[] {
  return (Object.keys(OPERATIONS) as OperationName[]).map((name) => ({
    name,
    description: OPERATIONS[name].description,
    input: OPERATIONS[name].input,
  }));
}

// --- Diff ---------------------------------------------------------------------------------------

const isHolder = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const idOf = (value: unknown): string | undefined =>
  isHolder(value) && typeof value.id === "string" ? value.id : undefined;

/**
 * The changes from `before` to `after`: members added, removed or replaced, and lists of items
 * with IDs matched by ID (an item removed, added, changed or the list reordered).
 */
export function jsonDiff(
  before: unknown,
  after: unknown,
  path: readonly (string | number)[] = [],
): DiffEntry[] {
  if (stable(before) === stable(after)) return [];
  const pointer = pointerOf(path);
  if (isHolder(before) && isHolder(after)) {
    return [
      ...Object.keys(before).flatMap((key): DiffEntry[] =>
        key in after
          ? jsonDiff(before[key], after[key], [...path, key])
          : [{ op: "remove", pointer: pointerOf([...path, key]), before: before[key] }],
      ),
      ...Object.keys(after)
        .filter((key) => !(key in before))
        .map(
          (key): DiffEntry => ({
            op: "add",
            pointer: pointerOf([...path, key]),
            after: after[key],
          }),
        ),
    ];
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const ids = (list: unknown[]) => list.map(idOf);
    const beforeIds = ids(before);
    const afterIds = ids(after);
    if ([...beforeIds, ...afterIds].every((itemId) => itemId !== undefined)) {
      const entries: DiffEntry[] = [];
      for (const [index, item] of before.entries()) {
        const at = afterIds.indexOf(beforeIds[index]);
        if (at === -1)
          entries.push({ op: "remove", pointer: pointerOf([...path, index]), before: item });
        else entries.push(...jsonDiff(item, after[at], [...path, index]));
      }
      for (const [index, item] of after.entries()) {
        if (!beforeIds.includes(afterIds[index])) {
          entries.push({ op: "add", pointer: pointerOf([...path, index]), after: item });
        }
      }
      const kept = beforeIds.filter((itemId) => afterIds.includes(itemId));
      const keptAfter = afterIds.filter((itemId) => beforeIds.includes(itemId));
      if (stable(kept) !== stable(keptAfter)) {
        entries.push({ op: "reorder", pointer, before: kept, after: keptAfter });
      }
      return entries;
    }
  }
  return [{ op: "replace", pointer, before, after }];
}
