/**
 * A change of the published project in plain words, one line each, in the interface's language:
 * the panel, the log, the review and the assistant read the same sentence.
 */
import type { PluginRegistry, TextLookup } from "@yggdrasil/plugin-api";
import type { Name } from "@yggdrasil/specs";
import { defineMessages, type IntlShape } from "react-intl";
import { modalityName } from "../../pluginText.ts";
import type { DraftChange } from "../changes.ts";
import type { DraftTask } from "../model.ts";
import { settingText } from "../ReviewStep.tsx";
import { planOfTask } from "./engine.ts";
import { taskWhat } from "./examples.ts";
import { planWords } from "./operationText.ts";
import { formatValues } from "./say.ts";

const m = defineMessages({
  modalityAdded: {
    id: "guided.changed.modalityAdded",
    defaultMessage: "Added the images “{name}”",
  },
  modalityRemoved: {
    id: "guided.changed.modalityRemoved",
    defaultMessage: "Removed the images “{name}”",
  },
  modalityChanged: {
    id: "guided.changed.modalityChanged",
    defaultMessage: "Changed the settings of the images “{name}”",
  },
  renamed: { id: "guided.changed.renamed", defaultMessage: "Renamed “{before}” to “{name}”" },
  taskAdded: { id: "guided.changed.taskAdded", defaultMessage: "Added the task “{name}”: {what}" },
  taskRemoved: { id: "guided.changed.taskRemoved", defaultMessage: "Removed the task “{name}”" },
  taskType: {
    id: "guided.changed.taskType",
    defaultMessage: "“{name}” is now marked another way: {what}",
  },
  fieldAdded: {
    id: "guided.changed.fieldAdded",
    defaultMessage: "Added “{name}” to the patient form",
  },
  fieldRemoved: {
    id: "guided.changed.fieldRemoved",
    defaultMessage: "Removed “{name}” from the patient form",
  },
  fieldType: {
    id: "guided.changed.fieldType",
    defaultMessage: "“{name}” in the patient form is now answered another way: {what}",
  },
  required: {
    id: "guided.changed.required",
    defaultMessage: "“{name}” is now {required, select, yes {required} other {optional}}",
  },
  guideline: {
    id: "guided.changed.guideline",
    defaultMessage:
      "{text, select, added {Added a guideline to “{name}”} removed {Removed the guideline of “{name}”} other {Changed the guideline of “{name}”}}",
  },
  plan: { id: "guided.changed.plan", defaultMessage: "Reading of “{name}”: {plan}" },
  planCorrection: {
    id: "guided.changed.planCorrection",
    defaultMessage: "Reading of “{name}”: {plan}, then a correction stage",
  },
  area: {
    id: "guided.changed.area",
    defaultMessage:
      "“{name}” is now annotated {limited, select, yes {only inside an area marked on each image} other {on the whole image}}",
  },
  order: {
    id: "guided.changed.order",
    defaultMessage: "Changed the order inside “{name}”",
  },
  changed: { id: "guided.changed.changed", defaultMessage: "Changed other settings of “{name}”" },
  itemAdded: { id: "guided.changed.itemAdded", defaultMessage: "Added “{item}” to “{name}”" },
  itemRemoved: {
    id: "guided.changed.itemRemoved",
    defaultMessage: "Removed “{item}” from “{name}”",
  },
  itemRenamed: {
    id: "guided.changed.itemRenamed",
    defaultMessage: "Renamed “{before}” to “{item}” in “{name}”",
  },
  itemChanged: {
    id: "guided.changed.itemChanged",
    defaultMessage: "Changed “{item}” in “{name}”",
  },
  timepoints: {
    id: "guided.changed.timepoints",
    defaultMessage: "Changed the timepoints: {names}",
  },
  noTimepoints: { id: "guided.changed.noTimepoints", defaultMessage: "Removed the timepoints" },
  requiredSeries: {
    id: "guided.changed.requiredSeries",
    defaultMessage: "Changed the images every study must have",
  },
  intro: { id: "guided.changed.intro", defaultMessage: "Changed the introduction readers see" },
  processors: { id: "guided.changed.processors", defaultMessage: "Changed the models" },
  modalityOrder: {
    id: "guided.changed.modalityOrder",
    defaultMessage: "Changed the order of the images",
  },
  taskOrder: { id: "guided.changed.taskOrder", defaultMessage: "Changed the order of the tasks" },
  fieldOrder: {
    id: "guided.changed.fieldOrder",
    defaultMessage: "Changed the order of the patient form",
  },
});

type Item = Readonly<Record<string, unknown>> | undefined;

/** `change` in words. `text` reads a name (encrypted ones as a placeholder). */
export function changeText(
  change: DraftChange,
  registry: PluginRegistry,
  intl: IntlShape,
  text: TextLookup,
): string {
  const named = (item: Item, id: string) =>
    (item?.name === undefined ? "" : text(item.name as Name)) || id;
  const what = (item: Item) => taskWhat(item as unknown as DraftTask, registry, intl);
  switch (change.kind) {
    case "setting":
      return settingText(intl, { key: change.id, before: change.before, after: change.after });
    case "part": {
      if (change.what !== "timepoints") return formatValues(intl, m[change.what]);
      const names = (Array.isArray(change.after) ? change.after : []).map((item) =>
        named(item, item.id),
      );
      return names.length > 0
        ? formatValues(intl, m.timepoints, {
            names: intl.formatList(names, { type: "conjunction" }),
          })
        : formatValues(intl, m.noTimepoints);
    }
    case "modality": {
      const item = change.after ?? change.before;
      const plugin = registry.modality(String(item?.plugin));
      const kind = plugin ? modalityName(intl, plugin) : change.id;
      const name = named(item, kind);
      switch (change.what) {
        case "added":
          return formatValues(intl, m.modalityAdded, { name });
        case "removed":
          return formatValues(intl, m.modalityRemoved, { name });
        case "renamed":
          return formatValues(intl, m.renamed, { before: named(change.before, kind), name });
        default:
          return formatValues(intl, m.modalityChanged, { name });
      }
    }
    case "item": {
      const name = named(change.of, change.id);
      const item = named(change.after ?? change.before, change.item);
      switch (change.what) {
        case "added":
          return formatValues(intl, m.itemAdded, { item, name });
        case "removed":
          return formatValues(intl, m.itemRemoved, { item, name });
        case "renamed": {
          const before = named(change.before, change.item);
          return formatValues(intl, m.itemRenamed, { before, item, name });
        }
        default:
          return formatValues(intl, m.itemChanged, { item, name });
      }
    }
    case "holder": {
      const { after, before } = change;
      const field = change.holder === "field";
      const name = named(after ?? before, change.id);
      switch (change.what) {
        case "added":
          return field
            ? formatValues(intl, m.fieldAdded, { name })
            : formatValues(intl, m.taskAdded, { name, what: what(after) });
        case "removed":
          return formatValues(intl, field ? m.fieldRemoved : m.taskRemoved, { name });
        case "renamed":
          return formatValues(intl, m.renamed, { before: named(before, change.id), name });
        case "type":
          return formatValues(intl, field ? m.fieldType : m.taskType, { name, what: what(after) });
        case "required":
          return formatValues(intl, m.required, {
            name,
            required: after?.required === true ? "yes" : "no",
          });
        case "guideline":
          return formatValues(intl, m.guideline, { name, text: change.text ?? "changed" });
        case "plan": {
          const plan = planWords(planOfTask(after as unknown as DraftTask), intl);
          const corrected = after?.correction === true;
          return formatValues(intl, corrected ? m.planCorrection : m.plan, { name, plan });
        }
        case "area":
          return formatValues(intl, m.area, {
            name,
            limited: after?.within === undefined ? "no" : "yes",
          });
        case "order":
          return formatValues(intl, m.order, { name });
        default:
          return formatValues(intl, m.changed, { name });
      }
    }
  }
}
