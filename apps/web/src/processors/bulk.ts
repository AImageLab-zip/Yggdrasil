/**
 * Running a processor on every item of a project (the Processors page's "Run on every …"): the
 * targets of its input level that hold a series its step takes, read from the decrypted
 * project index, split into jobs. A job's targets must share a site (the server refuses
 * `mixed-sites`), and a job carries the inputs of each of its targets in its lease, so jobs stay
 * small: one that fails is run again on its own. An item the processor cannot run on is left out of
 * its job, which goes on without it (`runBulk`).
 */
import type { ProcessorDescriptor } from "@yggdrasil/specs";
import { ApiError } from "../api/client.ts";
import type { ProjectIndex } from "../data/projectIndex.ts";
import { ProcessorTrustError, type SeriesRef } from "./descriptor.ts";
import { type JobTarget, MissingAnnotation } from "./inputs.ts";

/** Targets per job; the server takes up to 1000. */
export const BULK_JOB_TARGETS = 100;

/**
 * Every target of `descriptor`'s level in the index that holds a series its step `takes`
 * (`seriesTaken`), as jobs: grouped by site, then in pseudonym order, at most `size` per job.
 */
export function bulkJobs(
  index: ProjectIndex,
  descriptor: Pick<ProcessorDescriptor, "inputs">,
  takes: (series: SeriesRef) => boolean,
  size: number = BULK_JOB_TARGETS,
): JobTarget[][] {
  const { level } = descriptor.inputs;
  const bySite = new Map<string, { target: JobTarget; order: string }[]>();
  const seen = new Set<string>();
  for (const series of index.series.values()) {
    if (!takes(series)) continue;
    const study = index.studies.get(series.studyId);
    const patient = study && index.patients.get(study.patientId);
    if (!study || !patient) continue;
    const id = level === "series" ? series.id : level === "study" ? study.id : patient.id;
    if (seen.has(id)) continue;
    seen.add(id);
    const order = [
      patient.meta.pseudonym,
      String(study.ordinal).padStart(6, "0"),
      level === "series" ? series.createdAt : "",
      id,
    ].join("\u0000");
    const list = bySite.get(patient.siteId) ?? [];
    list.push({ target: { kind: level, id }, order });
    bySite.set(patient.siteId, list);
  }
  const jobs: JobTarget[][] = [];
  for (const site of [...bySite.keys()].sort()) {
    const targets = (bySite.get(site) ?? [])
      .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
      .map((entry) => entry.target);
    for (let at = 0; at < targets.length; at += size) jobs.push(targets.slice(at, at + size));
  }
  return jobs;
}

/** Items left out of a run, and the refusal they met. */
export interface Skipped {
  readonly count: number;
  readonly reason: unknown;
}

export interface BulkReport {
  /** Jobs created. */
  readonly queued: number;
  readonly skipped: readonly Skipped[];
  /** The failure that stopped the run: the planned job it met, from 1. */
  readonly failed?: { readonly at: number; readonly error: unknown };
}

/** Refusals that one item of a job can cause, though the answer does not say which. */
const UNNAMED = new Set(["grants-missing", "grant-unexpected", "too-many-inputs"]);

/** The targets a refusal names, or whether one it does not name may have caused it. */
function refused(error: unknown, targets: readonly JobTarget[]): readonly JobTarget[] | "unnamed" {
  if (error instanceof MissingAnnotation) return error.targets;
  if (error instanceof ProcessorTrustError) return error.code === "target-refused" ? "unnamed" : [];
  if (!(error instanceof ApiError) || error.status !== 422) return [];
  if (UNNAMED.has(error.slug)) return "unnamed";
  const pointers = new Set(error.errors.map((problem) => problem.pointer));
  return targets.filter((_, i) => pointers.has(`/body/targets/${i}`));
}

/**
 * Creates each of `jobs` with `run`, one after the other. The items a refusal names are skipped and
 * the job created without them; when it may be one item's but names none, the job is halved until
 * that item is alone. Any other failure (no connection, no permission) would meet every job: it
 * ends the run.
 */
export async function runBulk(
  jobs: readonly (readonly JobTarget[])[],
  run: (targets: readonly JobTarget[]) => Promise<unknown>,
  { onJob, stopped }: { onJob: (at: number) => void; stopped: () => boolean },
): Promise<BulkReport> {
  const skipped: Skipped[] = [];
  let queued = 0;
  for (const [i, job] of jobs.entries()) {
    const parts = [job];
    for (let targets = parts.pop(); targets; targets = parts.pop()) {
      if (stopped()) return { queued, skipped };
      onJob(i + 1);
      try {
        await run(targets);
        queued += 1;
      } catch (error) {
        const named = refused(error, targets);
        if (named === "unnamed" && targets.length > 1) {
          const half = Math.ceil(targets.length / 2);
          parts.push(targets.slice(half), targets.slice(0, half));
          continue;
        }
        const out = new Set((named === "unnamed" ? targets : named).map((target) => target.id));
        const rest = targets.filter((target) => !out.has(target.id));
        // Nothing to leave out: not an item's refusal.
        if (rest.length === targets.length) {
          return { queued, skipped, failed: { at: i + 1, error } };
        }
        skipped.push({ count: targets.length - rest.length, reason: error });
        if (rest.length > 0) parts.push(rest);
      }
    }
  }
  return { queued, skipped };
}
