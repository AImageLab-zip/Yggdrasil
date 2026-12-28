/**
 * What can be done at each stage of a project's set-up, as the rows the screen lists
 * (`StageList.tsx`): every modality plugin, every annotation type the chosen images take, the ways
 * to divide and check the reading, the installation's models. Derived from the draft, the plugin
 * registry and the conversation's own choices, never from a language model: a plugin that is
 * registered is listed by itself, with its card (`TypeCard`, plugin API 1.19.0) or, without one,
 * its name and description. What the chosen images do not take is left out.
 *
 * Each row says whether it is in the project, what of it is, and what pressing it does: typed
 * operations (`operations.ts`) or a choice outside the manifest (`Plan`), at once or after a short
 * form. The assistant reads the same rows (`DriverContext.rows`), so it can name only these.
 */
import type { AnnotationTypePlugin, PluginCard, PluginRegistry } from "@yggdrasil/plugin-api";
import { pluginRef } from "@yggdrasil/plugin-api/refs";
import { areaLevels } from "@yggdrasil/plugin-api/task-levels";
import type { ComponentType } from "react";
import type { IntlShape } from "react-intl";
import { modalityDescription, modalityName, pluginText, typeTitle } from "../../pluginText.ts";
import type { OfferedProcessor } from "../../processors/catalog.ts";
import { isDrawn, limitedBy, takesArea } from "../area.ts";
import { confidenceLevels } from "../confidence.ts";
import { type Draft, type DraftField, type DraftTask, readDraft, repeatable } from "../model.ts";
import { listKeyOf } from "../operations.ts";
import {
  type DecisionId,
  type FolderPlan,
  type Memory,
  NO_FOLDERS,
  type Plan,
  type ProposedOperation,
} from "./driver.ts";
import { chosenModels, connectionText, modelOffers, runsText } from "./models.ts";
import { formatValues } from "./say.ts";
import { changeableShapes, parseNames, planOperations, readTasks } from "./scripted.ts";
import {
  AreaDrawing,
  BatchFoldersDrawing,
  OneListDrawing,
  ReadByTwoDrawing,
  ReaderFoldersDrawing,
  ShowIfDrawing,
} from "./stageDrawings.tsx";
import { STAGE_TEXT, type StageText } from "./stageTexts.ts";

/** What pressing a row, sending its form or removing what it added does. */
export interface Act {
  readonly operations?: readonly ProposedOperation[];
  readonly plan?: Plan;
}

/** Something of a row that is in the project. */
export interface UsedItem {
  readonly id: string;
  readonly name: string;
  readonly remove?: Act;
  /** A drawn task that could be marked another way: its ID. */
  readonly reshape?: string;
}

/** What a form holds: every field's text by its key. */
export type FormValues = Readonly<Record<string, string>>;

export interface FormField {
  readonly key: string;
  readonly kind: "text" | "names" | "long" | "count" | "select";
  readonly label: string;
  readonly help?: string;
  readonly placeholder?: string;
  readonly initial?: string;
  readonly optional?: boolean;
  readonly min?: number;
  readonly max?: number;
  /** `select`: the choices, which may follow another field. */
  readonly options?: (
    values: FormValues,
  ) => readonly { readonly id: string; readonly label: string }[];
  /** Shown only while this holds. */
  readonly when?: (values: FormValues) => boolean;
}

export interface RowForm {
  readonly fields: readonly FormField[];
  /** It sets the whole of what is there (every sequence), rather than adding another. */
  readonly replaces?: true;
  /** What it does; undefined while something is missing. */
  readonly act: (values: FormValues) => Act | undefined;
}

/** One task a row turns something on or off for. */
export interface TaskToggle {
  readonly id: string;
  readonly name: string;
  readonly on: boolean;
  readonly toggle: Act;
}

/** "How it works". */
export interface RowCard {
  readonly how: string;
  readonly data?: string;
  readonly drawing?: ComponentType;
}

export interface StageRow {
  readonly id: string;
  readonly stage: DecisionId;
  readonly group: string;
  readonly label: string;
  /** A few words beside the name: what the images are. */
  readonly hint?: string;
  readonly on: boolean;
  /** Something to know before choosing it (a model nothing runs now). */
  readonly warning?: string;
  /** Its group shows closed, with how many it holds: it would need something more. */
  readonly folded?: boolean;
  /** One of its group at a time. */
  readonly single?: boolean;
  readonly used: readonly UsedItem[];
  /** Pressed while off: done at once. */
  readonly apply?: Act;
  /** Opened in place: to add it, or to add another. */
  readonly form?: RowForm;
  readonly tasks?: readonly TaskToggle[];
  /** Why there is nothing to press yet. */
  readonly note?: string;
  readonly card: RowCard | undefined;
}

export interface StageInput {
  readonly text: string;
  readonly registry: PluginRegistry;
  readonly memory: Memory;
  /** What the installation offers this project, as its catalog gives it. */
  readonly offered: readonly OfferedProcessor[];
  readonly intl: IntlShape;
  /** A published project: its folders and models are changed on their own pages. */
  readonly changing?: boolean;
}

const op = (name: ProposedOperation["name"], input: unknown): ProposedOperation => ({
  name,
  input,
});
const nameOf = (item: { readonly id: string; readonly name?: unknown }) =>
  typeof item.name === "string" && item.name !== "" ? item.name : item.id;

type Tell = (key: StageText, values?: Readonly<Record<string, string | number>>) => string;
const teller =
  (intl: IntlShape): Tell =>
  (key, values) =>
    formatValues(intl, STAGE_TEXT[key], values);

/** A plugin's own card in the interface's language; else its description and example. */
function cardOf(
  intl: IntlShape,
  card: PluginCard | undefined,
  description: string | undefined,
  example?: string,
): RowCard | undefined {
  if (card) {
    return {
      how: pluginText(intl, card.how.id, card.how.defaultMessage),
      ...(card.data && { data: pluginText(intl, card.data.id, card.data.defaultMessage) }),
      ...(card.drawing && { drawing: card.drawing }),
    };
  }
  if (!description) return undefined;
  return { how: description, ...(example && { data: example }) };
}

// --- Images -------------------------------------------------------------------------------------

/**
 * Image kinds that go with no others: a project of clinical forms has no images, so it is listed
 * apart, and only while it is what the project has or nothing is.
 */
const ALONE: ReadonlySet<string> = new Set(["ygg.forms"]);

/** The built-in kinds' cards, and the few words beside their names. */
const IMAGE_CARDS: Readonly<Record<string, readonly [StageText, StageText, StageText]>> = {
  "ygg.volume": ["image.volume.how", "image.volume.data", "image.volume.hint"],
  "ygg.image2d": ["image.image2d.how", "image.image2d.data", "image.image2d.hint"],
  "ygg.video": ["image.video.how", "image.video.data", "image.video.hint"],
  "ygg.slide": ["image.slide.how", "image.slide.data", "image.slide.hint"],
  "ygg.ultrasound": ["image.ultrasound.how", "image.ultrasound.data", "image.ultrasound.hint"],
  "ygg.mesh": ["image.mesh.how", "image.mesh.data", "image.mesh.hint"],
  "ygg.signal": ["image.signal.how", "image.signal.data", "image.signal.hint"],
  "ygg.forms": ["image.forms.how", "image.forms.data", "image.forms.hint"],
};

function imageRows({ text, registry, intl }: StageInput): StageRow[] {
  const tell = teller(intl);
  const draft = readDraft(text);
  const isAlone = (ref: string) => ALONE.has(ref.slice(0, ref.indexOf("@")));
  const alone = draft.modalities.some((entry) => isAlone(entry.plugin));
  const imaged = draft.modalities.some((entry) => !isAlone(entry.plugin));
  const rows: StageRow[] = [];
  for (const plugin of registry.modalities()) {
    const { descriptor } = plugin;
    const ref = pluginRef(descriptor);
    const apart = ALONE.has(descriptor.id);
    if (apart ? imaged : alone && !imaged) continue;
    const entries = draft.modalities.filter((entry) => entry.plugin === ref);
    const own = IMAGE_CARDS[descriptor.id];
    const description = modalityDescription(intl, plugin);
    const label = plugin.card?.title
      ? pluginText(intl, plugin.card.title.id, plugin.card.title.defaultMessage)
      : modalityName(intl, plugin);
    rows.push({
      id: ref,
      stage: "images",
      group: tell(apart ? "group.noImages" : "group.kinds"),
      label,
      ...(own && { hint: tell(own[2]) }),
      on: entries.length > 0,
      used: entries.map((entry) => ({
        id: entry.id,
        name: entry.name === undefined ? label : nameOf(entry),
        remove: { operations: [op("remove_modality", { modality: entry.id })] },
      })),
      apply: { operations: [op("add_modality", { plugin: ref })] },
      ...(!apart && {
        form: {
          fields: [
            {
              key: "name",
              kind: "text",
              label: tell("more.name"),
              placeholder: tell("more.placeholder"),
              help: tell("more.help"),
            },
          ],
          act: ({ name }) =>
            name?.trim()
              ? { operations: [op("add_modality", { plugin: ref, name: name.trim() })] }
              : undefined,
        },
      }),
      card: own
        ? { how: tell(own[0]), data: tell(own[1]) }
        : cardOf(intl, plugin.card, description),
    });
  }
  const also = tell("group.also");
  // Without images yet, what they could take is listed for the first kind that takes it.
  const sequenced = draft.modalities.filter(
    (entry) => registry.modality(entry.plugin)?.descriptor.supportsSequences,
  );
  for (const entry of sequenced) {
    const sequences = entry.sequences ?? [];
    const set = (names: readonly string[]) =>
      op("update_modality", { modality: entry.id, sequences: names });
    rows.push({
      id: sequenced.length > 1 ? `sequences:${entry.id}` : "sequences",
      stage: "images",
      group: also,
      label:
        sequenced.length > 1 ? tell("sequences.of", { name: nameOf(entry) }) : tell("sequences"),
      on: sequences.length > 0,
      used: listUsed(intl, sequences.map(nameOf), { operations: [set([])] }),
      form: namesForm(
        tell("sequences.names"),
        tell("sequences.placeholder"),
        tell("hint.labels"),
        sequences.map(nameOf),
        (names) => ({ operations: [set(names)] }),
      ),
      card: { how: tell("sequences.how"), data: tell("sequences.data") },
    });
  }
  const visits = draft.structure?.timepoints ?? [];
  rows.push({
    id: "visits",
    stage: "images",
    group: also,
    label: tell("visits"),
    on: visits.length > 0,
    used: listUsed(intl, visits.map(nameOf), { operations: [op("set_timepoints", { names: [] })] }),
    form: namesForm(
      tell("visits.names"),
      tell("visits.placeholder"),
      tell("hint.labels"),
      visits.map(nameOf),
      (names) => ({ operations: [op("set_timepoints", { names })] }),
    ),
    card: { how: tell("visits.how"), data: tell("visits.data") },
  });
  return rows;
}

/** A list set as a whole: one item that names it all. */
const listUsed = (intl: IntlShape, names: readonly string[], remove: Act): UsedItem[] =>
  names.length === 0 ? [] : [{ id: "all", name: intl.formatList(names, { type: "unit" }), remove }];

function namesForm(
  label: string,
  placeholder: string,
  help: string,
  initial: readonly string[],
  act: (names: string[]) => Act,
): RowForm {
  return {
    replaces: true,
    fields: [
      { key: "names", kind: "names", label, placeholder, help, initial: initial.join("\n") },
    ],
    act: ({ names = "" }) => {
      const parsed = parseNames(names);
      return parsed.length > 0 ? act(parsed) : undefined;
    },
  };
}

// --- What to mark -------------------------------------------------------------------------------

/** Names and examples for the built-in types' forms, where the type's own words are too general. */
const NAMED: Readonly<Record<string, { name?: StageText; example?: StageText }>> = {
  "ygg.segmentation.labelmap@1": { name: "name.outline", example: "example.outline" },
  "ygg.geometry.point@1": { name: "name.points", example: "example.points" },
  "ygg.geometry.box@1": { name: "name.marks", example: "example.labels" },
  "ygg.geometry.polygon@1": { name: "name.marks", example: "example.labels" },
  "ygg.temporal.phases@1": { name: "name.phases", example: "example.phases" },
  "ygg.temporal.interval@1": { name: "name.events", example: "example.moments" },
  "ygg.temporal.frame-tag@1": { name: "name.moments", example: "example.moments" },
  "ygg.signal.event@1": { name: "name.events", example: "example.events" },
  "ygg.signal.interval@1": { name: "name.events", example: "example.events" },
};

/** "name, system, code", one term a line. */
function parseTerms(text: string): { name: string; system: string; code: string }[] {
  return text.split("\n").flatMap((line) => {
    const parts = line.split(/[,;\t]/).map((part) => part.trim());
    const [code, system] = [parts.at(-1), parts.at(-2)];
    const name = parts.slice(0, -2).join(", ");
    return name && system && code ? [{ name, system, code }] : [];
  });
}

/**
 * The fields a new task or form field of `type` needs: its question, its answers, a unit. A type
 * whose name readers do not answer (labels on the image) takes `fallback` instead.
 */
function itemFields(type: string, tell: Tell, fallback?: string): FormField[] {
  const key = listKeyOf(type);
  const example = NAMED[type]?.example;
  const question = (label: StageText, placeholder?: StageText): FormField => ({
    key: "name",
    kind: "text",
    label: tell(label),
    ...(placeholder && { placeholder: tell(placeholder) }),
  });
  switch (key) {
    case "labels":
      return [
        {
          key: "names",
          kind: "names",
          label: tell("field.labels"),
          help: tell("hint.labels"),
          placeholder: tell(example ?? "example.labels"),
        },
        ...(fallback === undefined
          ? []
          : [{ ...question("field.name"), initial: fallback, optional: true }]),
      ];
    case "options":
    case "scale":
      return [
        question("field.question", "example.question"),
        {
          key: "names",
          kind: "names",
          label: tell(key === "scale" ? "field.levels" : "field.options"),
          help: tell("hint.labels"),
          placeholder: tell(key === "scale" ? "example.levels" : "example.options"),
        },
      ];
    case "terms":
      return [
        question("field.question"),
        { key: "names", kind: "long", label: tell("field.terms"), help: tell("field.termsHelp") },
      ];
    default:
      if (type === "ygg.value.number@1") {
        return [
          question("field.measure", "example.measure"),
          {
            key: "unit",
            kind: "text",
            label: tell("field.unit"),
            help: tell("field.unitHelp"),
            optional: true,
            max: 32,
          },
        ];
      }
      return [question(type.startsWith("ygg.attachment.") ? "field.file" : "field.question")];
  }
}

/** The members of `add_task` and `add_form_field` those fields fill; undefined: incomplete. */
function itemInput(
  type: string,
  values: FormValues,
  fallback?: string,
): Record<string, unknown> | undefined {
  const name = values.name?.trim().slice(0, 200) || fallback;
  if (!name) return undefined;
  const key = listKeyOf(type);
  if (key === "terms") {
    const terms = parseTerms(values.names ?? "");
    return terms.length > 0 ? { type, name, terms } : undefined;
  }
  if (key) {
    const items = parseNames(values.names ?? "");
    return items.length > 0 ? { type, name, items } : undefined;
  }
  const unit = values.unit?.trim();
  return { type, name, ...(type === "ygg.value.number@1" && unit && { unit }) };
}

function typeRow(
  type: AnnotationTypePlugin,
  draft: Draft,
  { registry, intl }: StageInput,
  reshapes: ReadonlySet<string>,
): StageRow | undefined {
  const tell = teller(intl);
  const ref = pluginRef(type);
  const entries = draft.modalities.filter(
    (entry) =>
      registry.modality(entry.plugin)?.descriptor.annotationTypes.includes(ref) ||
      type.modalities?.includes(entry.plugin),
  );
  // Before any images are chosen every type is there, to be read about.
  const early = entries.length === 0 && draft.modalities.length === 0;
  if (entries.length === 0 && !early && !type.levels.includes("patient")) return undefined;
  const { card } = type;
  const label = typeTitle(intl, type);
  const group = card?.group ?? (type.shape || type.labelmap ? "image" : "question");
  const named = NAMED[ref]?.name;
  const fallback = listKeyOf(ref) === "labels" ? (named ? tell(named) : label) : undefined;
  const tasks = draft.tasks.filter(
    (task) =>
      task.confidenceOf === undefined &&
      (task.type === ref || registry.annotationType(task.type)?.supersededBy === ref),
  );
  return {
    id: ref,
    stage: "marks",
    group: tell(`group.${group}`),
    label,
    on: tasks.length > 0,
    used: tasks.map((task) => ({
      id: task.id,
      name: nameOf(task),
      remove: { operations: [op("remove_task", { task: task.id })] },
      ...(reshapes.has(task.id) && { reshape: task.id }),
    })),
    ...(early && !type.levels.includes("patient")
      ? { note: tell("imagesFirst") }
      : {
          form: {
            fields: [
              ...(entries.length > 1
                ? [
                    {
                      key: "modality",
                      kind: "select" as const,
                      label: tell("field.where"),
                      initial: entries[0]?.id ?? "",
                      options: () =>
                        entries.map((entry) => {
                          const plugin = registry.modality(entry.plugin);
                          return {
                            id: entry.id,
                            label:
                              entry.name === undefined && plugin
                                ? modalityName(intl, plugin)
                                : nameOf(entry),
                          };
                        }),
                    },
                  ]
                : []),
              ...itemFields(ref, tell, fallback),
            ],
            act: (values) => {
              const input = itemInput(ref, values, fallback);
              const modality = entries.length > 1 ? values.modality : entries[0]?.id;
              return (
                input && {
                  operations: [op("add_task", { ...input, ...(modality && { modality }) })],
                }
              );
            },
          },
        }),
    card: cardOf(
      intl,
      card,
      type.description && pluginText(intl, type.helpIds?.description, type.description),
      type.example && pluginText(intl, type.helpIds?.example, type.example),
    ),
  };
}

const GROUP_ORDER = ["group.image", "group.measure", "group.question", "group.time"] as const;

/** The answers a show-if condition can wait for: a list's, a scale's, or yes and no. */
function answersOf(task: DraftTask, tell: Tell): { id: string; label: string }[] {
  if (task.type === "ygg.classification.boolean@1") {
    return [
      { id: "yes", label: tell("yes") },
      { id: "no", label: tell("no") },
    ];
  }
  const key = listKeyOf(task.type);
  if (
    !["ygg.classification.single@1", "ygg.classification.ordinal@1"].includes(task.type) ||
    !key
  ) {
    return [];
  }
  const items = task.config?.[key];
  return Array.isArray(items)
    ? (items as { id: string; name?: unknown }[]).map((item) => ({
        id: item.id,
        label: nameOf(item),
      }))
    : [];
}

function markRows(input: StageInput): StageRow[] {
  const { text, registry, intl } = input;
  const tell = teller(intl);
  const draft = readDraft(text);
  const reshapes = new Set(changeableShapes({ text, registry }).map(({ task }) => task.id));
  const types = registry
    .annotationTypes()
    .filter((type) => !type.supersededBy)
    .flatMap((type) => typeRow(type, draft, input, reshapes) ?? []);
  // Painting first, then what is drawn, then what is typed; otherwise as they are registered.
  const rank = (row: StageRow) => {
    const type = registry.annotationType(row.id);
    const drawn = type?.labelmap ? 0 : type?.shape ? 1 : 2;
    return GROUP_ORDER.findIndex((group) => tell(group) === row.group) * 3 + drawn;
  };
  const rows = types.toSorted((a, b) => rank(a) - rank(b));

  // The clinical form: any type a patient can be asked.
  const fields = draft.structure?.clinicalForm ?? [];
  const patientTypes = registry
    .annotationTypes()
    .filter((type) => type.levels.includes("patient") && !type.supersededBy);
  const typed = (values: FormValues) => values.type ?? "";
  // The number first: age, a lab value.
  const first = patientTypes.find((type) => type.id === "ygg.value.number") ?? patientTypes[0];
  rows.push({
    id: "patient-form",
    stage: "marks",
    group: tell("group.patient"),
    label: tell("patient"),
    on: fields.length > 0,
    used: fields.map((field) => ({
      id: field.id,
      name: nameOf(field),
      remove: { operations: [op("remove_form_field", { field: field.id })] },
    })),
    form: {
      fields: [
        {
          key: "name",
          kind: "text",
          label: tell("patient.name"),
          placeholder: tell("patient.placeholder"),
        },
        {
          key: "type",
          kind: "select",
          label: tell("patient.type"),
          initial: first ? pluginRef(first) : "",
          options: () =>
            patientTypes.map((type) => ({
              id: pluginRef(type),
              label: typeTitle(intl, type),
            })),
        },
        ...patientTypes.flatMap((type) =>
          itemFields(pluginRef(type), tell)
            .filter((field) => field.key !== "name")
            .map((field) => ({
              ...field,
              key: `${field.key}:${pluginRef(type)}`,
              when: (values: FormValues) => typed(values) === pluginRef(type),
            })),
        ),
      ],
      act: (values) => {
        const type = typed(values);
        const own = itemInput(type, {
          name: values.name ?? "",
          names: values[`names:${type}`] ?? "",
          unit: values[`unit:${type}`] ?? "",
        });
        return own && { operations: [op("add_form_field", own)] };
      },
    },
    card: { how: tell("patient.how"), data: tell("patient.data") },
  });
  return [...rows, ...howRows(input, draft, fields)];
}

/** How the tasks are done: written help, follow-ups, an area, what is required. */
function howRows(
  { registry, intl }: StageInput,
  draft: Draft,
  fields: readonly DraftField[],
): StageRow[] {
  const tell = teller(intl);
  const group = tell("group.how");
  const asked = draft.tasks.filter((task) => task.confidenceOf === undefined);
  const taskField = (tasks: readonly DraftTask[], label: StageText = "field.task"): FormField => ({
    key: "task",
    kind: "select",
    label: tell(label),
    initial: tasks[0]?.id ?? "",
    options: () => tasks.map((task) => ({ id: task.id, label: nameOf(task) })),
  });
  const guided = asked.filter((task) => draft.guides?.tasks?.[task.id] !== undefined);
  const rows: StageRow[] = [
    {
      id: "guidelines",
      stage: "marks",
      group,
      label: tell("guidelines"),
      on: guided.length > 0,
      used: guided.map((task) => ({
        id: task.id,
        name: nameOf(task),
        remove: { operations: [op("update_task", { task: task.id, guideline: null })] },
      })),
      ...(asked.length > 0
        ? {
            form: {
              fields: [
                taskField(asked),
                { key: "text", kind: "long", label: tell("guidelines.text"), max: 20000 },
              ],
              act: ({ task, text }) =>
                task && text?.trim()
                  ? { operations: [op("update_task", { task, guideline: text.trim() })] }
                  : undefined,
            },
          }
        : { note: tell("required.note") }),
      card: { how: tell("guidelines.how"), data: tell("guidelines.data") },
    },
    {
      id: "intro",
      stage: "marks",
      group,
      label: tell("intro"),
      on: draft.guides?.intro !== undefined,
      used:
        draft.guides?.intro === undefined
          ? []
          : [
              {
                id: "intro",
                name: tell("intro.text"),
                remove: { operations: [op("set_intro_guide", { text: null })] },
              },
            ],
      form: {
        replaces: true,
        fields: [
          {
            key: "text",
            kind: "long",
            label: tell("intro.text"),
            max: 20000,
            ...(typeof draft.guides?.intro === "string" && { initial: draft.guides.intro }),
          },
        ],
        act: ({ text }) =>
          text?.trim() ? { operations: [op("set_intro_guide", { text: text.trim() })] } : undefined,
      },
      card: { how: tell("intro.how") },
    },
  ];

  const answering = asked.filter((task) => answersOf(task, tell).length > 0);
  const followers = asked.filter((task) =>
    answering.some((other) => other.id !== task.id && other.level !== "region"),
  );
  const shown = [...asked, ...fields].filter((item) => item.showIf !== undefined);
  rows.push({
    id: "show-if",
    stage: "marks",
    group,
    label: tell("showIf"),
    on: shown.length > 0,
    used: shown.map((item) => ({
      id: item.id,
      name: nameOf(item),
      remove: {
        operations: [
          op("set_show_if", {
            ...(asked.some((task) => task === item) ? { task: item.id } : { field: item.id }),
            condition: null,
          }),
        ],
      },
    })),
    ...(followers.length > 0
      ? {
          form: {
            // The last task added is most often the one that follows from another.
            fields: [
              { ...taskField(followers, "showIf.task"), initial: followers.at(-1)?.id ?? "" },
              {
                key: "after",
                kind: "select",
                label: tell("showIf.after"),
                options: ({ task }) =>
                  answering
                    .filter((other) => other.id !== task && other.level !== "region")
                    .map((other) => ({ id: other.id, label: nameOf(other) })),
              },
              {
                key: "answer",
                kind: "select",
                label: tell("showIf.answer"),
                options: ({ after }) => {
                  const other = answering.find((task) => task.id === after);
                  return other ? answersOf(other, tell) : [];
                },
              },
            ],
            act: ({ task, after, answer }) => {
              const other = answering.find((candidate) => candidate.id === after);
              if (!task || !other || !answer) return undefined;
              const value =
                other.type === "ygg.classification.boolean@1" ? answer === "yes" : answer;
              return {
                operations: [
                  op("set_show_if", { task, condition: { op: "eq", ref: after, value } }),
                ],
              };
            },
          },
        }
      : { note: tell("showIf.note") }),
    card: { how: tell("showIf.how"), data: tell("showIf.data"), drawing: ShowIfDrawing },
  });

  const areas = draft.modalities.some(
    (entry) => areaLevels(registry.modality(entry.plugin)?.descriptor).length > 0,
  );
  if (areas) {
    const limitable = asked.filter(
      (task) =>
        isDrawn(task) && takesArea(draft, task, registry) && limitedBy(draft, task).length === 0,
    );
    rows.push(
      togglesRow(
        { id: "area", stage: "marks", group, label: tell("area") },
        limitable.map((task) => ({
          id: task.id,
          name: nameOf(task),
          on: task.within !== undefined,
          toggle: {
            operations: [
              op(
                "set_area",
                task.within === undefined
                  ? {
                      task: task.id,
                      limited: true,
                      name: tell("area.name"),
                      label: tell("area.label"),
                    }
                  : { task: task.id, limited: false },
              ),
            ],
          },
        })),
        tell("area.note"),
        { how: tell("area.how"), data: tell("area.data"), drawing: AreaDrawing },
      ),
    );
  }
  rows.push(
    togglesRow(
      { id: "required", stage: "marks", group, label: tell("required") },
      asked.map((task) => ({
        id: task.id,
        name: nameOf(task),
        on: task.required === true,
        toggle: {
          operations: [op("update_task", { task: task.id, required: task.required !== true })],
        },
      })),
      tell("required.note"),
      { how: tell("required.how") },
    ),
  );
  return rows;
}

/** A row that is on or off for each of `tasks`: at once when there is only one. */
function togglesRow(
  base: Pick<StageRow, "id" | "stage" | "group" | "label">,
  tasks: readonly TaskToggle[],
  note: string,
  card: RowCard,
): StageRow {
  const [only] = tasks;
  const on = tasks.some((task) => task.on);
  return {
    ...base,
    on,
    used: tasks.filter((task) => task.on).map(({ id, name }) => ({ id, name })),
    ...(tasks.length === 1 && only && { apply: only.toggle }),
    ...(tasks.length > 0 ? { tasks } : { note }),
    card,
  };
}

// --- Who reads ----------------------------------------------------------------------------------

/** The share of the items the "Hidden repeats" row reads twice, in per cent. */
const REPEATED = 10;

function readerRows({ text, intl, memory, changing }: StageInput): StageRow[] {
  const tell = teller(intl);
  const draft = readDraft(text);
  const read = readTasks(draft);
  const plan = memory.folders ?? NO_FOLDERS;
  const rows: StageRow[] = [];
  if (!changing) {
    const divide = tell("group.divide");
    const choose = (next: Partial<FolderPlan>): Act => ({
      plan: { folders: { ...plan, ...next } },
    });
    const count = (kind: "readers" | "batches"): RowForm => ({
      replaces: true,
      fields: [
        {
          key: "count",
          kind: "count",
          label: tell(`divide.${kind}.count`),
          help: tell("divide.help"),
          min: 1,
          max: 50,
          initial: String(plan.divide === kind ? plan.count : kind === "readers" ? 2 : 3),
        },
      ],
      act: (values) => {
        const folders = Number(values.count);
        return Number.isInteger(folders) && folders >= 1 && folders <= 50
          ? choose({ divide: kind, count: folders })
          : undefined;
      },
    });
    const folders = (kind: "readers" | "batches"): Pick<StageRow, "on" | "used" | "form"> => ({
      on: plan.divide === kind,
      used: plan.divide === kind ? [{ id: kind, name: String(plan.count) }] : [],
      form: count(kind),
    });
    rows.push(
      {
        id: "folders-readers",
        stage: "readers",
        group: divide,
        label: tell("divide.readers"),
        single: true,
        ...folders("readers"),
        card: {
          how: tell("divide.readers.how"),
          data: tell("divide.readers.data"),
          drawing: ReaderFoldersDrawing,
        },
      },
      {
        id: "folders-batches",
        stage: "readers",
        group: divide,
        label: tell("divide.batches"),
        single: true,
        ...folders("batches"),
        card: {
          how: tell("divide.batches.how"),
          data: tell("divide.batches.data"),
          drawing: BatchFoldersDrawing,
        },
      },
      {
        id: "open-list",
        stage: "readers",
        group: divide,
        label: tell("divide.none"),
        single: true,
        on: plan.divide === "none",
        used: [],
        apply: choose({ divide: "none", count: 1 }),
        card: {
          how: tell("divide.none.how"),
          data: tell("divide.none.data"),
          drawing: OneListDrawing,
        },
      },
    );
  }
  if (read.length > 0) {
    const counts = new Set(read.map((task) => task.readers ?? 1));
    const n = counts.size === 1 ? [...counts][0] : undefined;
    const each = tell(plan.divide === "none" ? "group.eachPatient" : "group.eachFolder");
    const readersOf = (count: number): Act => ({
      operations: planOperations(
        count === 1 ? { kind: "one-reader" } : { kind: "n-independent", n: count },
        text,
      ),
    });
    const base = { stage: "readers", group: each, single: true, used: [] } as const;
    rows.push(
      {
        ...base,
        id: "readers-one",
        label: tell("readers.one"),
        on: n === 1,
        apply: readersOf(1),
        card: { how: tell("readers.one.how"), data: tell("readers.one.data") },
      },
      {
        ...base,
        id: "readers-two",
        label: tell("readers.two"),
        on: n === 2,
        apply: readersOf(2),
        card: { how: tell("readers.two.how"), data: tell("readers.two.data") },
      },
      {
        ...base,
        id: "readers-more",
        label: tell("readers.more"),
        on: n !== undefined && n > 2,
        used: n !== undefined && n > 2 ? [{ id: "n", name: String(n) }] : [],
        form: {
          replaces: true,
          fields: [
            {
              key: "count",
              kind: "count",
              label: tell("readers.more.count"),
              ...(plan.divide !== "none" && { help: tell("readers.folderNote") }),
              min: 3,
              max: 20,
              initial: String(n !== undefined && n > 2 ? n : 3),
            },
          ],
          act: (values) => {
            const readers = Number(values.count);
            return Number.isInteger(readers) && readers >= 3 && readers <= 20
              ? readersOf(readers)
              : undefined;
          },
        },
        card: { how: tell("readers.more.how"), data: tell("readers.two.data") },
      },
    );
    if (!changing) {
      const twice = (on: boolean): Act => ({ plan: { folders: { ...plan, twice: on } } });
      rows.push({
        id: "twice",
        stage: "readers",
        group: each,
        label: tell("twice"),
        on: plan.twice,
        used: plan.twice ? [{ id: "twice", name: tell("twice"), remove: twice(false) }] : [],
        apply: twice(true),
        card: { how: tell("twice.how"), data: tell("twice.data"), drawing: ReadByTwoDrawing },
      });
    }
  }
  const correctable = read.filter((task) => !task.type.startsWith("ygg.geometry."));
  rows.push(
    togglesRow(
      {
        id: "correction",
        stage: "readers",
        group: tell("group.after"),
        label: tell("correction"),
      },
      correctable.map((task) => ({
        id: task.id,
        name: nameOf(task),
        on: task.correction === true,
        toggle: {
          operations: [
            op("set_reading_plan", {
              task: task.id,
              plan:
                (task.readers ?? 1) > 1
                  ? { kind: "n-independent", n: task.readers }
                  : { kind: "one-reader" },
              correction: task.correction !== true,
            }),
          ],
        },
      })),
      tell("correction.note"),
      { how: tell("correction.how"), data: tell("correction.data") },
    ),
    ...studyRows(draft, read, tell, intl),
  );
  return rows;
}

const CONFIDENCE_LEVELS = [1, 2, 3, 4, 5] as const;

/** Research options (spec §6): all off by default. */
function studyRows(
  draft: Draft,
  read: readonly DraftTask[],
  tell: Tell,
  intl: IntlShape,
): StageRow[] {
  const base = { stage: "readers", group: tell("group.studies") } as const;
  const rated = (task: DraftTask) => draft.tasks.some((other) => other.confidenceOf === task.id);
  const options = (input: Record<string, unknown>): Act => ({
    operations: [op("set_study_options", input)],
  });
  const repeated = read.filter((task) => repeatable({ ...task, required: true }));
  return [
    togglesRow(
      { ...base, id: "confidence", label: tell("confidence") },
      read.map((task) => ({
        id: task.id,
        name: nameOf(task),
        on: rated(task),
        toggle: options(
          rated(task)
            ? { task: task.id, confidence: false }
            : {
                task: task.id,
                confidence: true,
                name: tell("name.confidence", { task: nameOf(task) }),
                levels: CONFIDENCE_LEVELS.map((level) =>
                  // The settings editor's own words for the five levels.
                  formatValues(intl, confidenceLevels[level]),
                ),
              },
        ),
      })),
      tell("required.note"),
      { how: tell("confidence.how"), data: tell("confidence.data") },
    ),
    togglesRow(
      { ...base, id: "known-answers", label: tell("known") },
      read
        .filter((task) => limitedBy(draft, task).length === 0)
        .map((task) => ({
          id: task.id,
          name: nameOf(task),
          on: task.knownAnswers === true,
          toggle: options({ task: task.id, knownAnswers: task.knownAnswers !== true }),
        })),
      tell("required.note"),
      { how: tell("known.how"), data: tell("known.data") },
    ),
    ...(repeated.length > 0 || read.length === 0
      ? [
          togglesRow(
            { ...base, id: "repeats", label: tell("repeats") },
            repeated.map((task) => ({
              id: task.id,
              name: nameOf(task),
              on: task.repeat !== undefined,
              toggle:
                task.repeat !== undefined
                  ? options({ task: task.id, repeatPercent: null })
                  : {
                      operations: [
                        ...(task.required
                          ? []
                          : [op("update_task", { task: task.id, required: true })]),
                        op("set_study_options", { task: task.id, repeatPercent: REPEATED }),
                      ],
                    },
            })),
            tell("required.note"),
            { how: tell("repeats.how"), data: tell("repeats.data") },
          ),
        ]
      : []),
  ];
}

// --- Models -------------------------------------------------------------------------------------

/**
 * The installation's models: those that fit the draft's tasks, each connected to the ones it is
 * for; then, folded, those that only read these images, with what they would need.
 */
function modelRows({ intl, memory, offered, text, registry }: StageInput): StageRow[] {
  const tell = teller(intl);
  const chosen = chosenModels(memory);
  return modelOffers({ offered, text, memory, registry, intl }).map((model): StageRow => {
    const on = chosen.some(({ id }) => id === model.id);
    const without = chosen.filter(({ id }) => id !== model.id);
    const pick = (tasks?: readonly string[]): Plan => ({
      models: [
        ...without,
        {
          id: model.id,
          ...(tasks && tasks.length > 0 && tasks.length < model.tasks.length && { tasks }),
        },
      ],
    });
    const connection = connectionText(intl, model);
    const names = model.tasks.filter(({ id }) => model.bound.includes(id)).map(({ name }) => name);
    const add: Act = { ...(model.adds && { operations: model.adds }), plan: pick() };
    return {
      id: `model:${model.id}`,
      stage: "models",
      group: tell(model.fits ? "group.models" : "group.modelsApart"),
      ...(!model.fits && { folded: true }),
      label: model.name,
      hint: model.needs ?? runsText(intl, model),
      ...(!model.running && { warning: tell("model.notRunning") }),
      on,
      used: on
        ? [
            {
              id: model.id,
              name: names.length > 0 ? intl.formatList(names, { type: "unit" }) : model.name,
              remove: { plan: { models: without.length > 0 ? without : "none" } },
            },
          ]
        : [],
      ...((model.fits || model.adds) && { apply: add }),
      ...(on &&
        model.tasks.length > 1 && {
          tasks: model.tasks.map(({ id, name }) => {
            const bound = model.bound.includes(id);
            // One that runs by itself writes once: another task takes the place of the first.
            const next =
              model.runs !== "interactive"
                ? [id]
                : bound
                  ? model.bound.filter((other) => other !== id)
                  : [...model.bound, id];
            return { id, name, on: bound, toggle: { plan: pick(next) } };
          }),
        }),
      ...(model.needs && { note: model.needs }),
      card: {
        how: model.description ?? connection ?? model.needs ?? "",
        ...(model.description &&
          (connection ?? model.needs) && { data: connection ?? model.needs }),
      },
    };
  });
}

// --- All of them --------------------------------------------------------------------------------

/** The rows of one stage; none for Details, whose parts are the page's own (`Privacy.tsx`). */
export function stageRows(stage: DecisionId, input: StageInput): StageRow[] {
  switch (stage) {
    case "images":
      return imageRows(input);
    case "marks":
      return markRows(input);
    case "readers":
      return readerRows(input);
    case "models":
      return input.changing ? [] : modelRows(input);
    case "privacy":
      return [];
  }
}

const LISTED = ["images", "marks", "readers", "models"] as const;

/** Every row of every stage, in order. */
export const allRows = (input: StageInput): StageRow[] =>
  LISTED.flatMap((stage) => stageRows(stage, input));

/** The rows under their groups, in the order they are listed. */
export function groupedRows(
  rows: readonly StageRow[],
): { name: string; folded: boolean; rows: StageRow[] }[] {
  const groups: { name: string; folded: boolean; rows: StageRow[] }[] = [];
  for (const row of rows) {
    const group = groups.find((candidate) => candidate.name === row.group);
    if (group) group.rows.push(row);
    else groups.push({ name: row.group, folded: row.folded === true, rows: [row] });
  }
  return groups;
}

/**
 * What the project does not use, stage by stage, for the review: every row that is off, but the
 * alternatives of a choice that was made (one reader, one kind of folder).
 */
export function unusedRows(input: StageInput): { stage: DecisionId; rows: StageRow[] }[] {
  return LISTED.flatMap((stage) => {
    const all = stageRows(stage, input);
    const folders = all.some((row) => row.on && row.id.startsWith("folders-"));
    const rows = all.filter(
      (row) =>
        !row.on &&
        (!row.single || (row.id.startsWith("folders-") && !folders)) &&
        !row.folded &&
        // The images are what the study is about: the other kinds are not missing from it.
        !(stage === "images" && row.id.includes("@")),
    );
    return rows.length > 0 ? [{ stage, rows }] : [];
  });
}
