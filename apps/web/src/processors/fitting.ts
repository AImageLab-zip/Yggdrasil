/**
 * Which of the installation's models fit a project, decided in one place (owner, 28 December
 * 2026): the setup's Models stage, its assistant and the Processors page read the same answer.
 *
 * A model fits when it reads the project's kinds of images **and** every result it writes has a
 * place among the project's tasks: a task of that type, on images the model reads, at a level its
 * results can be about and, where the descriptor fixes the labels, with at least one of them
 * (by ID or by name). What it needs besides (an annotation it reads first, named sequences) must be
 * there too. All of it comes from the descriptor its author wrote and from the manifest; nothing is
 * read out of a name or a description, which is for people (and the assistant) to judge.
 *
 * Only what the installation runs for its projects is offered (it names the processor's keys, so
 * the admin's browser can register it) and with per-job access, which works the same in a
 * server-encrypted and an end-to-end encrypted project; of several versions, the newest.
 */
import type {
  Manifest,
  PipelineInput,
  PipelineOutput,
  PipelineStep,
  ProcessorDescriptor,
} from "@yggdrasil/specs";
import { COVERS_TASK } from "@yggdrasil/specs";
import { mayBeAnonymized } from "../anonymize/supported.ts";
import type { OfferedProcessor } from "./catalog.ts";
import { COVER_TYPE, entryIdOf, isSeriesOutput, newEntry, requiredInputs } from "./descriptor.ts";

/** A task's labels as the editor lists them: ID and display name. */
export interface LabelRef {
  readonly id: string;
  readonly name: string;
}

type Task = Manifest["tasks"][number];
type Output = ProcessorDescriptor["outputs"][number];

/** A label ID as people read it: `left-kidney` → "Left kidney". */
export function readable(id: string): string {
  const words = id.replace(/[-_.]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

/** The labels of a task, names opened where the app could open them. */
export function labelsOf(task: { readonly config?: unknown } | undefined): LabelRef[] {
  const labels = (task?.config as { labels?: { id?: unknown; name?: unknown }[] } | undefined)
    ?.labels;
  return (labels ?? []).flatMap((label) =>
    typeof label.id === "string"
      ? [{ id: label.id, name: typeof label.name === "string" ? label.name : label.id }]
      : [],
  );
}

/** The labels of a manifest task. */
export const taskLabels = (manifest: Partial<Manifest> | undefined, taskId: string): LabelRef[] =>
  labelsOf(manifest?.tasks?.find((t) => t.id === taskId));

function namedLabels(
  ids: readonly string[] | undefined,
  names: Readonly<Record<string, unknown>> | undefined,
): LabelRef[] {
  return (ids ?? []).map((id) => {
    const name = names?.[id];
    return { id, name: typeof name === "string" ? name : id };
  });
}

/** The labels an output writes, named by the descriptor where it names them (1.63.0). */
export function outputLabels(descriptor: ProcessorDescriptor, outputId: string): LabelRef[] {
  const output = descriptor.outputs.find((o) => o.id === outputId);
  if (!output || isSeriesOutput(output)) return [];
  return namedLabels(output.labels, output.labelNames as Record<string, unknown> | undefined);
}

/** The labels an input reads, when the descriptor lists them (1.63.0). */
export function inputLabels(descriptor: ProcessorDescriptor, inputId: string): LabelRef[] {
  const input = (descriptor.inputs.annotations ?? []).find((a) => a.id === inputId);
  return namedLabels(input?.labels, input?.labelNames as Record<string, unknown> | undefined);
}

const same = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" }) === 0;

/**
 * A first mapping of `from` onto `to`: a label with the same ID passes as it is, one with the
 * same name (whatever the case) maps to it, and the others map to nothing (left out), which the
 * editor shows for the admin to choose. Null when every label passes as it is.
 */
export function guessMapping(
  from: readonly LabelRef[],
  to: readonly LabelRef[],
): Record<string, string | null> | null {
  const ids = new Set(to.map((label) => label.id));
  const mapping: Record<string, string | null> = {};
  let needed = false;
  for (const label of from) {
    if (ids.has(label.id)) continue;
    needed = true;
    mapping[label.id] =
      to.find((t) => same(t.name, label.name) || same(t.id, label.name))?.id ?? null;
  }
  return needed ? mapping : null;
}

/** The modality plugins a manifest's data has. */
export function manifestPlugins(manifest: Partial<Manifest> | undefined): Set<string> {
  return new Set((manifest?.modalities ?? []).map((m) => m.plugin));
}

/**
 * Whether an output may suggest what to cover: boxes, by a processor that reads some modality of
 * the project whose pictures can be covered (videos, slides, surfaces and signals cannot).
 */
export const mayCover = (
  output: Output,
  { inputs }: Pick<ProcessorDescriptor, "inputs">,
  manifest: Partial<Manifest> | undefined,
): boolean => {
  const plugins = manifestPlugins(manifest);
  return (
    !isSeriesOutput(output) &&
    output.type === COVER_TYPE &&
    inputs.modalities.some((plugin) => plugins.has(plugin) && mayBeAnonymized(plugin))
  );
};

/** Levels a job's results may be about, from its own level down (spec §10). */
const DEPTH: readonly string[] = ["patient", "study", "series", "asset"];

/** How many of the labels `output` declares `task` has, by ID or name; undefined: it fixes none. */
function sharedLabels(
  descriptor: ProcessorDescriptor,
  output: Output,
  task: Pick<Task, "config">,
): number | undefined {
  const declared = outputLabels(descriptor, output.id);
  if (declared.length === 0) return undefined;
  const own = labelsOf(task);
  const mapping = guessMapping(declared, own) ?? {};
  return declared.filter(({ id }) => !(id in mapping) || mapping[id] !== null).length;
}

/** Whether `task` can hold what `output` of `descriptor` writes (see the module's rule). */
export function records(
  descriptor: ProcessorDescriptor,
  output: Output,
  task: Task,
  manifest: Partial<Manifest> | undefined,
): boolean {
  if (isSeriesOutput(output) || task.type !== output.type) return false;
  if (task.confidenceOf !== undefined) return false;
  // A region's answers are given on a shape somebody drew; no result is about one. A job's are
  // about its target or what is inside it; dictation follows the reader's own answer, any other.
  const dictated = descriptor.interaction?.mode === "transcribe";
  const from = dictated ? 0 : DEPTH.indexOf(descriptor.inputs.level);
  if (DEPTH.indexOf(task.level) < Math.max(from, 0)) return false;
  if (task.modality !== undefined) {
    const entry = manifest?.modalities?.find((m) => m.id === task.modality);
    if (!entry || !descriptor.inputs.modalities.includes(entry.plugin)) return false;
  }
  return sharedLabels(descriptor, output, task) !== 0;
}

/** What a model lacks in the project, in the order the interface says it. */
export interface Lacking {
  /** Outputs nothing in the project can hold. */
  readonly outputs: readonly Output[];
  /** Annotations it reads first, of which the project has no task: their types. */
  readonly inputs: readonly string[];
  /** Named sequences its images must have. */
  readonly sequences: readonly string[];
}

/** A catalog entry a project admin can add, with the step it would add and what it lacks. */
export interface Offer {
  readonly offer: OfferedProcessor;
  readonly step: PipelineStep;
  /** Nothing is lacking: it can be added as it is. */
  readonly fits: boolean;
  readonly lacking: Lacking;
  /** The tasks that can hold what it writes, those of `step` among them. */
  readonly candidates: readonly string[];
}

/** Semantic versions, the newest first; a pre-release comes before its release. */
function newerFirst(a: string, b: string): number {
  const read = (version: string) => {
    const [core = "", ...pre] = version.split("+")[0]?.split("-") ?? [];
    return { numbers: core.split(".").map(Number), pre: pre.join("-") };
  };
  const [x, y] = [read(a), read(b)];
  for (let i = 0; i < 3; i++) {
    const by = (y.numbers[i] ?? 0) - (x.numbers[i] ?? 0);
    if (by !== 0) return by;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre || !y.pre) return x.pre ? 1 : -1;
  return y.pre.localeCompare(x.pre, undefined, { numeric: true });
}

/** The entries a browser can add (above), one a processor: its newest version. */
export function addable(offered: readonly OfferedProcessor[]): OfferedProcessor[] {
  const newest = new Map<string, OfferedProcessor>();
  for (const offer of offered) {
    const { id, version, access } = offer.parsed.descriptor;
    if (offer.publicKeys === null || access !== "per-job") continue;
    const kept = newest.get(id);
    if (!kept || newerFirst(version, kept.parsed.descriptor.version) < 0) newest.set(id, offer);
  }
  return offered.filter((offer) => newest.get(offer.parsed.descriptor.id) === offer);
}

/** The sequences the descriptor names that no entry of its images has. */
function lackingSequences(
  descriptor: ProcessorDescriptor,
  manifest: Partial<Manifest> | undefined,
): string[] {
  const wanted = descriptor.inputs.sequences ?? [];
  if (wanted.length === 0) return [];
  const per = (manifest?.modalities ?? [])
    .filter((entry) => descriptor.inputs.modalities.includes(entry.plugin))
    .map((entry) => {
      const have = (entry.sequences ?? []).flatMap(({ id, name }) =>
        typeof name === "string" ? [id, name] : [id],
      );
      return wanted.filter((sequence) => !have.some((own) => same(own, sequence)));
    });
  return per.sort((a, b) => a.length - b.length)[0] ?? [...wanted];
}

/**
 * The tasks an output is bound to when nobody chose: each one an interactive model can help with
 * (it works in the task the reader has open); for one that runs by itself, the task that shares
 * the most of its labels, so that it writes once.
 */
function boundTasks(
  descriptor: ProcessorDescriptor,
  output: Output,
  candidates: readonly Task[],
  trigger: PipelineStep["trigger"],
  chosen: readonly string[] | undefined,
): Task[] {
  const wanted = chosen && candidates.filter((task) => chosen.includes(task.id));
  if (wanted && wanted.length > 0) return wanted;
  if (trigger === "interactive") return [...candidates];
  const score = (task: Task) => sharedLabels(descriptor, output, task) ?? 0;
  const [best] = candidates.toSorted((a, b) => score(b) - score(a));
  return best ? [best] : [];
}

/**
 * The installation's models that read images the project has, each with the step it would add
 * (its results bound to tasks, labels mapped by `guessMapping`) and what it lacks: those that fit
 * first, in the catalog's order. `chosen`: the tasks somebody picked for an entry, by its ID.
 * With `covers` (the project anonymizes its pictures) a box that no task holds, or that somebody
 * chose for it, suggests what to cover.
 */
export function offers(
  offered: readonly OfferedProcessor[],
  manifest: Partial<Manifest> | undefined,
  steps: readonly PipelineStep[],
  chosen: ReadonlyMap<string, readonly string[]> = new Map(),
  covers = false,
): Offer[] {
  const plugins = manifestPlugins(manifest);
  const tasks = manifest?.tasks ?? [];
  const found = addable(offered).flatMap((offer): Offer[] => {
    const { descriptor } = offer.parsed;
    if (!descriptor.inputs.modalities.some((plugin) => plugins.has(plugin))) return [];
    const id = entryIdOf(
      descriptor,
      steps.map((s) => s.id),
    );
    const entry = newEntry(descriptor, id, tasks);
    const outputs: PipelineOutput[] = [];
    const lacking: Output[] = [];
    const candidates = new Set<string>();
    for (const output of descriptor.outputs) {
      if (isSeriesOutput(output)) {
        const modality = manifest?.modalities?.find((m) => m.plugin === output.modality);
        if (modality) outputs.push({ output: output.id, modality: modality.id });
        else lacking.push(output);
        continue;
      }
      const holding = tasks.filter((task) => records(descriptor, output, task, manifest));
      const suggests =
        covers && mayCover(output, descriptor, manifest) && entry.trigger !== "interactive";
      if (suggests) {
        candidates.add(COVERS_TASK);
        const picked = chosen.get(offer.id);
        if (picked ? picked.includes(COVERS_TASK) : holding.length === 0) {
          outputs.push({ output: output.id, task: COVERS_TASK });
          continue;
        }
      }
      if (holding.length === 0) {
        lacking.push(output);
        continue;
      }
      for (const task of holding) candidates.add(task.id);
      const bound = boundTasks(descriptor, output, holding, entry.trigger, chosen.get(offer.id));
      for (const task of bound) {
        const mapping = guessMapping(outputLabels(descriptor, output.id), labelsOf(task));
        outputs.push({ output: output.id, task: task.id, ...(mapping && { labels: mapping }) });
      }
    }
    const inputs = requiredInputs(descriptor)
      .filter(({ type }) => !tasks.some((task) => task.type === type))
      .map(({ type }) => type);
    const sequences = lackingSequences(descriptor, manifest);
    const [first, ...rest] = outputs;
    const step: PipelineStep = {
      id,
      name: descriptor.name,
      catalogEntry: offer.id,
      trigger: entry.trigger,
      access: entry.access,
      ...(entry.inputs && { inputs: entry.inputs as [PipelineInput, ...PipelineInput[]] }),
      ...(first && { outputs: [first, ...rest] }),
    };
    return [
      {
        offer,
        step,
        fits: lacking.length + inputs.length + sequences.length === 0,
        lacking: { outputs: lacking, inputs, sequences },
        candidates: [...candidates],
      },
    ];
  });
  return [...found.filter(({ fits }) => fits), ...found.filter(({ fits }) => !fits)];
}

/** How long an entry may go without being heard of before the app says it is not running. */
export const SILENT_MS = 5 * 60_000;

/** Whether nothing was heard of the entry's processor lately: nobody would pick up its work. */
export function notRunning(offer: Pick<OfferedProcessor, "lastSeenAt">, now = Date.now()): boolean {
  return offer.lastSeenAt == null || now - Date.parse(offer.lastSeenAt) >= SILENT_MS;
}
