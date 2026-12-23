/**
 * Processors from a member's app (spec §10, architecture §12): registrations, tokens and keys for
 * admins, and jobs for members who run processors. Records are signed and keys sealed in the
 * crypto worker, on the log it verified; the page reads the latest log into it before each change
 * (`onLatestLog`), so a registration lands on the current head.
 *
 * A manual run and the on-upload trigger both go through `runJob`: the client works out the
 * job's inputs (`inputs.ts`), grants a per-job processor exactly their keys, seals the parameters
 * to it, and creates the job. Log lines and failure details come back sealed to the epoch key and
 * are opened in the worker.
 *
 * Trust: a registration is signed from the descriptor file the admin chose, after the
 * server's copy of the manifest entry is checked against it (and full-project access confirmed);
 * the server's copy of the registration must then match before any key is wrapped. Members check
 * the served descriptor against the signed record (`descriptorCheckQuery`), and jobs read their
 * inputs from the checked descriptor only.
 */
import { infiniteQueryOptions, type QueryClient, queryOptions } from "@tanstack/react-query";
import { statementHash, uuidv7 } from "@yggdrasil/crypto";
import type { ManifestProcessor, ProcessorDescriptor } from "@yggdrasil/specs";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { fromBase64, KEYED, keyWorker, toBase64 } from "../crypto/keys.ts";
import type { OpenedLogEntry } from "../crypto/service.ts";
import { isVisitor, projectKeysQuery, projectQuery } from "../projects/data.ts";
import { onLatestLog, signed } from "../projects/members.ts";
import { verifiedManifest } from "../projects/published.ts";
import {
  canonicalJson,
  checkServedDescriptor,
  type DescriptorCheck,
  type ModalityRef,
  type ParsedDescriptor,
  ProcessorTrustError,
  type PublicKeys,
  registrationProblems,
  type TaskRef,
} from "./descriptor.ts";
import { type JobScope, type JobTarget, jobInputs } from "./inputs.ts";

export type Processor = Schemas["ProjectProcessor"];
export type Job = Schemas["ProjectJob"];
export type JobDetail = Schemas["JobDetail"];
export type JobStatus = Schemas["JobStatus"];

/** Jobs a processor may still work on. */
export const OPEN_JOBS: ReadonlySet<JobStatus> = new Set([
  "queued",
  "claimed",
  "running",
  "uploading",
]);

const path = (projectId: string) => ({ path: { project_id: projectId } });
const processorPath = (projectId: string, processorId: string) => ({
  path: { project_id: projectId, processor_id: processorId },
});

/**
 * The server's copy of the registered descriptor, for display only (a name in a list). What a job
 * reads, its targets, triggers and parameters come from `verifiedDescriptor` (review finding
 * R1-M4): this copy is not what the admin signed until it is checked.
 */
export function descriptorOf(processor: Processor): ProcessorDescriptor {
  return processor.descriptorDocument as unknown as ProcessorDescriptor;
}

/** The project's processors, oldest first, revoked ones included. */
export const processorsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "processors"],
    queryFn: async ({ client }): Promise<Processor[]> => {
      // A visitor of a demo project sees none (spec §9).
      const project = await client.ensureQueryData(projectQuery(projectId));
      if (isVisitor(project)) return [];
      return unwrap(
        await api.GET("/v1/projects/{project_id}/processors", { params: path(projectId) }),
      );
    },
    staleTime: 30_000,
  });

/** Active processors with full-project access: every member sees them (spec §8). */
export function fullProjectProcessors(processors: readonly Processor[]): Processor[] {
  return processors.filter((p) => p.status === "active" && p.access === "full-project");
}

/** Jobs a page of the jobs list holds. */
export const JOB_PAGE = 25;

/** What the jobs list shows: every filter is optional, and they combine. */
export interface JobFilters {
  /** Only jobs in one of these states; empty or absent: every state. */
  readonly status?: readonly JobStatus[];
  readonly processor?: string;
  /** Created at or after this instant (ISO 8601 with a zone). */
  readonly createdFrom?: string;
  /** Created before this instant. */
  readonly createdTo?: string;
}

/**
 * The project's jobs, newest first, a page at a time (`fetchNextPage` for older ones), filtered
 * by the server. Polled while a job on a loaded page is open.
 */
export const jobsQuery = (projectId: string, filters: JobFilters = {}, pageSize = JOB_PAGE) =>
  infiniteQueryOptions({
    queryKey: ["projects", projectId, "jobs", "list", filters, pageSize],
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/jobs", {
          params: {
            ...path(projectId),
            query: {
              ...(filters.status && filters.status.length > 0 && { status: [...filters.status] }),
              ...(filters.processor && { processor: filters.processor }),
              ...(filters.createdFrom && { createdFrom: filters.createdFrom }),
              ...(filters.createdTo && { createdTo: filters.createdTo }),
              ...(pageParam && { after: pageParam }),
              limit: pageSize,
            },
          },
        }),
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next,
    // Open jobs move on their own: poll while any is open.
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) => page.items.some((job) => OPEN_JOBS.has(job.status)))
        ? 3000
        : false,
  });

export const jobQuery = (projectId: string, jobId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "jobs", "detail", jobId],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/jobs/{job_id}", {
          params: { path: { project_id: projectId, job_id: jobId } },
        }),
      ),
    refetchInterval: (query) =>
      query.state.data && OPEN_JOBS.has(query.state.data.status) ? 3000 : false,
  });

export interface JobLog {
  readonly lines: readonly {
    readonly seq: number;
    readonly time: string;
    readonly opened: OpenedLogEntry;
  }[];
  /** The latest progress a line reported, from 0 to 1. */
  readonly progress: number | undefined;
  /** The failure's details, when the job failed with some. */
  readonly error: OpenedLogEntry | undefined;
}

function sealedEntry(id: string, content: Schemas["SealedPayload"]) {
  return {
    id,
    epoch: content.epoch,
    sealedKey: fromBase64(content.sealedKey),
    ciphertext: fromBase64(content.ciphertext),
    signature: content.signature ? fromBase64(content.signature) : null,
  };
}

/** A job's parameters as members read them, and whether its results state their hash. */
export interface JobParameters {
  /** The parameters' JSON text; empty without parameters. */
  readonly text: string;
  /**
   * How many distinct `parametersHash` values the job's results state that are not the HMAC of
   * these parameters (YGG1 §4.2, review finding L20): a plain SHA-256 (as before YGG1 1.1) or
   * another job's hash counts. 0 when every result checks.
   */
  readonly mismatched: number;
  /**
   * False for parameters of a job created before YGG1 1.2, which are not bound to their job:
   * the server could have attached another job's (review finding G2-L3).
   */
  readonly bound: boolean;
}

/**
 * A job's parameters, opened in the worker under their derived key, checked against the
 * `parametersHash` its results state. Parameters sealed under a random key (an older client's) do not
 * open: the query fails with `authentication-failed`.
 */
export const jobParametersQuery = (projectId: string, job: JobDetail) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "jobs", job.id, "parameters", job.updated],
    queryFn: async ({ client }): Promise<JobParameters> => {
      await client.ensureQueryData(projectKeysQuery(projectId));
      const stored = job.parameters
        ? {
            id: job.parameters.id,
            epoch: job.parameters.epoch,
            ciphertext: fromBase64(job.parameters.ciphertext),
          }
        : null;
      const opened = await keyWorker().openJobParameters(projectId, job.id, stored);
      return {
        text: opened.text,
        bound: opened.bound,
        mismatched: job.statedParametersHashes.filter((h) => h !== opened.parametersHash).length,
      };
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/** The parameters of `jobId`, opened as `jobParametersQuery` does, after reading the job. */
export const jobIdParametersQuery = (projectId: string, jobId: string) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "jobs", jobId, "parameters-of"],
    queryFn: async ({ client }): Promise<JobParameters> => {
      const job = await client.fetchQuery(jobQuery(projectId, jobId));
      return client.fetchQuery(jobParametersQuery(projectId, job));
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/** A run of a processor: its jobs with one run tag (`runTag`: the same parameters). */
export type ProposalRun = Schemas["ProposalRun"];

/** A manifest entry's runs, and which of them readers who annotate are offered. */
export type ProcessorProposalRuns = Schemas["ProcessorRuns"];

/** Each manifest entry's runs (admins: `processors.manage`). */
export const proposalRunsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "proposal-runs"],
    queryFn: async (): Promise<ProcessorProposalRuns[]> =>
      unwrap(await api.GET("/v1/projects/{project_id}/proposal-runs", { params: path(projectId) }))
        .processors,
    staleTime: 30_000,
  });

/** Offers readers the proposals of the run tagged `run` (null: the default run). */
export async function offerProposalRun(
  queryClient: QueryClient,
  projectId: string,
  entry: string,
  run: string | null,
): Promise<ProcessorProposalRuns> {
  const updated = unwrap(
    await api.PUT("/v1/projects/{project_id}/proposal-runs/{entry}", {
      params: { path: { project_id: projectId, entry } },
      body: { run },
    }),
  );
  await queryClient.invalidateQueries({ queryKey: proposalRunsQuery(projectId).queryKey });
  return updated;
}

/**
 * Whether a job's statement verifies (YGG1 1.3 §6.3; review finding R2-I1): signed by a member of
 * the verified log, the job's creator, or by the server for a job it started in an open project,
 * for the targets and parameters the server lists, which the page shows. `verified: false` carries
 * why.
 */
export const jobStatementQuery = (projectId: string, job: JobDetail) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "jobs", job.id, "statement", job.updated],
    queryFn: async ({ client }): Promise<{ verified: boolean; reason?: string }> => {
      await client.ensureQueryData(projectKeysQuery(projectId));
      const result = await keyWorker().checkJobStatement(
        projectId,
        {
          id: job.id,
          processorId: job.processor,
          targets: job.targets.map(({ kind, id }) => ({ kind, id })),
          parameters: job.parameters
            ? {
                id: job.parameters.id,
                epoch: job.parameters.epoch,
                ciphertext: fromBase64(job.parameters.ciphertext),
              }
            : null,
        },
        job.statement
          ? {
              statement: fromBase64(job.statement.statement),
              signature: fromBase64(job.statement.signature),
            }
          : null,
      );
      if ("error" in result) return { verified: false, reason: result.error };
      // The project's ID: the server started it in an open project, under the escrow signer that
      // the verified log names (YGG1 1.14; an end-to-end encrypted log has none).
      if (result.signer !== projectId && result.signer !== job.createdBy) {
        return { verified: false, reason: "not-the-creator" };
      }
      return { verified: true };
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/** A job's log lines and failure details, opened in the worker. */
export const jobLogQuery = (projectId: string, job: JobDetail) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "jobs", job.id, "log", job.updated],
    queryFn: async ({ client }): Promise<JobLog> => {
      await client.ensureQueryData(projectKeysQuery(projectId));
      const lines: Schemas["JobLogOut"][] = [];
      let after: number | undefined;
      for (;;) {
        const page = unwrap(
          await api.GET("/v1/projects/{project_id}/jobs/{job_id}/logs", {
            params: {
              path: { project_id: projectId, job_id: job.id },
              query: { after, limit: 1000 },
            },
          }),
        );
        lines.push(...page.items);
        if (page.next === null) break;
        after = page.next;
      }
      const sealed = lines.map((line) => sealedEntry(line.id, line.content));
      if (job.error) sealed.push(sealedEntry(job.error.id, job.error.content));
      const opened =
        sealed.length > 0
          ? await keyWorker().openJobLogs(
              projectId,
              {
                id: job.id,
                processor: job.processor,
                statementHash: job.statement
                  ? statementHash(fromBase64(job.statement.statement))
                  : null,
              },
              sealed,
            )
          : [];
      const entries = lines.map((line, i) => ({
        seq: line.seq,
        time: line.time,
        opened: opened[i] ?? { id: line.id, error: "missing" },
      }));
      let progress: number | undefined;
      for (const { opened: one } of entries) {
        if ("entry" in one && one.entry.progress !== undefined) progress = one.entry.progress;
      }
      return { lines: entries, progress, error: job.error ? opened.at(-1) : undefined };
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/**
 * A processor's served descriptor checked against its signed `processor` record in the verified
 * log (`checkServedDescriptor`). A registration the log does not hold yet re-reads the log once.
 */
export const descriptorCheckQuery = (projectId: string, processor: Processor) =>
  queryOptions({
    queryKey: [
      ...KEYED,
      projectId,
      "processors",
      processor.id,
      "check",
      processor.descriptorBytes ?? null,
      // The check compares the served document too: a document served later with the same
      // bytes is checked again, never taken from an earlier check (review finding R1-M4).
      processor.descriptorDocument,
    ],
    queryFn: async ({ client }): Promise<DescriptorCheck> => {
      const signedIn = async (fresh: boolean) => {
        const { log } = await client.fetchQuery({
          ...projectKeysQuery(projectId),
          ...(fresh && { staleTime: 0 }),
        });
        return log && log.alert === null
          ? log.processors.find((p) => p.id === processor.id)
          : undefined;
      };
      const signed = (await signedIn(false)) ?? (await signedIn(true));
      return checkServedDescriptor(processor, signed);
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/** The processor's descriptor as its signed record allows: refuses one that does not check. */
export async function verifiedDescriptor(
  queryClient: QueryClient,
  projectId: string,
  processor: Processor,
): Promise<ProcessorDescriptor> {
  const check = await queryClient.fetchQuery(descriptorCheckQuery(projectId, processor));
  if (check.status !== "verified") {
    throw new ProcessorTrustError(
      "descriptor-unverified",
      `the processor's descriptor is ${check.status === "mismatch" ? "not the one signed" : "unverified"}`,
    );
  }
  return check.descriptor;
}

async function refresh(queryClient: QueryClient, projectId: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: processorsQuery(projectId).queryKey }),
    queryClient.invalidateQueries({ queryKey: ["projects", projectId, "jobs"] }),
    queryClient.invalidateQueries({ queryKey: ["projects", projectId, "audit"] }),
  ]);
}

export interface Registration {
  /** The manifest entry (the server's copy) the processor is registered for. */
  readonly entry: ManifestProcessor;
  /** The manifest's tasks, which the entry's bindings must fit. */
  readonly tasks: readonly TaskRef[];
  /** The manifest's modality entries, which a series output's binding names (1.28.0). */
  readonly modalities?: readonly ModalityRef[];
  /** The descriptor file the admin chose: its access, hash and document are what is signed. */
  readonly descriptor: ParsedDescriptor;
  readonly keys: PublicKeys;
  /** The admin confirmed that a full-project processor receives the project key. */
  readonly confirmedFullProject: boolean;
}

export interface Registered {
  readonly processor: Processor;
  readonly token: string;
}

/**
 * Registers a processor for the manifest entry `entry` with its signed `processor` record (a
 * registration ID chosen here); a processor with full-project access then receives the current
 * epoch key. The token is in the result only.
 *
 * Nothing is signed unless the entry fits the local descriptor file (a server that flips the
 * entry's access is refused here) and full-project access was confirmed; nothing is wrapped
 * unless the server's copy of the registration is the one signed.
 */
export async function register(
  queryClient: QueryClient,
  projectId: string,
  { entry, tasks, modalities = [], descriptor, keys, confirmedFullProject }: Registration,
): Promise<Registered> {
  const problems = registrationProblems(
    descriptor.descriptor,
    entry,
    tasks,
    confirmedFullProject,
    modalities,
  );
  if (problems.some((problem) => problem.code === "confirm-full-project")) {
    throw new ProcessorTrustError(
      "confirmation-required",
      "full-project access needs the admin's confirmation",
    );
  }
  if (problems.length > 0) {
    throw new ProcessorTrustError(
      "registration-refused",
      `the manifest entry does not fit the descriptor file: ${problems.map((p) => p.code).join(", ")}`,
    );
  }
  const entryId = entry.id;
  const { access } = descriptor.descriptor;
  const registered = await onLatestLog(queryClient, projectId, async () => {
    const record = await keyWorker().signLogRecord(projectId, {
      type: "processor",
      processorId: uuidv7(),
      entryId,
      descriptorSha256: descriptor.sha256,
      x25519: fromBase64(keys.x25519),
      ed25519: fromBase64(keys.ed25519),
      access,
    });
    return unwrap(
      await api.POST("/v1/projects/{project_id}/processors", {
        params: path(projectId),
        body: {
          processor: entryId,
          descriptor:
            descriptor.descriptor as unknown as Schemas["RegistrationRequest"]["descriptor"],
          descriptorBytes: toBase64(descriptor.bytes),
          publicKeys: keys,
          access,
          signed: signed(record),
        },
      }),
    );
  });
  const processor = await queryClient.fetchQuery({
    queryKey: [...processorsQuery(projectId).queryKey, registered.processor.id],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/processors/{processor_id}", {
          params: processorPath(projectId, registered.processor.id),
        }),
      ),
  });
  const served = await checkServedDescriptor(processor, {
    entryId,
    access,
    descriptorSha256: descriptor.sha256,
  });
  if (served.status !== "verified") {
    await refresh(queryClient, projectId);
    throw new ProcessorTrustError(
      "served-mismatch",
      "the server's copy of the registration is not the one signed",
    );
  }
  // Where the server holds the project key it gave it to the processor as it registered it.
  if (access === "full-project" && !processor.holdsKey) {
    await shareKey(queryClient, projectId, registered.processor.id);
  }
  await refresh(queryClient, projectId);
  return { processor, token: registered.token };
}

/** Wraps the current epoch key to a full-project processor (after registering or a rotation). */
export async function shareKey(
  queryClient: QueryClient,
  projectId: string,
  processorId: string,
): Promise<void> {
  await onLatestLog(queryClient, projectId, async () => {
    const wrap = await keyWorker().wrapForProcessor(projectId, processorId);
    return unwrap(
      await api.POST("/v1/projects/{project_id}/processors/{processor_id}/wrap", {
        params: processorPath(projectId, processorId),
        body: { epoch: wrap.epoch, key: toBase64(wrap.key) },
      }),
    );
  });
  await refresh(queryClient, projectId);
}

/** A new token; the previous one stops working at once. */
export async function rotateToken(
  queryClient: QueryClient,
  projectId: string,
  processorId: string,
): Promise<string> {
  const { token } = unwrap(
    await api.POST("/v1/projects/{project_id}/processors/{processor_id}/token", {
      params: processorPath(projectId, processorId),
    }),
  );
  await refresh(queryClient, projectId);
  return token;
}

/** Revokes the processor at once: no token, open jobs cancelled. Final. */
export async function revoke(
  queryClient: QueryClient,
  projectId: string,
  processorId: string,
): Promise<void> {
  unwrap(
    await api.DELETE("/v1/projects/{project_id}/processors/{processor_id}/token", {
      params: processorPath(projectId, processorId),
    }),
  );
  await refresh(queryClient, projectId);
}

/**
 * Takes the processor out of the signed log (revoking it too). For full-project access the
 * epoch rotates in the same request, so it holds no current key.
 */
export async function removeProcessor(
  queryClient: QueryClient,
  projectId: string,
  processorId: string,
): Promise<void> {
  await onLatestLog(queryClient, projectId, async () => {
    const { removal, rotation } = await keyWorker().removeProcessor(projectId, processorId);
    return unwrap(
      await api.POST("/v1/projects/{project_id}/removals", {
        params: path(projectId),
        body: {
          record: signed(removal),
          rotation: rotation && {
            record: signed(rotation.record),
            chain: toBase64(rotation.chain),
            wraps: rotation.wraps.map((w) => ({
              recipientId: w.recipientId,
              key: toBase64(w.key),
            })),
            ...(rotation.escrow && { escrow: toBase64(rotation.escrow) }),
          },
        },
      }),
    );
  });
  await refresh(queryClient, projectId);
  await queryClient.invalidateQueries({ queryKey: projectKeysQuery(projectId).queryKey });
}

/**
 * What a job of `processor` on `targets` will receive: its inputs, each verified in the
 * worker to lie inside its target, from the descriptor the admin signed; what did not verify is
 * left out and listed. The run dialog shows it before the member confirms.
 */
export async function jobScope(
  queryClient: QueryClient,
  projectId: string,
  processor: Processor,
  targets: readonly JobTarget[],
): Promise<JobScope> {
  // The inputs come from the descriptor the admin signed, never from the server's copy alone:
  // a server that widened it would otherwise be granted more keys.
  const descriptor = await verifiedDescriptor(queryClient, projectId, processor);
  await queryClient.ensureQueryData(projectKeysQuery(projectId));
  const manifest = await verifiedManifest(queryClient, projectId);
  const types = new Map((manifest.tasks ?? []).map((task) => [task.id, task.type]));
  // The input bindings of the processor's entry in the verified manifest (contracts 1.34.0).
  const entry = manifest.processors?.find((e) => e.id === processor.processor);
  return jobInputs(projectId, descriptor, targets, { types, entry });
}

/**
 * Creates a job of `processor` on `targets`: the inputs' keys granted (per-job access) and the
 * parameters sealed to it. Retries once on a lost race with an epoch rotation. `scope` is what
 * the member was shown (`jobScope`); without it the scope is worked out here.
 */
export async function runJob(
  queryClient: QueryClient,
  projectId: string,
  processor: Processor,
  targets: readonly JobTarget[],
  parameters: Readonly<Record<string, unknown>>,
  scope?: JobScope,
  trigger?: "on-upload",
): Promise<Schemas["JobOut"]> {
  const { job } = await createJob(queryClient, projectId, processor, targets, parameters, scope, {
    trigger,
  });
  return job;
}

/** A job created, with the parameters' object (an interactive session's key derives from it). */
export interface CreatedJob {
  readonly job: Schemas["JobOut"];
  readonly parameters: { readonly id: string; readonly epoch: number };
}

/**
 * Creates a job as `runJob` does, or (`session`) an interactive session
 * (`specs/processor/api-v1.md` §6): a job of an interactive processor on one series that the
 * member works with through `InteractiveSession`.
 */
export async function createJob(
  queryClient: QueryClient,
  projectId: string,
  processor: Processor,
  targets: readonly JobTarget[],
  parameters: Readonly<Record<string, unknown>>,
  scope?: JobScope,
  { session = false, trigger }: { session?: boolean; trigger?: "on-upload" | undefined } = {},
): Promise<CreatedJob> {
  let sealedRef: { id: string; epoch: number } | undefined;
  const text = new TextEncoder().encode(JSON.stringify(parameters));
  // Also checks the served descriptor: an unverified processor cannot run.
  const { inputs } = scope ?? (await jobScope(queryClient, projectId, processor, targets));
  const created = await onLatestLog(queryClient, projectId, async () => {
    const worker = keyWorker();
    let grants: Schemas["KeyGrant"][] | undefined;
    if (processor.access === "per-job") {
      // Only what verified to lie inside the targets (`jobInputs`): never a listed object alone.
      grants = (await worker.grantKeys(projectId, processor.id, inputs)).map((grant) => ({
        object: grant.object,
        epoch: grant.epoch,
        key: toBase64(grant.key),
      }));
    }
    // The job's ID, chosen here: its parameters are bound to it (YGG1 1.2 §4.2), so the server
    // cannot attach them to another job (review finding G2-L3).
    const jobId = uuidv7();
    const sealed = await worker.sealJobParameters(projectId, processor.id, jobId, text);
    // The run the job belongs to: the same tag for this processor entry's jobs with the same
    // parameters, which the server compares without reading them (contracts 1.54.0). A session
    // writes no proposals of a run.
    const runTag = session
      ? undefined
      : await worker.jobRunTag(
          projectId,
          new TextEncoder().encode(canonicalJson([processor.processor, parameters])),
        );
    sealedRef = { id: sealed.id, epoch: sealed.epoch };
    // The member's statement of the job (YGG1 1.3 §6.3): the processor refuses a job no member
    // signed as its lease states it (review finding R1-M3).
    const statement = await worker.signJobStatement(projectId, {
      jobId,
      processorId: processor.id,
      targets: targets.map(({ kind, id }) => ({ kind, id })),
      parameters: { id: sealed.id, epoch: sealed.epoch, ciphertext: sealed.ciphertext },
      grants: grants ? grants.map((grant) => ({ ...grant, key: fromBase64(grant.key) })) : null,
    });
    return unwrap(
      await api.POST("/v1/projects/{project_id}/jobs", {
        params: path(projectId),
        body: {
          id: jobId,
          processor: processor.id,
          targets: targets.map(({ kind, id }) => ({ kind, id })),
          ...(grants && { grants }),
          parameters: {
            id: sealed.id,
            epoch: sealed.epoch,
            key: toBase64(sealed.key),
            ciphertext: toBase64(sealed.ciphertext),
          },
          statement: {
            statement: toBase64(statement.statement),
            signature: toBase64(statement.signature),
          },
          ...(session && { session: true }),
          ...(runTag && { runTag }),
          // One on-upload job per processor and target, kept by the server (§39).
          ...(trigger && { trigger }),
        },
      }),
    );
  });
  await queryClient.invalidateQueries({ queryKey: ["projects", projectId, "jobs"] });
  if (!sealedRef) throw new Error("the parameters were not sealed");
  return { job: created, parameters: sealedRef };
}

export async function cancelJob(
  queryClient: QueryClient,
  projectId: string,
  jobId: string,
): Promise<void> {
  unwrap(
    await api.POST("/v1/projects/{project_id}/jobs/{job_id}:cancel", {
      params: { path: { project_id: projectId, job_id: jobId } },
    }),
  );
  await queryClient.invalidateQueries({ queryKey: ["projects", projectId, "jobs"] });
}
