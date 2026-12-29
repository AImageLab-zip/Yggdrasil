/**
 * Editing a project's pipeline (specs/pipeline/v1, YGG1 1.14; owner decision of 29 November 2026)
 * from the processors page: the steps as a draft, processors added from the installation's
 * catalog, label mappings between a processor and its tasks, and applying the draft, which signs
 * a new pipeline version in the admin's browser, registers the added processors with the keys the
 * installation runs them with and removes the processors whose step went.
 *
 * Project admins pick only what the installation offers: connecting another processor (pairing,
 * descriptor files, tokens) is a superadmin's, in the console.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { Manifest, PipelineStep, ProcessorDescriptor } from "@yggdrasil/specs";
import { api, unwrap } from "../api/client.ts";
import { keyWorker } from "../crypto/keys.ts";
import { projectKeysQuery, projectQuery } from "../projects/data.ts";
import { onLatestLog, signed } from "../projects/members.ts";
import { type Processor, processorsQuery, register, removeProcessor } from "./api.ts";
import type { OfferedProcessor } from "./catalog.ts";
import { bindable, entryProblems, isSeriesOutput, type TaskRef } from "./descriptor.ts";

/** The steps a manifest holds as processors' readers see it (`withPipeline`). */
export function stepsOf(manifest: Partial<Manifest> | undefined): PipelineStep[] {
  return (manifest?.processors ?? []) as PipelineStep[];
}

export {
  guessMapping,
  inputLabels,
  type LabelRef,
  manifestPlugins,
  type Offer,
  offers,
  outputLabels,
  taskLabels,
} from "./fitting.ts";

/** Tasks an output of `descriptor` can write into: those of its type (labels can be mapped). */
export function writableTasks(
  descriptor: ProcessorDescriptor,
  outputId: string,
  manifest: Partial<Manifest> | undefined,
): TaskRef[] {
  const output = descriptor.outputs.find((o) => o.id === outputId);
  if (!output || isSeriesOutput(output)) return [];
  return (manifest?.tasks ?? []).filter((task) => task.type === output.type);
}

/** Whether `bindable` would take the task without any mapping (every label present). */
export const fitsAsIs = bindable;

/** Why the server would refuse `step` for `descriptor` against `manifest`, as codes. */
export function stepProblems(
  step: PipelineStep,
  descriptor: ProcessorDescriptor,
  manifest: Partial<Manifest> | undefined,
): string[] {
  return entryProblems(
    descriptor,
    step,
    manifest?.tasks ?? [],
    (manifest?.modalities ?? []).map((m) => ({ id: m.id, plugin: m.plugin })),
  ).map((problem) => problem.code);
}

/** The exact text of a pipeline version: what the signed record hashes. */
export function pipelineText(version: number, steps: readonly PipelineStep[]): string {
  return `${JSON.stringify({ pipelineVersion: version, steps }, null, 2)}\n`;
}

async function sha256(text: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Publishes the next pipeline version, signed on the verified head. */
export async function publishPipeline(
  queryClient: QueryClient,
  projectId: string,
  steps: readonly PipelineStep[],
): Promise<number> {
  const version = await onLatestLog(queryClient, projectId, async () => {
    const { log } = await queryClient.fetchQuery({ ...projectKeysQuery(projectId), staleTime: 0 });
    const next = (log && log.alert === null ? log.pipelineVersion : 0) + 1;
    const text = pipelineText(next, steps);
    const record = await keyWorker().signLogRecord(projectId, {
      type: "pipeline",
      version: next,
      sha256: await sha256(text),
    });
    unwrap(
      await api.POST("/v1/projects/{project_id}/pipelines", {
        params: { path: { project_id: projectId } },
        body: { pipeline: text, record: signed(record) },
      }),
    );
    return next;
  });
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: projectQuery(projectId).queryKey }),
    queryClient.invalidateQueries({ queryKey: projectKeysQuery(projectId).queryKey }),
  ]);
  return version;
}

/** What applying a draft did not manage, for the editor to say. */
export interface ApplyReport {
  /** Steps whose processor could not be registered: they stay in the pipeline, unconnected. */
  readonly unregistered: readonly string[];
}

/**
 * Applies a draft: removes the processors whose step the draft drops (their signed removal, as
 * the server requires before the step goes), publishes the draft as the next pipeline version,
 * then registers the processor of each step added from the catalog.
 */
export async function applyPipeline(
  queryClient: QueryClient,
  projectId: string,
  manifest: Partial<Manifest> | undefined,
  steps: readonly PipelineStep[],
  offered: readonly OfferedProcessor[],
): Promise<ApplyReport> {
  const processors: Processor[] = await queryClient.fetchQuery({
    ...processorsQuery(projectId),
    staleTime: 0,
  });
  const kept = new Set(steps.map((s) => s.id));
  for (const processor of processors) {
    if (processor.status === "active" && !kept.has(processor.processor)) {
      await removeProcessor(queryClient, projectId, processor.id);
    }
  }
  await publishPipeline(queryClient, projectId, steps);
  const registered = new Set(
    processors
      .filter((p) => p.status === "active" && kept.has(p.processor))
      .map((p) => p.processor),
  );
  const unregistered: string[] = [];
  const tasks = manifest?.tasks ?? [];
  const modalities = (manifest?.modalities ?? []).map((m) => ({ id: m.id, plugin: m.plugin }));
  for (const step of steps) {
    if (registered.has(step.id) || step.catalogEntry === undefined) continue;
    const offer = offered.find((o) => o.id === step.catalogEntry);
    if (!offer?.publicKeys) {
      unregistered.push(step.id);
      continue;
    }
    try {
      await register(queryClient, projectId, {
        entry: step,
        tasks,
        modalities,
        descriptor: offer.parsed,
        keys: offer.publicKeys,
        confirmedFullProject: false,
      });
    } catch {
      unregistered.push(step.id);
    }
  }
  return { unregistered };
}

/** Whether a draft differs from the published steps. */
export function changed(draft: readonly PipelineStep[], published: readonly PipelineStep[]) {
  return JSON.stringify(draft) !== JSON.stringify(published);
}
