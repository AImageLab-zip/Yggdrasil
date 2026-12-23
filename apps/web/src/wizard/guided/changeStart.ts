/**
 * What the first screen of changing a published project shows: what each decision holds now, and
 * two or three requests made from this project's own tasks and labels.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import { defineMessages, type IntlShape } from "react-intl";
import { modalityName } from "../../pluginText.ts";
import { type Draft, type DraftField, readDraft } from "../model.ts";
import { listKeyOf } from "../operations.ts";
import type { RequestExample } from "./Composer.tsx";
import type { DecisionFacts } from "./Decisions.tsx";
import { planOfTask } from "./engine.ts";
import { planWords } from "./operationText.ts";
import { formatValues } from "./say.ts";

const m = defineMessages({
  images: {
    id: "guided.fact.images",
    defaultMessage: "{count, plural, one {# type} other {# types}}",
  },
  tasks: {
    id: "guided.fact.tasks",
    defaultMessage: "{count, plural, one {# task} other {# tasks}}",
  },
  fields: {
    id: "guided.fact.fields",
    defaultMessage: "{count, plural, one {# form field} other {# form fields}}",
  },
  varies: { id: "guided.fact.varies", defaultMessage: "by task" },
  endToEnd: { id: "guided.fact.endToEnd", defaultMessage: "end-to-end encrypted" },
  open: { id: "guided.fact.open", defaultMessage: "server-managed keys" },
  add: {
    id: "guided.request.add",
    defaultMessage:
      "{list, select, labels {Add a label to “{name}”} scale {Add a level to “{name}”} other {Add an answer to “{name}”}}",
  },
  rename: { id: "guided.request.rename", defaultMessage: "Rename “{item}” in “{name}” to" },
  renameTask: { id: "guided.request.renameTask", defaultMessage: "Rename the task “{name}” to" },
  twoReaders: {
    id: "guided.request.twoReaders",
    defaultMessage: "Have two readers read “{name}”, independently",
  },
  oneReader: {
    id: "guided.request.oneReader",
    defaultMessage: "Have one reader per item for “{name}”",
  },
  newTask: { id: "guided.request.newTask", defaultMessage: "Add a task: readers also" },
});

/** What each decision holds in the project, in a few words. */
export function projectFacts(
  draft: Draft,
  open: boolean,
  registry: PluginRegistry,
  intl: IntlShape,
): DecisionFacts {
  const images = draft.modalities.map((entry) => {
    const plugin = registry.modality(entry.plugin);
    if (typeof entry.name === "string") return entry.name;
    return plugin ? modalityName(intl, plugin) : entry.plugin;
  });
  const fields = draft.structure?.clinicalForm?.length ?? 0;
  const read = draft.tasks.filter((task) => task.level !== "region");
  const plans = new Set(read.map((task) => planWords(planOfTask(task), intl)));
  const [plan] = plans;
  return {
    // One line in the strip: two names at most, else how many.
    ...(images.length > 0 && {
      images:
        images.length <= 2
          ? images.join(", ")
          : formatValues(intl, m.images, { count: images.length }),
    }),
    marks:
      draft.tasks.length > 0 || fields === 0
        ? formatValues(intl, m.tasks, { count: draft.tasks.length })
        : formatValues(intl, m.fields, { count: fields }),
    ...(plan && { readers: plans.size === 1 ? plan : formatValues(intl, m.varies) }),
    privacy: formatValues(intl, open ? m.open : m.endToEnd),
  };
}

const itemsOf = (item: DraftField) => {
  const list = listKeyOf(item.type);
  const items = list && item.config?.[list];
  return {
    list,
    items: Array.isArray(items) ? (items as { name?: unknown }[]) : [],
  };
};

/**
 * Up to three requests this project could take, from its own names: an item to add, one to
 * rename, and who reads. Those that need a name from the person end where they type it.
 */
export function requestExamples(text: string, intl: IntlShape): RequestExample[] {
  const draft = readDraft(text);
  const named = draft.tasks.filter((task) => typeof task.name === "string" && task.name !== "");
  const examples: RequestExample[] = [];
  const toFinish = (label: string) => examples.push({ label: `${label}…`, text: `${label} ` });
  const listed = named.filter(
    (task) => itemsOf(task).items.length > 0 && listKeyOf(task.type) !== "terms",
  );
  const [first] = listed;
  const second = listed[1] ?? first;
  if (first) {
    const label = formatValues(intl, m.add, {
      list: itemsOf(first).list ?? "",
      name: String(first.name),
    });
    examples.push({ label: `${label}…`, text: `${label}: ` });
  }
  const item = second && itemsOf(second).items.find(({ name }) => typeof name === "string");
  if (second && item) {
    toFinish(formatValues(intl, m.rename, { item: String(item.name), name: String(second.name) }));
  } else if (named[0]) toFinish(formatValues(intl, m.renameTask, { name: String(named[0].name) }));
  const read = named.find((task) => task.level !== "region");
  if (read) {
    const alone = planOfTask(read).kind === "one-reader";
    const label = formatValues(intl, alone ? m.twoReaders : m.oneReader, {
      name: String(read.name),
    });
    examples.push({ label, text: label });
  }
  if (examples.length === 0) toFinish(formatValues(intl, m.newTask));
  return examples;
}
