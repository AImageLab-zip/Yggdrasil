/**
 * The project in plain sentences, made deterministically from the draft: what readers see, what
 * they do on it, how each item is read, the clinical form, timepoints, retention and ethics.
 * "Review and create" shows them; an assistant reads the same sentences later, so they say only
 * what the manifest says.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import { defineMessages, type IntlShape } from "react-intl";
import { modalityName } from "../../pluginText.ts";
import { limitedBy } from "../area.ts";
import type { Draft, DraftField, DraftModality, DraftTask } from "../model.ts";
import { formatValues } from "./say.ts";

const m = defineMessages({
  images: { id: "guided.describe.images", defaultMessage: "Readers see {list}." },
  imageEntry: { id: "guided.describe.imageEntry", defaultMessage: "{name} ({kind})" },
  imageSequences: {
    id: "guided.describe.imageSequences",
    defaultMessage: "{name} ({kind}) with the sequences {sequences}",
  },
  formsOnly: {
    id: "guided.describe.formsOnly",
    defaultMessage: "The project has no images: readers fill in forms.",
  },
  noImages: { id: "guided.describe.noImages", defaultMessage: "No images chosen yet." },
  noTasks: { id: "guided.describe.noTasks", defaultMessage: "Readers have nothing to do yet." },
  outline: {
    id: "guided.describe.outline",
    defaultMessage: "Readers paint {labels}{on, select, yes { on {modality}} other {}}.",
  },
  boxes: {
    id: "guided.describe.boxes",
    defaultMessage:
      "Readers draw boxes around {labels}{on, select, yes { on {modality}} other {}}.",
  },
  outlines: {
    id: "guided.describe.outlines",
    defaultMessage:
      "Readers trace outlines around {labels}{on, select, yes { on {modality}} other {}}.",
  },
  area: {
    id: "guided.describe.area",
    defaultMessage:
      "“{task}” marks the part of each image to annotate: {limited} only inside it, once it is drawn.",
  },
  points: {
    id: "guided.describe.points",
    defaultMessage: "Readers mark the points {labels}{on, select, yes { on {modality}} other {}}.",
  },
  shapes: {
    id: "guided.describe.shapes",
    defaultMessage: "Readers draw {labels} as {type}{on, select, yes { on {modality}} other {}}.",
  },
  choose: {
    id: "guided.describe.choose",
    defaultMessage: "Readers answer “{task}” {per}, choosing one of {options}.",
  },
  chooseMany: {
    id: "guided.describe.chooseMany",
    defaultMessage: "Readers answer “{task}” {per}, choosing any of {options}.",
  },
  yesNo: {
    id: "guided.describe.yesNo",
    defaultMessage: "Readers answer “{task}” {per} with yes or no.",
  },
  grade: {
    id: "guided.describe.grade",
    defaultMessage: "Readers grade “{task}” {per}, from {lowest} to {highest}.",
  },
  measure: { id: "guided.describe.measure", defaultMessage: "Readers measure “{task}” {per}." },
  measureUnit: {
    id: "guided.describe.measureUnit",
    defaultMessage: "Readers measure “{task}” {per}, in {unit}.",
  },
  note: {
    id: "guided.describe.note",
    defaultMessage: "Readers write “{task}” {per} as free text.",
  },
  phases: {
    id: "guided.describe.phases",
    defaultMessage: "Readers split each video into phases: {labels}.",
  },
  moments: { id: "guided.describe.moments", defaultMessage: "Readers tag frames as {labels}." },
  intervals: { id: "guided.describe.intervals", defaultMessage: "Readers mark spans of {labels}." },
  events: {
    id: "guided.describe.events",
    defaultMessage: "Readers mark {labels} on the signal.",
  },
  other: { id: "guided.describe.other", defaultMessage: "Readers do “{task}” ({type}) {per}." },
  perPatient: { id: "guided.describe.perPatient", defaultMessage: "for each patient" },
  perStudy: { id: "guided.describe.perStudy", defaultMessage: "for each study" },
  perSeries: { id: "guided.describe.perSeries", defaultMessage: "for each series" },
  perImage: { id: "guided.describe.perImage", defaultMessage: "for each image" },
  perRegion: { id: "guided.describe.perRegion", defaultMessage: "for each region they draw" },
  oneReader: {
    id: "guided.describe.oneReader",
    defaultMessage: "Each item is read by one reader.",
  },
  nReaders: {
    id: "guided.describe.nReaders",
    defaultMessage:
      "Each item is read by {n, plural, one {# reader} other {# readers}}, independently.",
  },
  everyone: { id: "guided.describe.everyone", defaultMessage: "Every reader reads every item." },
  overlap: {
    id: "guided.describe.overlap",
    defaultMessage: "{percent, number, ::percent} of the items are read twice, the rest once.",
  },
  bySite: {
    id: "guided.describe.bySite",
    defaultMessage:
      "Each item is read by {n, plural, one {# reader} other {# readers}} of its own site.",
  },
  forTasks: { id: "guided.describe.forTasks", defaultMessage: "For {tasks}: {sentence}" },
  correction: {
    id: "guided.describe.correction",
    defaultMessage: "A corrector then turns the readings of {tasks} into one.",
  },
  form: {
    id: "guided.describe.form",
    defaultMessage:
      "Each patient has a form of {count, plural, one {# field} other {# fields}}: {fields}.",
  },
  timepoints: {
    id: "guided.describe.timepoints",
    defaultMessage: "Studies are taken at {timepoints}.",
  },
  required: {
    id: "guided.describe.required",
    defaultMessage: "{tasks} must be done before an item counts as finished.",
  },
  retention: {
    id: "guided.describe.retention",
    defaultMessage:
      "The data is kept {months, plural, one {# month} other {# months}} after the project ends.",
  },
  ethics: { id: "guided.describe.ethics", defaultMessage: "Ethics approval: {reference}." },
  encrypted: { id: "guided.describe.encrypted", defaultMessage: "(encrypted name)" },
});

/** A name in the manifest: its text, or what this page could open of an encrypted one. */
export type NameText = (name: NonNullable<DraftTask["name"]>) => string;

const plainText: NameText = (name) => (typeof name === "string" ? name : "");

interface Item {
  readonly id: string;
  readonly name?: DraftTask["name"];
}

function itemsOf(task: DraftField, key: string): Item[] {
  const list = task.config?.[key];
  return Array.isArray(list) ? (list as Item[]) : [];
}

const typeBase = (type: string) => type.slice(0, type.indexOf("@"));

/**
 * The draft as plain sentences in `intl`'s language. `text` opens encrypted names (the page's
 * `useText`); by default only plaintext names show.
 */
export function describeManifest(
  draft: Draft,
  registry: PluginRegistry,
  intl: IntlShape,
  text: NameText = plainText,
): string[] {
  const list = (items: readonly string[]) => intl.formatList(items, { type: "conjunction" });
  const name = (value: DraftTask["name"] | undefined, fallback: string) =>
    (value === undefined ? "" : text(value)) ||
    (value !== undefined && typeof value !== "string" ? formatValues(intl, m.encrypted) : fallback);
  const names = (items: readonly Item[]) => list(items.map((item) => name(item.name, item.id)));
  const entryName = (entry: DraftModality): string => {
    const plugin = registry.modality(entry.plugin);
    const kind = plugin ? modalityName(intl, plugin) : entry.plugin;
    return entry.name === undefined
      ? kind.toLocaleLowerCase(intl.locale)
      : name(entry.name, entry.id);
  };
  const sentences: string[] = [];

  // What readers see.
  const imaged = draft.modalities.filter((entry) => !entry.plugin.startsWith("ygg.forms@"));
  if (draft.modalities.length === 0) sentences.push(formatValues(intl, m.noImages));
  else if (imaged.length === 0) sentences.push(formatValues(intl, m.formsOnly));
  else {
    const entries = imaged.map((entry) => {
      const plugin = registry.modality(entry.plugin);
      const kind = (plugin ? modalityName(intl, plugin) : entry.plugin).toLocaleLowerCase(
        intl.locale,
      );
      const label = entryName(entry);
      const sequences = entry.sequences ?? [];
      if (entry.name === undefined) return label;
      return sequences.length > 0
        ? formatValues(intl, m.imageSequences, {
            name: label,
            kind,
            sequences: names(sequences),
          })
        : formatValues(intl, m.imageEntry, { name: label, kind });
    });
    sentences.push(formatValues(intl, m.images, { list: list(entries) }));
  }

  // What they do.
  const per = (task: DraftTask): string => {
    switch (task.level) {
      case "patient":
        return formatValues(intl, m.perPatient);
      case "study":
        return formatValues(intl, m.perStudy);
      case "asset":
        return formatValues(intl, m.perImage);
      case "region":
        return formatValues(intl, m.perRegion);
      default:
        return formatValues(intl, m.perSeries);
    }
  };
  const where = (task: DraftTask): { on: string; modality: string } => {
    const entry = draft.modalities.find((candidate) => candidate.id === task.modality);
    return entry && imaged.includes(entry)
      ? { on: "yes", modality: entryName(entry) }
      : { on: "no", modality: "" };
  };
  if (draft.tasks.length === 0 && (draft.structure?.clinicalForm?.length ?? 0) === 0) {
    sentences.push(formatValues(intl, m.noTasks));
  }
  for (const task of draft.tasks) {
    const taskName = name(task.name, task.id);
    const base = typeBase(task.type);
    const labels = names(itemsOf(task, "labels"));
    const options = itemsOf(task, "options");
    const values = { task: taskName, per: per(task), ...where(task), labels };
    const limited = limitedBy(draft, task);
    if (limited.length > 0) {
      sentences.push(
        formatValues(intl, m.area, {
          task: taskName,
          limited: list(limited.map((other) => `“${name(other.name, other.id)}”`)),
        }),
      );
    } else if (base === "ygg.segmentation.labelmap")
      sentences.push(formatValues(intl, m.outline, values));
    else if (base === "ygg.geometry.box") sentences.push(formatValues(intl, m.boxes, values));
    else if (base === "ygg.geometry.polygon") {
      sentences.push(formatValues(intl, m.outlines, values));
    } else if (base === "ygg.geometry.point") sentences.push(formatValues(intl, m.points, values));
    else if (base.startsWith("ygg.geometry.")) {
      const type = registry.annotationType(task.type)?.name ?? task.type;
      sentences.push(
        formatValues(intl, m.shapes, { ...values, type: type.toLocaleLowerCase(intl.locale) }),
      );
    } else if (base === "ygg.classification.single") {
      sentences.push(formatValues(intl, m.choose, { ...values, options: names(options) }));
    } else if (base === "ygg.classification.multi") {
      sentences.push(formatValues(intl, m.chooseMany, { ...values, options: names(options) }));
    } else if (base === "ygg.classification.boolean") {
      sentences.push(formatValues(intl, m.yesNo, values));
    } else if (base === "ygg.classification.ordinal") {
      const scale = itemsOf(task, "scale");
      const lowest = scale[0];
      const highest = scale[scale.length - 1];
      sentences.push(
        formatValues(intl, m.grade, {
          ...values,
          lowest: lowest ? name(lowest.name, lowest.id) : "",
          highest: highest ? name(highest.name, highest.id) : "",
        }),
      );
    } else if (base === "ygg.value.number") {
      const unit = task.config?.unit;
      sentences.push(
        typeof unit === "string" && unit !== ""
          ? formatValues(intl, m.measureUnit, { ...values, unit })
          : formatValues(intl, m.measure, values),
      );
    } else if (base === "ygg.value.text") sentences.push(formatValues(intl, m.note, values));
    else if (base === "ygg.temporal.phases") sentences.push(formatValues(intl, m.phases, values));
    else if (base === "ygg.temporal.frame-tag") {
      sentences.push(formatValues(intl, m.moments, values));
    } else if (base === "ygg.temporal.interval") {
      sentences.push(formatValues(intl, m.intervals, values));
    } else if (base.startsWith("ygg.signal.")) sentences.push(formatValues(intl, m.events, values));
    else {
      const type = registry.annotationType(task.type)?.name ?? task.type;
      sentences.push(formatValues(intl, m.other, { ...values, type }));
    }
  }

  // How each item is read: one sentence when every task is read alike.
  const read = draft.tasks.filter((task) => task.level !== "region");
  const planOf = (task: DraftTask): string => {
    const design = (task.split as { design?: string; overlap?: number } | undefined)?.design;
    if (design === "everyone") return formatValues(intl, m.everyone);
    if (design === "overlap") {
      const percent = (task.split as { overlap?: number }).overlap ?? 0;
      return formatValues(intl, m.overlap, { percent: percent / 100 });
    }
    const n = task.readers ?? 1;
    if (design === "site") return formatValues(intl, m.bySite, { n });
    return n > 1 ? formatValues(intl, m.nReaders, { n }) : formatValues(intl, m.oneReader);
  };
  const plans = new Map<string, DraftTask[]>();
  for (const task of read) plans.set(planOf(task), [...(plans.get(planOf(task)) ?? []), task]);
  if (plans.size === 1) sentences.push([...plans.keys()][0] ?? "");
  else {
    for (const [sentence, tasks] of plans) {
      sentences.push(
        formatValues(intl, m.forTasks, {
          tasks: list(tasks.map((task) => `“${name(task.name, task.id)}”`)),
          sentence: sentence.charAt(0).toLocaleLowerCase(intl.locale) + sentence.slice(1),
        }),
      );
    }
  }
  const corrected = draft.tasks.filter((task) => task.correction === true);
  if (corrected.length > 0) {
    sentences.push(
      formatValues(intl, m.correction, {
        tasks: list(corrected.map((task) => `“${name(task.name, task.id)}”`)),
      }),
    );
  }
  const required = draft.tasks.filter((task) => task.required === true);
  if (required.length > 0) {
    sentences.push(
      formatValues(intl, m.required, {
        tasks: list(required.map((task) => `“${name(task.name, task.id)}”`)),
      }),
    );
  }

  // The form, the timepoints and the settings.
  const fields = draft.structure?.clinicalForm ?? [];
  if (fields.length > 0) {
    sentences.push(
      formatValues(intl, m.form, {
        count: fields.length,
        fields: list(fields.map((field) => name(field.name, field.id))),
      }),
    );
  }
  const timepoints = draft.structure?.timepoints ?? [];
  if (timepoints.length > 0) {
    sentences.push(formatValues(intl, m.timepoints, { timepoints: names(timepoints) }));
  }
  const settings = (draft as Draft & { settings?: Record<string, unknown> }).settings ?? {};
  if (typeof settings.retentionMonths === "number") {
    sentences.push(formatValues(intl, m.retention, { months: settings.retentionMonths }));
  }
  if (typeof settings.ethicsReference === "string") {
    sentences.push(formatValues(intl, m.ethics, { reference: settings.ethicsReference }));
  }
  return sentences;
}
