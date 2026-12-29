/**
 * The installation's models as the Models stage offers them for a draft: what fits is decided by
 * `processors/fitting.ts`, the one filter every page uses; here it gets words. Nothing in the app
 * knows any model: names and descriptions are their authors', the rest is read from the
 * descriptors and the draft.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import type { Manifest, PipelineStep } from "@yggdrasil/specs";
import { defineMessages, type IntlShape } from "react-intl";
import { modalityName, typeTitle } from "../../pluginText.ts";
import type { OfferedProcessor } from "../../processors/catalog.ts";
import { isSeriesOutput } from "../../processors/descriptor.ts";
import { transcribes } from "../../processors/dictationSetup.ts";
import {
  notRunning,
  type Offer,
  offers,
  outputLabels,
  readable,
} from "../../processors/fitting.ts";
import { parseManifest } from "../canonical.ts";
import { listKeyOf } from "../operations.ts";
import type { Memory, ModelOffer, ProposedOperation } from "./driver.ts";
import { formatValues } from "./say.ts";

const m = defineMessages({
  adds: { id: "guided.model.adds", defaultMessage: "Adds a task for its results: {tasks}." },
  reads: {
    id: "guided.model.reads",
    defaultMessage: "It works from {types}, which no task of this project gives.",
  },
  sequences: { id: "guided.model.sequences", defaultMessage: "It needs the sequences {names}." },
  writesImages: {
    id: "guided.model.writesImages",
    defaultMessage: "It writes new images ({kind}), which this project does not take.",
  },
  writes: {
    id: "guided.model.writes",
    defaultMessage: "It writes {type}: add a task for it under What to mark.",
  },
});

const connections = defineMessages({
  "on-upload": {
    id: "guided.model.onUpload",
    defaultMessage:
      "It fills in {tasks} by itself on all new data. Readers start from its work and correct it.",
  },
  manual: {
    id: "guided.model.manual",
    defaultMessage:
      "It fills in {tasks} when you start it on the Processors page. Readers correct its work.",
  },
  interactive: {
    id: "guided.model.interactive",
    defaultMessage: "It helps readers with {tasks} while they mark, when they ask for it.",
  },
});
const runWords = defineMessages({
  "on-upload": { id: "guided.model.runs.onUpload", defaultMessage: "before the reader, by itself" },
  manual: {
    id: "guided.model.runs.manual",
    defaultMessage: "before the reader, when you start it",
  },
  interactive: {
    id: "guided.model.runs.interactive",
    defaultMessage: "while readers mark, on request",
  },
});

/** When a model works, in a few words. */
export const runsText = (intl: IntlShape, model: Pick<ModelOffer, "runs">) =>
  intl.formatMessage(runWords[model.runs]);

/** What connecting a model does: which tasks, and when. Undefined for one that fits none. */
export function connectionText(intl: IntlShape, model: ModelOffer): string | undefined {
  const names = model.tasks
    .filter(({ id }) => model.bound.includes(id))
    .map(({ name }) => `“${name}”`);
  if (!model.fits || names.length === 0) return undefined;
  return formatValues(intl, connections[model.runs], {
    tasks: intl.formatList(names, { type: "conjunction" }),
  });
}

const nameOf = (item: { readonly id: string; readonly name?: unknown }) =>
  typeof item.name === "string" && item.name !== "" ? item.name : item.id;

/** The models a conversation chose, with the tasks picked for each. */
export const chosenModels = (memory: Pick<Memory, "models">) =>
  memory.models === undefined || memory.models === "none" ? [] : memory.models;

/** The filter's answer for a draft, dictation apart: the review says whether readers dictate. */
function draftOffers(
  offered: readonly OfferedProcessor[],
  text: string,
  memory: Pick<Memory, "models">,
  steps: readonly PipelineStep[] = [],
): Offer[] {
  const manifest = (parseManifest(text) ?? {}) as Partial<Manifest>;
  return offers(
    offered.filter((offer) => !transcribes(offer.parsed.descriptor)),
    manifest,
    steps,
    new Map(chosenModels(memory).flatMap(({ id, tasks }) => (tasks ? [[id, tasks]] : []))),
  );
}

/**
 * The tasks that would hold what a model writes, as operations; undefined when one cannot be made
 * from the descriptor alone (a question's answers are the study's to choose).
 */
function tasksFor(
  { offer, lacking }: Offer,
  manifest: Partial<Manifest>,
  registry: PluginRegistry,
): ProposedOperation[] | undefined {
  const { descriptor } = offer.parsed;
  const made: ProposedOperation[] = [];
  for (const output of lacking.outputs) {
    const type = output.type ?? "";
    if (isSeriesOutput(output) || !registry.annotationType(type)) return undefined;
    const entry = manifest.modalities?.find(
      ({ plugin }) =>
        descriptor.inputs.modalities.includes(plugin) &&
        registry.modality(plugin)?.descriptor.annotationTypes.includes(type),
    );
    const key = listKeyOf(type);
    if (!entry || (key !== undefined && key !== "labels")) return undefined;
    const name = readable(output.id);
    const labels = outputLabels(descriptor, output.id).map((label) =>
      label.name === label.id ? readable(label.id) : label.name,
    );
    made.push({
      name: "add_task",
      input: {
        type,
        name,
        modality: entry.id,
        ...(key && { items: labels.length > 0 ? labels : [name] }),
      },
    });
  }
  return made;
}

/** The installation's models that read the draft's images, those that fit its tasks first. */
export function modelOffers({
  offered,
  text,
  memory,
  registry,
  intl,
}: {
  readonly offered: readonly OfferedProcessor[];
  readonly text: string;
  readonly memory: Pick<Memory, "models">;
  readonly registry: PluginRegistry;
  readonly intl: IntlShape;
}): ModelOffer[] {
  const manifest = (parseManifest(text) ?? {}) as Partial<Manifest>;
  const titleOf = (ref: string) => {
    const type = registry.annotationType(ref);
    return type ? typeTitle(intl, type) : ref;
  };
  return draftOffers(offered, text, memory).map((found): ModelOffer => {
    const { offer, step, fits, lacking } = found;
    const { descriptor } = offer.parsed;
    const tasks = (manifest.tasks ?? []).filter(({ id }) => found.candidates.includes(id));
    const adds =
      !fits && lacking.inputs.length + lacking.sequences.length === 0
        ? tasksFor(found, manifest, registry)
        : undefined;
    const needs = () => {
      const list = (items: readonly string[]) => intl.formatList(items, { type: "conjunction" });
      if (lacking.sequences.length > 0) {
        return formatValues(intl, m.sequences, { names: list(lacking.sequences) });
      }
      if (lacking.inputs.length > 0) {
        const types = lacking.inputs.map((ref) => titleOf(ref).toLocaleLowerCase(intl.locale));
        return formatValues(intl, m.reads, { types: list(types) });
      }
      if (adds) {
        const names = adds.map(({ input }) => `“${(input as { name: string }).name}”`);
        return formatValues(intl, m.adds, { tasks: list(names) });
      }
      const [output] = lacking.outputs;
      if (output && isSeriesOutput(output)) {
        const plugin = registry.modality(output.modality ?? "");
        return formatValues(intl, m.writesImages, {
          kind: plugin ? modalityName(intl, plugin) : (output.modality ?? ""),
        });
      }
      const type = titleOf(output?.type ?? "").toLocaleLowerCase(intl.locale);
      return formatValues(intl, m.writes, { type });
    };
    return {
      id: offer.id,
      name: descriptor.name,
      ...(descriptor.description && { description: descriptor.description }),
      fits,
      runs: step.trigger,
      running: !notRunning(offer),
      tasks: tasks.map((task) => ({ id: task.id, name: nameOf(task) })),
      bound: [...new Set((step.outputs ?? []).flatMap(({ task }) => (task ? [task] : [])))],
      ...(!fits && { needs: needs() }),
      ...(adds && { adds }),
    };
  });
}

/** The pipeline steps of the models chosen, and those of them that no longer fit the draft. */
export function modelSteps(
  offered: readonly OfferedProcessor[],
  text: string,
  memory: Pick<Memory, "models">,
): { steps: PipelineStep[]; left: string[] } {
  const steps: PipelineStep[] = [];
  const left: string[] = [];
  for (const { id } of chosenModels(memory)) {
    // Each after the ones before it: a step's ID is its own.
    const found = draftOffers(offered, text, memory, steps).find(({ offer }) => offer.id === id);
    if (found?.fits) steps.push(found.step);
    else left.push(id);
  }
  return { steps, left };
}
