/**
 * Adding dictation to a project (spec §6, §12): which free-text tasks lack it, and the pipeline
 * change that gives it to them, with the installation's dictation processor (a catalog entry a
 * superadmin chose in the console). The server only marks that entry; the project's admin adds
 * it, by publishing the setup with it or with one press on the Processors page, and their browser
 * signs the pipeline version and the registration, as for any processor (`pipelineDraft.ts`).
 */
import type { QueryClient } from "@tanstack/react-query";
import type { Manifest, PipelineOutput, PipelineStep, ProcessorDescriptor } from "@yggdrasil/specs";
import { register } from "./api.ts";
import type { OfferedProcessor } from "./catalog.ts";
import { entryIdOf } from "./descriptor.ts";
import { publishPipeline } from "./pipelineDraft.ts";

const TEXT = "ygg.value.text@1";

/** What this module reads of a manifest: a draft's will do. */
type Shape = {
  readonly tasks?: readonly { id: string; type: string; level?: string; modality?: string }[];
  readonly modalities?: readonly { id: string; plugin: string }[];
};

/** Whether a processor turns speech into text while a reader speaks, with access per job. */
export function transcribes(descriptor: ProcessorDescriptor): boolean {
  return (
    descriptor.interaction?.mode === "transcribe" &&
    descriptor.triggers.includes("interactive") &&
    descriptor.access === "per-job"
  );
}

/**
 * The installation's dictation processor, when a project can add it: the entry the server marks,
 * whose own descriptor transcribes, with the keys the installation runs it with.
 */
export function dictationOffer(
  offered: readonly OfferedProcessor[] | undefined,
): OfferedProcessor | undefined {
  return offered?.find(
    (o) => o.dictation && o.publicKeys !== null && transcribes(o.parsed.descriptor),
  );
}

/**
 * The tasks readers could dictate with `descriptor`: free text on whole items (a region's answers
 * have no dictation), of data the processor is for.
 */
function textTasks(manifest: Shape | undefined, descriptor: ProcessorDescriptor): string[] {
  const plugins = new Map(manifest?.modalities?.map((m) => [m.id, m.plugin]));
  const takes = (plugin: string | undefined) =>
    plugin !== undefined && descriptor.inputs.modalities.includes(plugin);
  const some = [...plugins.values()].some(takes);
  return (manifest?.tasks ?? [])
    .filter(
      (task) =>
        task.type === TEXT &&
        task.level !== "region" &&
        (task.modality === undefined ? some : takes(plugins.get(task.modality))),
    )
    .map((task) => task.id);
}

/** What adding dictation changes in a project's pipeline. */
export interface DictationPlan {
  /** The processor that will hear the readers. */
  readonly descriptor: ProcessorDescriptor;
  /** The pipeline's steps after it. */
  readonly steps: readonly PipelineStep[];
  /** The free-text tasks that get dictation. */
  readonly tasks: readonly string[];
  /** The step to register, for a processor the project does not have yet. */
  readonly register?: { readonly step: PipelineStep; readonly offer: OfferedProcessor };
}

/**
 * How to give dictation to the free-text tasks without it, or null when there is nothing to do or
 * nothing to do it with. A project that already dictates keeps its processor, which takes the
 * tasks it lacks; one that does not gets the installation's (`offer`). `active` are the verified
 * descriptors of the steps whose processor is registered, by step ID.
 */
export function dictationPlan(
  manifest: Shape | undefined,
  steps: readonly PipelineStep[],
  active: ReadonlyMap<string, ProcessorDescriptor>,
  offer: OfferedProcessor | undefined,
): DictationPlan | null {
  const dictating = steps.flatMap((step) => {
    const descriptor = active.get(step.id);
    return descriptor && step.trigger === "interactive" && transcribes(descriptor)
      ? [{ step, descriptor }]
      : [];
  });
  const covered = new Set(dictating.flatMap(({ step }) => step.outputs?.map((o) => o.task) ?? []));
  const lacking = (descriptor: ProcessorDescriptor) =>
    textTasks(manifest, descriptor).filter((task) => !covered.has(task));
  const replace = (next: PipelineStep) => steps.map((s) => (s.id === next.id ? next : s));

  for (const { step, descriptor } of dictating) {
    const tasks = lacking(descriptor);
    const outputs = bound(step, descriptor, tasks);
    if (outputs) return { descriptor, tasks, steps: replace({ ...step, outputs }) };
  }
  if (dictating.length > 0 || !offer) return null;

  const { descriptor } = offer.parsed;
  const tasks = lacking(descriptor);
  // The step of an attempt that did not finish: published, its processor not registered.
  const waiting = steps.find((s) => s.catalogEntry === offer.id && !active.has(s.id));
  const base: PipelineStep = waiting ?? {
    id: entryIdOf(
      descriptor,
      steps.map((s) => s.id),
    ),
    name: descriptor.name,
    catalogEntry: offer.id,
    trigger: "interactive",
    access: descriptor.access,
  };
  if (tasks.length === 0) return null;
  const bindings = new Set(base.outputs?.map((o) => o.task));
  const outputs = bound(
    base,
    descriptor,
    tasks.filter((task) => !bindings.has(task)),
  );
  const step = outputs ? { ...base, outputs } : base;
  return {
    descriptor,
    tasks,
    steps: waiting ? replace(step) : [...steps, step],
    register: { step, offer },
  };
}

/** `step`'s bindings with the descriptor's text output also on `tasks`; undefined for none. */
function bound(
  step: PipelineStep,
  descriptor: ProcessorDescriptor,
  tasks: readonly string[],
): PipelineStep["outputs"] | undefined {
  const output = descriptor.outputs.find((o) => o.type === TEXT);
  if (!output || tasks.length === 0) return undefined;
  const added: PipelineOutput[] = tasks.map((task) => ({ output: output.id, task }));
  const [first, ...rest] = [...(step.outputs ?? []), ...added];
  return first && [first, ...rest];
}

/**
 * Carries out `plan`, signed in this browser: publishes the pipeline version, then registers the
 * processor when the project does not have it.
 */
export async function addDictation(
  queryClient: QueryClient,
  projectId: string,
  manifest: Pick<Manifest, "tasks" | "modalities">,
  plan: DictationPlan,
): Promise<void> {
  await publishPipeline(queryClient, projectId, plan.steps);
  const added = plan.register;
  if (!added?.offer.publicKeys) return;
  await register(queryClient, projectId, {
    entry: added.step,
    tasks: manifest.tasks ?? [],
    modalities: manifest.modalities.map((m) => ({ id: m.id, plugin: m.plugin })),
    descriptor: added.offer.parsed,
    keys: added.offer.publicKeys,
    confirmedFullProject: false,
  });
}
