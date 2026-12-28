/**
 * Connecting the models a new project's set-up chose (spec §11), once its first version is
 * published: their steps join the project's pipeline and their processors are registered, both
 * signed in this admin's browser, as the Processors page does. It goes on from wherever an earlier
 * attempt stopped: steps already published are not published again, processors already registered
 * are left alone.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { Manifest, PipelineStep } from "@yggdrasil/specs";
import { projectQuery } from "../projects/data.ts";
import { manifestQuery, pipelineQuery } from "../projects/published.ts";
import { processorsQuery, register } from "./api.ts";
import { projectOffersQuery } from "./catalog.ts";
import { publishPipeline } from "./pipelineDraft.ts";

/** The steps of `wanted` the pipeline lacks, by their ID. */
export const stepsToPublish = (
  current: readonly PipelineStep[],
  wanted: readonly PipelineStep[],
): PipelineStep[] => wanted.filter((step) => !current.some(({ id }) => id === step.id));

/**
 * Puts `steps` in the project's pipeline and registers their processors. Returns the steps whose
 * processor could not be registered; throws when the pipeline itself was not published.
 */
export async function connectSteps(
  queryClient: QueryClient,
  projectId: string,
  steps: readonly PipelineStep[],
): Promise<PipelineStep[]> {
  const project = await queryClient.fetchQuery({ ...projectQuery(projectId), staleTime: 0 });
  const [published, offered] = await Promise.all([
    queryClient.fetchQuery(manifestQuery(projectId, project.manifestVersion ?? 0)),
    queryClient.fetchQuery({ ...projectOffersQuery(projectId), staleTime: 0 }),
  ]);
  const manifest = JSON.parse(published.manifest ?? "{}") as Partial<Manifest>;
  const current = project.pipelineVersion
    ? (await queryClient.fetchQuery(pipelineQuery(projectId, project.pipelineVersion))).steps
    : [];
  const missing = stepsToPublish(current, steps);
  if (missing.length > 0) {
    await publishPipeline(queryClient, projectId, [...current, ...missing]);
  }
  const processors = await queryClient.fetchQuery({ ...processorsQuery(projectId), staleTime: 0 });
  const registered = new Set(
    processors.filter(({ status }) => status === "active").map(({ processor }) => processor),
  );
  const left: PipelineStep[] = [];
  for (const step of steps) {
    if (registered.has(step.id)) continue;
    const offer = offered.find(({ id }) => id === step.catalogEntry);
    try {
      if (!offer?.publicKeys) throw new Error("The installation no longer offers it.");
      await register(queryClient, projectId, {
        entry: step,
        tasks: manifest.tasks ?? [],
        modalities: (manifest.modalities ?? []).map(({ id, plugin }) => ({ id, plugin })),
        descriptor: offer.parsed,
        keys: offer.publicKeys,
        confirmedFullProject: false,
      });
    } catch {
      left.push(step);
    }
  }
  await queryClient.invalidateQueries({ queryKey: processorsQuery(projectId).queryKey });
  return left;
}
