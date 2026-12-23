/**
 * Example projects: the starter templates (`specs/templates/`), each shown with its real name and
 * one line on what it sets up. Choosing one puts it in the draft through the normaliser
 * (`enterDraft`), as the full editor's Template menu does, and the log shows its parts as changes
 * already accepted.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import { defineMessages, type IntlShape } from "react-intl";
import { modalityName } from "../../pluginText.ts";
import { type Draft, type DraftTask, readDraft } from "../model.ts";
import { enterDraft, type NormaliseContext } from "../normalize.ts";
import { STARTER_TEMPLATES, type StarterTemplate } from "../templates.ts";
import type { Memory } from "./driver.ts";
import { formatValues } from "./say.ts";
import { readingSet } from "./scripted.ts";

const m = defineMessages({
  outline: {
    id: "guided.example.outline",
    defaultMessage: "paint {count, plural, one {# structure} other {# structures}}",
  },
  boxes: { id: "guided.example.boxes", defaultMessage: "draw boxes" },
  points: { id: "guided.example.points", defaultMessage: "mark points" },
  outlines: { id: "guided.example.outlines", defaultMessage: "trace outlines" },
  shapes: { id: "guided.example.shapes", defaultMessage: "draw shapes" },
  classify: { id: "guided.example.classify", defaultMessage: "classify" },
  many: { id: "guided.example.many", defaultMessage: "tick findings" },
  yesNo: { id: "guided.example.yesNo", defaultMessage: "answer yes or no" },
  grade: { id: "guided.example.grade", defaultMessage: "grade" },
  measure: { id: "guided.example.measure", defaultMessage: "measure" },
  note: { id: "guided.example.note", defaultMessage: "notes" },
  phases: {
    id: "guided.example.phases",
    defaultMessage: "split into {count, plural, one {# phase} other {# phases}}",
  },
  moments: { id: "guided.example.moments", defaultMessage: "tag moments" },
  other: { id: "guided.example.other", defaultMessage: "{type}" },
  line: { id: "guided.example.line", defaultMessage: "{images}: {tasks}" },
  noImages: { id: "guided.example.noImages", defaultMessage: "No images" },
  form: {
    id: "guided.example.form",
    defaultMessage: "a patient form of {count, plural, one {# field} other {# fields}}",
  },
  partImages: { id: "guided.example.partImages", defaultMessage: "Images: {name}" },
  partSequences: {
    id: "guided.example.partSequences",
    defaultMessage: "Images: {name}, {count, plural, one {# sequence} other {# sequences}}",
  },
  partTask: { id: "guided.example.partTask", defaultMessage: "Task “{name}”: {what}" },
  partForm: {
    id: "guided.example.partForm",
    defaultMessage: "Patient form: {fields}",
  },
  partTimepoints: { id: "guided.example.partTimepoints", defaultMessage: "Timepoints: {names}" },
  partReaders: {
    id: "guided.example.partReaders",
    defaultMessage: "Reading: {count, plural, one {# reader} other {# readers}} per item",
  },
});

/** The examples, in the templates' order. */
export const EXAMPLES: readonly StarterTemplate[] = STARTER_TEMPLATES;

const typeBase = (type: string) => type.slice(0, type.indexOf("@"));
const count = (task: DraftTask, key: string) => {
  const list = task.config?.[key];
  return Array.isArray(list) ? list.length : 0;
};

/** What one task asks of readers, in a few words. */
export function taskWhat(task: DraftTask, registry: PluginRegistry, intl: IntlShape): string {
  const base = typeBase(task.type);
  switch (base) {
    case "ygg.segmentation.labelmap":
      return formatValues(intl, m.outline, { count: count(task, "labels") });
    case "ygg.geometry.box":
      return formatValues(intl, m.boxes);
    case "ygg.geometry.point":
      return formatValues(intl, m.points);
    case "ygg.geometry.polygon":
      return formatValues(intl, m.outlines);
    case "ygg.classification.single":
      return formatValues(intl, m.classify);
    case "ygg.classification.multi":
      return formatValues(intl, m.many);
    case "ygg.classification.boolean":
      return formatValues(intl, m.yesNo);
    case "ygg.classification.ordinal":
      return formatValues(intl, m.grade);
    case "ygg.value.number":
      return formatValues(intl, m.measure);
    case "ygg.value.text":
      return formatValues(intl, m.note);
    case "ygg.temporal.phases":
      return formatValues(intl, m.phases, { count: count(task, "labels") });
    case "ygg.temporal.frame-tag":
      return formatValues(intl, m.moments);
    default:
      if (base.startsWith("ygg.geometry.")) return formatValues(intl, m.shapes);
      return formatValues(intl, m.other, {
        type: (registry.annotationType(task.type)?.name ?? task.type).toLocaleLowerCase(
          intl.locale,
        ),
      });
  }
}

const nameOf = (name: unknown, fallback: string) => (typeof name === "string" ? name : fallback);

function imagesOf(draft: Draft, registry: PluginRegistry, intl: IntlShape): string {
  const imaged = draft.modalities.filter((entry) => !entry.plugin.startsWith("ygg.forms@"));
  if (imaged.length === 0) return formatValues(intl, m.noImages);
  return intl.formatList(
    imaged.map((entry) => {
      const plugin = registry.modality(entry.plugin);
      return nameOf(entry.name, plugin ? modalityName(intl, plugin) : entry.plugin);
    }),
    { type: "conjunction" },
  );
}

/** One line on what an example sets up: its images, then what readers do. */
export function exampleLine(text: string, registry: PluginRegistry, intl: IntlShape): string {
  const draft = readDraft(text);
  const seen = new Set<string>();
  const tasks: string[] = [];
  for (const task of draft.tasks) {
    const what = taskWhat(task, registry, intl);
    if (!seen.has(what)) tasks.push(what);
    seen.add(what);
  }
  const fields = draft.structure?.clinicalForm?.length ?? 0;
  if (fields > 0) tasks.push(formatValues(intl, m.form, { count: fields }));
  return formatValues(intl, m.line, {
    images: imagesOf(draft, registry, intl),
    tasks: intl.formatList(tasks, { type: "conjunction" }),
  });
}

/** The parts an example put in the draft, one line each, for its accepted card. */
export function exampleParts(text: string, registry: PluginRegistry, intl: IntlShape): string[] {
  const draft = readDraft(text);
  const parts: string[] = [];
  for (const entry of draft.modalities) {
    const plugin = registry.modality(entry.plugin);
    const kind = plugin ? modalityName(intl, plugin) : entry.plugin;
    const name = entry.name === undefined ? kind : `${nameOf(entry.name, entry.id)} (${kind})`;
    const sequences = entry.sequences?.length ?? 0;
    parts.push(
      sequences > 0
        ? formatValues(intl, m.partSequences, { name, count: sequences })
        : formatValues(intl, m.partImages, { name }),
    );
  }
  for (const task of draft.tasks) {
    parts.push(
      formatValues(intl, m.partTask, {
        name: nameOf(task.name, task.id),
        what: taskWhat(task, registry, intl),
      }),
    );
  }
  const fields = draft.structure?.clinicalForm ?? [];
  if (fields.length > 0) {
    parts.push(
      formatValues(intl, m.partForm, {
        fields: intl.formatList(
          fields.map((field) => nameOf(field.name, field.id)),
          { type: "conjunction" },
        ),
      }),
    );
  }
  const timepoints = draft.structure?.timepoints ?? [];
  if (timepoints.length > 0) {
    parts.push(
      formatValues(intl, m.partTimepoints, {
        names: intl.formatList(
          timepoints.map((t) => nameOf(t.name, t.id)),
          { type: "conjunction" },
        ),
      }),
    );
  }
  const readers = Math.max(0, ...draft.tasks.map((task) => task.readers ?? 0));
  if (readers > 1) parts.push(formatValues(intl, m.partReaders, { count: readers }));
  return parts;
}

/**
 * An example applied to the draft: the template normalised as any outside draft is, and what the
 * conversation then knows (its tasks are complete; how items are read, when the template says).
 */
export function applyExample(
  template: StarterTemplate,
  context: NormaliseContext,
  memory: Memory,
): { text: string; memory: Memory } {
  const { text } = enterDraft(template.text, context);
  return {
    text,
    memory: { ...memory, marksDone: true, ...(readingSet(text) && { readersDone: true }) },
  };
}
