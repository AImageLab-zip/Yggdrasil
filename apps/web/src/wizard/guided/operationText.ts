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
import { readDraft } from "../model.ts";
import type { OperationProblem, ReadingPlan } from "../operations.ts";
import { describeLocation, describeProblem } from "../ProblemList.tsx";
import type { ProposedOperation } from "./driver.ts";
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
  everyone: { id: "guided.op.everyone", defaultMessage: "every reader reads every item" },
  overlap: {
    id: "guided.op.overlap",
    defaultMessage: "{percent}% of the items read twice, the rest once",
  },
  bySite: {
    id: "guided.op.bySite",
    defaultMessage: "{n, plural, one {# reader} other {# readers}} per item, from its own site",
  },
  appliesTo: { id: "guided.op.appliesTo", defaultMessage: "For {tasks}." },
  retention: {
    id: "guided.op.retention",
    defaultMessage: "Keep the data {months, plural, one {# month} other {# months}}",
  },
  retentionOff: { id: "guided.op.retentionOff", defaultMessage: "No retention period" },
  ethics: { id: "guided.op.ethics", defaultMessage: "Ethics approval reference {reference}" },
  ethicsOff: { id: "guided.op.ethicsOff", defaultMessage: "No ethics approval reference" },
  settings: { id: "guided.op.settings", defaultMessage: "Settings: {list}" },
  removeModality: { id: "guided.op.removeModality", defaultMessage: "Remove the images {name}" },
  removeTask: { id: "guided.op.removeTask", defaultMessage: "Remove the task “{name}”" },
  items: { id: "guided.op.items", defaultMessage: "Add {names} to “{task}”" },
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
    case "everyone":
      return formatValues(intl, m.everyone);
    case "overlap":
      return formatValues(intl, m.overlap, { percent: plan.percent });
    case "by-site":
      return formatValues(intl, m.bySite, { n: plan.n });
  }
}

/** A card's words: its title and, under it, one line of detail. */
export interface ProposalText {
  readonly title: string;
  readonly detail?: string;
}

/**
 * The words for `operations`, with the draft they apply to (`text`: before them while pending,
 * after them once applied, for the names they refer to). Undefined for operations not worded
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
  const taskName = (id: string) => nameOf(draft.tasks.find((task) => task.id === id)?.name, id);
  const list = (items: readonly string[]) => intl.formatList(items, { type: "conjunction" });
  const input = first.input as Record<string, unknown>;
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
    case "update_task": {
      const task = draft.tasks.find((candidate) => candidate.id === input.task);
      if (!task || typeof input.type !== "string") return undefined;
      return {
        title: formatValues(intl, m.shape, {
          name: nameOf(task.name, task.id),
          what: taskWhat({ ...task, type: input.type }, registry, intl),
        }),
      };
    }
    case "set_reading_plan": {
      const tasks = operations.map(
        (op) => `“${taskName(String((op.input as { task: string }).task))}”`,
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
    case "remove_modality": {
      const entry = draft.modalities.find((candidate) => candidate.id === input.modality);
      const plugin = entry && registry.modality(entry.plugin);
      return {
        title: formatValues(intl, m.removeModality, {
          name: nameOf(entry?.name, plugin ? modalityName(intl, plugin) : String(input.modality)),
        }),
      };
    }
    case "remove_task":
      return { title: formatValues(intl, m.removeTask, { name: taskName(String(input.task)) }) };
    case "add_items":
      return {
        title: formatValues(intl, m.items, {
          names: list(Array.isArray(input.items) ? (input.items as string[]) : []),
          task: taskName(String(input.task ?? input.field)),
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
      default:
        return formatValues(intl, m.refusedInput);
    }
  });
}
