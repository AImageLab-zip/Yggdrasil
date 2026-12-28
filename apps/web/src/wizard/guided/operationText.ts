/**
 * A proposal's operations in plain words for its card, in the interface's language: what will be
 * added or changed, named as the person named it. The operations' own English summaries
 * (`OperationResult.summary`) stay the fallback for operations this file does not word, and what a
 * model reads. Refusals come from the operation's problems.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import { defineMessages, type IntlShape } from "react-intl";
import { modalityDescription, modalityName } from "../../pluginText.ts";
import type { DraftProblem } from "../check.ts";
import { type DraftField, readDraft } from "../model.ts";
import { listKeyOf, type OperationProblem, type ReadingPlan } from "../operations.ts";
import { describeLocation, describeProblem } from "../ProblemList.tsx";
import type { FolderPlan, Plan, ProposedOperation } from "./driver.ts";
import { taskWhat } from "./examples.ts";
import { formatValues } from "./say.ts";

const m = defineMessages({
  images: { id: "guided.op.images", defaultMessage: "Images: {kind}" },
  imagesNamed: { id: "guided.op.imagesNamed", defaultMessage: "Images: {name} ({kind})" },
  task: { id: "guided.op.task", defaultMessage: "Task “{name}”: {what}" },
  shape: { id: "guided.op.shape", defaultMessage: "Task “{name}”, now: {what}" },
  plan: { id: "guided.op.plan", defaultMessage: "Reading: {plan}" },
  correction: {
    id: "guided.op.correction",
    defaultMessage: "Add a correction stage to {tasks}",
  },
  one: { id: "guided.op.one", defaultMessage: "one reader per item" },
  n: {
    id: "guided.op.n",
    defaultMessage: "{n, plural, one {# reader} other {# readers}} per item, independently",
  },
  appliesTo: { id: "guided.op.appliesTo", defaultMessage: "For {tasks}." },
  folderReaders: {
    id: "guided.op.folderReaders",
    defaultMessage:
      "{count, plural, one {A folder for one reader} other {A folder for each of # readers}}",
  },
  folderBatches: {
    id: "guided.op.folderBatches",
    defaultMessage: "{count, plural, one {# folder} other {# folders}}, by batch",
  },
  folderNone: { id: "guided.op.folderNone", defaultMessage: "One open list" },
  folderTwice: { id: "guided.op.folderTwice", defaultMessage: "a small folder read by two" },
  folderDetail: {
    id: "guided.op.folderDetail",
    defaultMessage: "Made empty with the project.",
  },
  models: { id: "guided.op.models", defaultMessage: "Models: {names}" },
  modelGone: { id: "guided.op.modelGone", defaultMessage: "a model no longer offered" },
  modelsNone: { id: "guided.op.modelsNone", defaultMessage: "No models" },
  confidence: {
    id: "guided.op.confidence",
    defaultMessage: "“{task}”: readers also say how sure they are",
  },
  confidenceOff: {
    id: "guided.op.confidenceOff",
    defaultMessage: "“{task}”: no question on how sure readers are",
  },
  known: { id: "guided.op.known", defaultMessage: "“{task}”: admins’ answers are known answers" },
  knownOff: { id: "guided.op.knownOff", defaultMessage: "“{task}”: no known answers" },
  repeats: {
    id: "guided.op.repeats",
    defaultMessage: "“{task}”: {percent}% of the items come back for a second reading",
  },
  repeatsOff: { id: "guided.op.repeatsOff", defaultMessage: "“{task}”: no hidden repeats" },
  sequences: { id: "guided.op.sequences", defaultMessage: "Sequences of “{name}”: {names}" },
  sequencesOff: { id: "guided.op.sequencesOff", defaultMessage: "No sequences of “{name}”" },
  retention: {
    id: "guided.op.retention",
    defaultMessage: "Keep the data {months, plural, one {# month} other {# months}}",
  },
  retentionOff: { id: "guided.op.retentionOff", defaultMessage: "No retention period" },
  ethics: { id: "guided.op.ethics", defaultMessage: "Ethics approval reference {reference}" },
  ethicsOff: { id: "guided.op.ethicsOff", defaultMessage: "No ethics approval reference" },
  settings: { id: "guided.op.settings", defaultMessage: "Settings: {list}" },
  area: {
    id: "guided.op.area",
    defaultMessage: "“{task}”: only inside an area marked on each image",
  },
  areaDetail: {
    id: "guided.op.areaDetail",
    defaultMessage: "You mark it, or the people you assign. An image waits until it has one.",
  },
  areaOff: { id: "guided.op.areaOff", defaultMessage: "“{task}”: on the whole image" },
  removeModality: { id: "guided.op.removeModality", defaultMessage: "Remove the images {name}" },
  removeTask: { id: "guided.op.removeTask", defaultMessage: "Remove the task “{name}”" },
  items: { id: "guided.op.items", defaultMessage: "Add {names} to “{task}”" },
  removeItems: { id: "guided.op.removeItems", defaultMessage: "Remove {names} from “{task}”" },
  orderItems: { id: "guided.op.orderItems", defaultMessage: "Put “{task}” in this order: {names}" },
  renameItem: {
    id: "guided.op.renameItem",
    defaultMessage: "Rename “{before}” to “{name}” in “{task}”",
  },
  rename: { id: "guided.op.rename", defaultMessage: "Rename “{before}” to “{name}”" },
  require: {
    id: "guided.op.require",
    defaultMessage: "Make “{name}” {required, select, yes {required} other {optional}}",
  },
  guideline: { id: "guided.op.guideline", defaultMessage: "Write the guideline of “{name}”" },
  guidelineOff: {
    id: "guided.op.guidelineOff",
    defaultMessage: "Remove the guideline of “{name}”",
  },
  addField: { id: "guided.op.addField", defaultMessage: "Add “{name}” to the patient form" },
  removeField: {
    id: "guided.op.removeField",
    defaultMessage: "Remove “{name}” from the patient form",
  },
  imagesSettings: {
    id: "guided.op.imagesSettings",
    defaultMessage: "Change the settings of the images “{name}”",
  },
  showIf: {
    id: "guided.op.showIf",
    defaultMessage: "Show “{name}” only after certain answers",
  },
  showAlways: { id: "guided.op.showAlways", defaultMessage: "Always show “{name}”" },
  timepoints: { id: "guided.op.timepoints", defaultMessage: "Timepoints: {names}" },
  timepointsOff: { id: "guided.op.timepointsOff", defaultMessage: "Remove the timepoints" },
  requiredSeries: {
    id: "guided.op.requiredSeries",
    defaultMessage: "Set the images every study must have",
  },
  intro: { id: "guided.op.intro", defaultMessage: "Write the introduction readers see" },
  introOff: { id: "guided.op.introOff", defaultMessage: "Remove the introduction readers see" },
  refusedInUse: {
    id: "guided.op.refusedInUse",
    defaultMessage: "Something else in the draft uses it. Change that first.",
  },
  refusedGone: {
    id: "guided.op.refusedGone",
    defaultMessage: "It is no longer in the draft.",
  },
  refusedModality: {
    id: "guided.op.refusedModality",
    defaultMessage: "Say which images it is for: none of them offers it, or several do.",
  },
  refusedInput: {
    id: "guided.op.refusedInput",
    defaultMessage: "The answer could not be used.",
  },
  refusedInapplicable: {
    id: "guided.op.refusedInapplicable",
    defaultMessage: "This does not apply here.",
  },
});

const nameOf = (name: unknown, fallback: string) =>
  typeof name === "string" && name !== "" ? name : fallback;

/** A reading plan in a few words. */
export function planWords(plan: ReadingPlan, intl: IntlShape): string {
  switch (plan.kind) {
    case "one-reader":
      return formatValues(intl, m.one);
    case "n-independent":
      return formatValues(intl, m.n, { n: plan.n });
  }
}

/** How the work is divided, in a few words. */
export function folderWords({ divide, count, twice }: FolderPlan, intl: IntlShape): string {
  const said = [
    ...(divide === "readers" ? [formatValues(intl, m.folderReaders, { count })] : []),
    ...(divide === "batches" ? [formatValues(intl, m.folderBatches, { count })] : []),
    ...(divide === "none" ? [formatValues(intl, m.folderNone)] : []),
    ...(twice ? [formatValues(intl, m.folderTwice)] : []),
  ];
  return intl.formatList(said, { type: "conjunction" });
}

/** A model in the log's words: its name, and what connecting it does. */
export interface ModelWords {
  readonly name: string;
  readonly connects?: string | undefined;
}

/** What a proposal chooses outside the manifest, in words. */
export function planText(
  plan: Plan,
  models: ReadonlyMap<string, ModelWords>,
  intl: IntlShape,
): ProposalText | undefined {
  if (plan.folders) {
    return {
      title: folderWords(plan.folders, intl),
      ...((plan.folders.divide !== "none" || plan.folders.twice) && {
        detail: formatValues(intl, m.folderDetail),
      }),
    };
  }
  if (plan.models === undefined) return undefined;
  if (plan.models === "none") return { title: formatValues(intl, m.modelsNone) };
  const last = plan.models.at(-1);
  const connects = last && models.get(last.id)?.connects;
  return {
    title: formatValues(intl, m.models, {
      names: intl.formatList(
        plan.models.map(({ id }) => models.get(id)?.name ?? formatValues(intl, m.modelGone)),
        { type: "conjunction" },
      ),
    }),
    ...(connects && { detail: connects }),
  };
}

/** A card's words: its title and, under it, one line of detail. */
export interface ProposalText {
  readonly title: string;
  readonly detail?: string;
}

/**
 * The words for `operations`, with the draft they apply to (`text`, for the names they refer to). Undefined for operations not worded
 * here: the card then shows the operations' own summaries.
 */
export function proposalText(
  operations: readonly ProposedOperation[],
  text: string,
  registry: PluginRegistry,
  intl: IntlShape,
): ProposalText | undefined {
  const [first] = operations;
  if (!first) return undefined;
  const draft = readDraft(text);
  /** The task or form field with this ID, for its name. */
  const holders: readonly DraftField[] = [...draft.tasks, ...(draft.structure?.clinicalForm ?? [])];
  const holderName = (id: string) => nameOf(holders.find((item) => item.id === id)?.name, id);
  const imagesName = (id: string) => {
    const entry = draft.modalities.find((candidate) => candidate.id === id);
    const plugin = entry && registry.modality(entry.plugin);
    return nameOf(entry?.name, plugin ? modalityName(intl, plugin) : id);
  };
  /** What it does to the guideline of `name`, then the guideline's own words, to read first. */
  const guidelineWords = (guideline: unknown, name: string) => {
    if (guideline === undefined) return [];
    if (guideline === null) return [formatValues(intl, m.guidelineOff, { name })];
    return [formatValues(intl, m.guideline, { name }), String(guideline)];
  };
  const lines = ([title, ...rest]: readonly string[]) =>
    title === undefined
      ? undefined
      : { title, ...(rest.length > 0 && { detail: rest.join(". ") }) };
  const list = (items: readonly string[]) => intl.formatList(items, { type: "conjunction" });
  const input = first.input as Record<string, unknown>;
  /** The option, level or label with this ID in the task or field the operation names. */
  const itemName = (id: string) => {
    const holder = holders.find((item) => item.id === (input.task ?? input.field));
    const key = holder && listKeyOf(holder.type);
    const items = key && holder.config?.[key];
    const item = Array.isArray(items)
      ? (items as { id: string; name?: unknown }[]).find((candidate) => candidate.id === id)
      : undefined;
    return nameOf(item?.name, id);
  };
  switch (first.name) {
    case "add_modality": {
      const plugin = registry.modality(String(input.plugin));
      const kind = plugin ? modalityName(intl, plugin) : String(input.plugin);
      const description = plugin && modalityDescription(intl, plugin);
      return {
        title:
          typeof input.name === "string"
            ? formatValues(intl, m.imagesNamed, { name: input.name, kind })
            : formatValues(intl, m.images, { kind }),
        ...(description && { detail: description }),
      };
    }
    case "add_task": {
      const items = Array.isArray(input.items) ? (input.items as string[]) : [];
      const task = {
        id: "",
        name: String(input.name),
        type: String(input.type),
        level: "series" as const,
        config: { labels: items, options: items, scale: items },
      };
      return {
        title: formatValues(intl, m.task, {
          name: String(input.name),
          what: taskWhat(task, registry, intl),
        }),
        ...(items.length > 0 && { detail: list(items) }),
        ...(typeof input.unit === "string" && { detail: input.unit }),
      };
    }
    case "update_task":
    case "update_form_field": {
      const id = String(input.task ?? input.field);
      const task = draft.tasks.find((candidate) => candidate.id === input.task);
      const before = holderName(id);
      // Several at once read as one line: the first leads, the rest under it.
      const said = [
        ...(typeof input.name === "string"
          ? [formatValues(intl, m.rename, { before, name: input.name })]
          : []),
        ...(task && typeof input.type === "string"
          ? [
              formatValues(intl, m.shape, {
                name: before,
                what: taskWhat({ ...task, type: input.type }, registry, intl),
              }),
            ]
          : []),
        ...(typeof input.required === "boolean"
          ? [
              formatValues(intl, m.require, {
                name: before,
                required: input.required ? "yes" : "no",
              }),
            ]
          : []),
        ...guidelineWords(input.guideline, before),
      ];
      return lines(said);
    }
    case "update_item": {
      const task = holderName(String(input.task ?? input.field));
      const before = itemName(String(input.item));
      return lines([
        ...(typeof input.name === "string"
          ? [formatValues(intl, m.renameItem, { before, name: input.name, task })]
          : []),
        ...guidelineWords(input.guideline, before),
      ]);
    }
    case "remove_items":
    case "reorder_items": {
      const ids = (first.name === "remove_items" ? input.items : input.order) as string[];
      return {
        title: formatValues(intl, first.name === "remove_items" ? m.removeItems : m.orderItems, {
          names: list(ids.map(itemName)),
          task: holderName(String(input.task ?? input.field)),
        }),
      };
    }
    case "set_area": {
      const task = holderName(String(input.task));
      return input.limited === true
        ? { title: formatValues(intl, m.area, { task }), detail: formatValues(intl, m.areaDetail) }
        : { title: formatValues(intl, m.areaOff, { task }) };
    }
    case "add_form_field": {
      const items = Array.isArray(input.items) ? (input.items as string[]) : [];
      return {
        title: formatValues(intl, m.addField, { name: String(input.name) }),
        ...(items.length > 0 && { detail: list(items) }),
      };
    }
    case "remove_form_field":
      return {
        title: formatValues(intl, m.removeField, { name: holderName(String(input.field)) }),
      };
    case "set_show_if": {
      const name = holderName(String(input.task ?? input.field));
      return {
        title: formatValues(intl, input.condition === null ? m.showAlways : m.showIf, { name }),
      };
    }
    case "set_study_options": {
      const task = holderName(String(input.task));
      const option = (on: boolean, yes: keyof typeof m, no: keyof typeof m) =>
        formatValues(intl, m[on ? yes : no], { task });
      return lines([
        ...(typeof input.confidence === "boolean"
          ? [option(input.confidence, "confidence", "confidenceOff")]
          : []),
        ...(typeof input.knownAnswers === "boolean"
          ? [option(input.knownAnswers, "known", "knownOff")]
          : []),
        ...(typeof input.repeatPercent === "number"
          ? [formatValues(intl, m.repeats, { task, percent: input.repeatPercent })]
          : []),
        ...(input.repeatPercent === null ? [formatValues(intl, m.repeatsOff, { task })] : []),
      ]);
    }
    case "set_timepoints": {
      const names = Array.isArray(input.names) ? (input.names as string[]) : [];
      return {
        title:
          names.length > 0
            ? formatValues(intl, m.timepoints, { names: list(names) })
            : formatValues(intl, m.timepointsOff),
      };
    }
    case "set_required_series":
      return { title: formatValues(intl, m.requiredSeries) };
    case "set_intro_guide":
      return input.text === null
        ? { title: formatValues(intl, m.introOff) }
        : { title: formatValues(intl, m.intro), detail: String(input.text) };
    case "update_modality": {
      const before = imagesName(String(input.modality));
      if (Array.isArray(input.sequences) && input.name === undefined) {
        const names = input.sequences as string[];
        return {
          title:
            names.length > 0
              ? formatValues(intl, m.sequences, { name: before, names: list(names) })
              : formatValues(intl, m.sequencesOff, { name: before }),
        };
      }
      return {
        title:
          typeof input.name === "string"
            ? formatValues(intl, m.rename, { before, name: input.name })
            : formatValues(intl, m.imagesSettings, { name: before }),
      };
    }
    case "set_reading_plan": {
      const tasks = operations.map(
        (op) => `“${holderName(String((op.input as { task: string }).task))}”`,
      );
      const plan = input.plan as ReadingPlan;
      if (input.correction === true) {
        return { title: formatValues(intl, m.correction, { tasks: list(tasks) }) };
      }
      return {
        title: formatValues(intl, m.plan, { plan: planWords(plan, intl) }),
        detail: formatValues(intl, m.appliesTo, { tasks: list(tasks) }),
      };
    }
    case "set_settings": {
      const said: string[] = [];
      if (input.retentionMonths !== undefined) {
        said.push(
          input.retentionMonths === null
            ? formatValues(intl, m.retentionOff)
            : formatValues(intl, m.retention, { months: Number(input.retentionMonths) }),
        );
      }
      if (input.ethicsReference !== undefined) {
        said.push(
          input.ethicsReference === null
            ? formatValues(intl, m.ethicsOff)
            : formatValues(intl, m.ethics, { reference: String(input.ethicsReference) }),
        );
      }
      return said.length > 0
        ? { title: formatValues(intl, m.settings, { list: list(said) }) }
        : undefined;
    }
    case "remove_modality":
      return {
        title: formatValues(intl, m.removeModality, { name: imagesName(String(input.modality)) }),
      };
    case "remove_task":
      return { title: formatValues(intl, m.removeTask, { name: holderName(String(input.task)) }) };
    case "add_items":
      return {
        title: formatValues(intl, m.items, {
          names: list(Array.isArray(input.items) ? (input.items as string[]) : []),
          task: holderName(String(input.task ?? input.field)),
        }),
      };
    default:
      return undefined;
  }
}

/** Why an operation was refused, in words: one line per problem. */
export function refusalText(problems: readonly OperationProblem[], intl: IntlShape): string[] {
  return problems.map((problem) => {
    if (problem.where === "draft") {
      const draftProblem: DraftProblem = {
        pointer: problem.pointer,
        code: problem.code,
        source: problem.code === "inapplicable" ? "schema" : "rule",
        detail: problem.detail,
      };
      if (problem.code === "inapplicable") return formatValues(intl, m.refusedInapplicable);
      return `${describeLocation(intl, problem.pointer)}: ${describeProblem(intl, draftProblem)}`;
    }
    switch (problem.code) {
      case "in-use":
        return formatValues(intl, m.refusedInUse);
      case "unknown-ref":
        return formatValues(intl, m.refusedGone);
      case "modality":
        return formatValues(intl, m.refusedModality);
      case "inapplicable":
        return formatValues(intl, m.refusedInapplicable);
      default:
        return formatValues(intl, m.refusedInput);
    }
  });
}
