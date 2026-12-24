/**
 * The on-upload trigger (spec §10, architecture §12: triggers run in clients). Once an upload is
 * over, the uploader's app creates a job for each new series (or its study or patient, at the
 * processor's input level) for every registered processor whose manifest entry runs on upload,
 * granting it only those inputs' keys. Creating jobs needs `jobs.run`: without it, nothing is
 * created and the page says which processors were left for someone else to run.
 *
 * Nobody confirms these jobs, so their targets, triggers and parameters come only from the
 * descriptor the admin signed (`verifiedDescriptor`), never from the server's copy (review
 * finding R1-M4): a processor whose descriptor does not check is reported as failed.
 *
 * In an open project whose verified log names the server's escrow signer (YGG1 1.14), the server
 * starts these jobs itself (`ygg_api.processors.autorun`), so nobody's browser has to: every
 * pass here then does nothing (`serverStartsJobs`).
 *
 * Stacked processors (contracts 1.34.0, architecture §12): an automatic processor whose
 * descriptor requires annotations, for example a classifier reading an accepted segmentation,
 * does not start on new data, which has none yet (one whose every input is `optional`, contracts
 * 1.81.0, does). It waits, and the ready pass
 * (`startReadyJobs`) starts it on each target the server lists as having its inputs, once.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type { Manifest, ManifestProcessor, ProcessorDescriptor } from "@yggdrasil/specs";
import { ApiError, api, unwrap } from "../api/client.ts";
import type { ProjectIndex } from "../data/projectIndex.ts";
import { type Project, projectKeysQuery } from "../projects/data.ts";
import type { UploadedSeries } from "../upload/run.ts";
import { type Processor, processorsQuery, runJob, verifiedDescriptor } from "./api.ts";
import {
  type AnnotationInput,
  annotationInputs,
  inputStatuses,
  inputTasks,
  requiredInputs,
  type SeriesRef,
  seriesTaken,
} from "./descriptor.ts";
import { type JobTarget, MissingAnnotation } from "./inputs.ts";
import { initialValues, parameterForm } from "./parameters.ts";

export interface TriggerReport {
  /** Jobs created, by processor name. */
  readonly started: ReadonlyMap<string, number>;
  /** Processors whose jobs failed to be created, with the first error. */
  readonly failed: ReadonlyMap<string, unknown>;
  /** Processors that would have run, had the uploader been allowed to run jobs. */
  readonly notAllowed: readonly string[];
  /**
   * Automatic processors that wait for the annotations they read (stacked processors), by
   * name: they start once each target has them.
   */
  readonly waiting?: ReadonlyMap<string, readonly Waiting[]>;
  /** Why the processors could not be listed, if they could not. */
  readonly error?: unknown;
}

/** An input an automatic processor waits for: its type, bound task and statuses. */
export interface Waiting {
  readonly type: string;
  readonly task: string | undefined;
  readonly statuses: readonly string[];
}

/** What an automatic processor of `descriptor` waits for, under manifest `entry`. */
export function waitingFor(
  descriptor: ProcessorDescriptor,
  entry: Pick<ManifestProcessor, "inputs"> | undefined,
): Waiting[] {
  return inputsRead(descriptor, entry)
    .filter(({ input }) => !input.optional)
    .map(({ type, task, statuses }) => ({ type, task, statuses }));
}

/** Every annotation input of `descriptor` under manifest `entry`, optional ones too. */
export function inputsRead(
  descriptor: ProcessorDescriptor,
  entry: Pick<ManifestProcessor, "inputs"> | undefined,
): (Waiting & { readonly input: AnnotationInput })[] {
  const tasks = inputTasks(descriptor, entry);
  return annotationInputs(descriptor).map((input, i) => ({
    type: input.type,
    task: tasks[i],
    statuses: inputStatuses(input),
    input,
  }));
}

/**
 * Whether the server starts the project's automatic jobs itself (YGG1 1.14): an open project
 * whose verified log names the server's escrow signer, which a processor then accepts as the
 * signer of a job's statement.
 */
export async function serverStartsJobs(
  queryClient: QueryClient,
  projectId: string,
): Promise<boolean> {
  try {
    const { log } = await queryClient.ensureQueryData(projectKeysQuery(projectId));
    return !!log && log.alert === null && log.open && log.serverAdmits;
  } catch {
    return false;
  }
}

/** The registered processors that run on upload, as the current manifest enables them. */
export function onUploadProcessors(
  processors: readonly Processor[],
  manifest: Manifest | undefined,
): Processor[] {
  const entries = new Map((manifest?.processors ?? []).map((entry) => [entry.id, entry]));
  return processors.filter(
    (p) =>
      p.status === "active" &&
      entries.get(p.processor)?.trigger === "on-upload" &&
      (p.access === "per-job" || p.holdsKey),
  );
}

/**
 * One target per new series, study or patient a processor of `descriptor` (the verified one)
 * reads, at its level, among the series its step `takes` (`seriesTaken`).
 */
export function uploadTargets(
  descriptor: ProcessorDescriptor,
  uploaded: readonly UploadedSeries[],
  takes: (series: SeriesRef) => boolean,
): JobTarget[] {
  const { inputs } = descriptor;
  const ids = uploaded
    .filter(takes)
    .map((series) =>
      inputs.level === "series"
        ? series.seriesId
        : inputs.level === "study"
          ? series.studyId
          : series.patientId,
    );
  return [...new Set(ids)].map((id) => ({ kind: inputs.level, id }));
}

/** Creates the on-upload jobs for `uploaded`; never throws for a job it could not create. */
export async function startUploadJobs(
  queryClient: QueryClient,
  project: Project,
  manifest: Manifest | undefined,
  uploaded: readonly UploadedSeries[],
): Promise<TriggerReport> {
  const started = new Map<string, number>();
  const failed = new Map<string, unknown>();
  const notAllowed: string[] = [];
  const waiting = new Map<string, Waiting[]>();
  if (await serverStartsJobs(queryClient, project.id)) return { started, failed, notAllowed };
  let processors: Processor[];
  try {
    processors = await queryClient.fetchQuery({ ...processorsQuery(project.id), staleTime: 0 });
  } catch (error) {
    return { started, failed, notAllowed, error };
  }
  const entries = new Map((manifest?.processors ?? []).map((entry) => [entry.id, entry]));
  const allowed = !!project.membership?.permissions.includes("jobs.run");
  for (const processor of onUploadProcessors(processors, manifest)) {
    let descriptor: ProcessorDescriptor;
    try {
      descriptor = await verifiedDescriptor(queryClient, project.id, processor);
    } catch (error) {
      // Named by its manifest entry: its descriptor did not check (threat-model limit 11).
      failed.set(processor.processor, error);
      continue;
    }
    const name = descriptor.name;
    if (!descriptor.triggers.includes("on-upload")) continue;
    const entry = entries.get(processor.processor);
    const targets = uploadTargets(descriptor, uploaded, seriesTaken(descriptor, entry, manifest));
    if (targets.length === 0) continue;
    if (requiredInputs(descriptor).length > 0) {
      // Stacked: new data has none of the annotations it reads yet; the ready pass starts it.
      waiting.set(name, waitingFor(descriptor, entry));
      continue;
    }
    if (!allowed) {
      notAllowed.push(name);
      continue;
    }
    // The signed descriptor's defaults: nobody chooses parameters for an automatic run.
    const parameters = initialValues(parameterForm(descriptor.parameters));
    for (const target of targets) {
      try {
        await runJob(
          queryClient,
          project.id,
          processor,
          [target],
          parameters,
          undefined,
          "on-upload",
        );
        started.set(name, (started.get(name) ?? 0) + 1);
      } catch (error) {
        // Started already (a resumed upload): the server keeps one per target (§39).
        if (alreadyStarted(error)) continue;
        if (!failed.has(name)) failed.set(name, error);
      }
    }
  }
  return { started, failed, notAllowed, waiting };
}

/** The server's answer to a second on-upload job of a processor on a target (architecture §39). */
function alreadyStarted(error: unknown): boolean {
  return error instanceof ApiError && error.slug === "job-exists";
}

const CHAIN_DEPTH = 16;

/** Derived series whose on-upload processors were not started yet (`chain=pending`). */
export const chainPendingQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "series", "chain-pending"],
    queryFn: async () => {
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = unwrap(
          await api.GET("/v1/projects/{project_id}/series", {
            params: {
              path: { project_id: projectId },
              query: { chain: "pending", cursor, limit: 1000 },
            },
          }),
        );
        ids.push(...page.items.map((row) => row.id));
        cursor = page.next ?? undefined;
      } while (cursor);
      return ids;
    },
    staleTime: 30_000,
  });

/** The manifest entries of the processors that wrote `seriesId` and the series it derives from. */
function chainEntries(
  index: ProjectIndex,
  seriesId: string,
  entryOf: ReadonlyMap<string, string>,
): Set<string> {
  const entries = new Set<string>();
  let current = index.series.get(seriesId);
  for (let step = 0; current && step < CHAIN_DEPTH; step++) {
    const from = current.meta.derivedFrom;
    if (!from) break;
    const entry = entryOf.get(from.processor);
    if (entry) entries.add(entry);
    current = index.series.get(from.series);
  }
  return entries;
}

/**
 * Chaining (architecture §39): starts the on-upload processors of each derived series not
 * chained yet, as an upload does for new series, then records it chained. A processor whose
 * entry already wrote a series of its derivation chain is skipped, so chains cannot loop; a job
 * the server already holds (`job-exists`, another tab or member) counts as started. A series
 * whose jobs could not all be created stays pending, for the next pass. Only series the index
 * verified (their signed `derivedFrom`) are chained; nothing runs without `jobs.run`.
 */
export async function chainDerivedSeries(
  queryClient: QueryClient,
  project: Project,
  manifest: Manifest | undefined,
  index: ProjectIndex,
): Promise<TriggerReport> {
  const started = new Map<string, number>();
  const failed = new Map<string, unknown>();
  if (
    !project.membership?.permissions.includes("jobs.run") ||
    (await serverStartsJobs(queryClient, project.id))
  ) {
    return { started, failed, notAllowed: [] };
  }
  let pending: string[];
  let processors: Processor[];
  try {
    pending = await queryClient.fetchQuery({ ...chainPendingQuery(project.id), staleTime: 0 });
    if (pending.length === 0) return { started, failed, notAllowed: [] };
    processors = await queryClient.fetchQuery({ ...processorsQuery(project.id), staleTime: 0 });
  } catch (error) {
    return { started, failed, notAllowed: [], error };
  }
  const entryOf = new Map(processors.map((p) => [p.id, p.processor]));
  const entries = new Map((manifest?.processors ?? []).map((entry) => [entry.id, entry]));
  const fitting: {
    processor: Processor;
    descriptor: ProcessorDescriptor;
    takes: (series: SeriesRef) => boolean;
  }[] = [];
  for (const processor of onUploadProcessors(processors, manifest)) {
    try {
      const descriptor = await verifiedDescriptor(queryClient, project.id, processor);
      // A stacked processor waits for its inputs on the derived series too: the ready pass
      // starts it, so a chain pass never fails, nor retries, for want of them.
      if (
        descriptor.triggers.includes("on-upload") &&
        descriptor.inputs.level === "series" &&
        requiredInputs(descriptor).length === 0
      ) {
        const takes = seriesTaken(descriptor, entries.get(processor.processor), manifest);
        fitting.push({ processor, descriptor, takes });
      }
    } catch (error) {
      failed.set(processor.processor, error);
    }
  }
  for (const seriesId of pending) {
    const entry = index.series.get(seriesId);
    if (!entry?.meta.derivedFrom) continue;
    const chain = chainEntries(index, seriesId, entryOf);
    let complete = failed.size === 0;
    for (const { processor, descriptor, takes } of fitting) {
      if (!takes(entry)) continue;
      if (chain.has(processor.processor)) continue;
      const parameters = initialValues(parameterForm(descriptor.parameters));
      try {
        await runJob(
          queryClient,
          project.id,
          processor,
          [{ kind: "series", id: seriesId }],
          parameters,
          undefined,
          "on-upload",
        );
        started.set(descriptor.name, (started.get(descriptor.name) ?? 0) + 1);
      } catch (error) {
        if (alreadyStarted(error)) continue;
        complete = false;
        if (!failed.has(descriptor.name)) failed.set(descriptor.name, error);
      }
    }
    if (!complete) continue;
    try {
      unwrap(
        await api.POST("/v1/projects/{project_id}/series/{series_id}/chained", {
          params: { path: { project_id: project.id, series_id: seriesId } },
        }),
      );
    } catch (error) {
      if (!failed.has(seriesId)) failed.set(seriesId, error);
    }
  }
  await queryClient.invalidateQueries({ queryKey: chainPendingQuery(project.id).queryKey });
  return { started, failed, notAllowed: [] };
}

/** Targets an automatic processor that reads annotations can run on now (the server's list). */
export const readyTargetsQuery = (projectId: string, processorId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "processors", processorId, "ready"],
    queryFn: async () => {
      const targets: JobTarget[] = [];
      let after: string | undefined;
      do {
        const page = unwrap(
          await api.GET("/v1/projects/{project_id}/processors/{processor_id}/ready", {
            params: {
              path: { project_id: projectId, processor_id: processorId },
              query: { after, limit: 1000 },
            },
          }),
        );
        for (const { kind, id } of page.items) {
          if (kind === "patient" || kind === "study" || kind === "series") {
            targets.push({ kind, id });
          }
        }
        after = page.next ?? undefined;
      } while (after);
      return targets;
    },
    staleTime: 30_000,
  });

/**
 * The ready pass of stacked processors (contracts 1.34.0, architecture §12): for each automatic
 * processor whose verified descriptor requires annotations, starts an on-upload job on each
 * target the server lists as having them (accepted ones by default, of the bound tasks) and no
 * such job yet. One automatic job per processor and target, kept by the server (`job-exists`:
 * another tab or member came first); a target whose inputs do not verify here is left for the
 * next pass. Only automatic jobs: a re-run after an upstream change is a member's manual run.
 */
export async function startReadyJobs(
  queryClient: QueryClient,
  project: Project,
  manifest: Manifest | undefined,
): Promise<TriggerReport> {
  const started = new Map<string, number>();
  const failed = new Map<string, unknown>();
  if (
    !project.membership?.permissions.includes("jobs.run") ||
    (await serverStartsJobs(queryClient, project.id))
  ) {
    return { started, failed, notAllowed: [] };
  }
  let processors: Processor[];
  try {
    processors = await queryClient.fetchQuery({ ...processorsQuery(project.id), staleTime: 0 });
  } catch (error) {
    return { started, failed, notAllowed: [], error };
  }
  for (const processor of onUploadProcessors(processors, manifest)) {
    let descriptor: ProcessorDescriptor;
    try {
      descriptor = await verifiedDescriptor(queryClient, project.id, processor);
    } catch (error) {
      failed.set(processor.processor, error);
      continue;
    }
    if (!descriptor.triggers.includes("on-upload") || requiredInputs(descriptor).length === 0) {
      continue;
    }
    let targets: JobTarget[];
    try {
      targets = await queryClient.fetchQuery({
        ...readyTargetsQuery(project.id, processor.id),
        staleTime: 0,
      });
    } catch (error) {
      failed.set(descriptor.name, error);
      continue;
    }
    const parameters = initialValues(parameterForm(descriptor.parameters));
    for (const target of targets) {
      try {
        await runJob(
          queryClient,
          project.id,
          processor,
          [target],
          parameters,
          undefined,
          "on-upload",
        );
        started.set(descriptor.name, (started.get(descriptor.name) ?? 0) + 1);
      } catch (error) {
        // Started already, or inputs the server lists that do not verify here (yet).
        if (alreadyStarted(error) || error instanceof MissingAnnotation) continue;
        if (!failed.has(descriptor.name)) failed.set(descriptor.name, error);
      }
    }
    await queryClient.invalidateQueries({
      queryKey: readyTargetsQuery(project.id, processor.id).queryKey,
    });
  }
  return { started, failed, notAllowed: [] };
}
