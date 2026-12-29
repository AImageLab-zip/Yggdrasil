/**
 * Creating an export (spec §14, architecture §18): staged, since a large export carries millions
 * of key grants. This client picks the export's ID first (YGG1 1.2). The crypto worker seals the
 * parameters (`specs/export/parameters-v1`) as a `bound-export-parameters` small object, bound to
 * that ID and the destination, granted to the export worker for that export, and the page posts
 * the draft; then the worker grants each object's key for that export (`export-key-grant`) and
 * the page posts the inputs in batches; then, for the `host` destination, a new link token (and,
 * when the admin protects the link, a code) goes with its sealed copy; then the start. After the
 * start the export no longer needs the browser. With the parameters goes the export statement the
 * admin signs (YGG1 1.3): the export's ID, worker, destination, days and parameters. The export
 * worker refuses parameters and grants the server replays into another export or destination
 * (review finding G2-H2), and an export whose statement no admin signed as the lease states it,
 * such as one the server sends to another destination with parameters of its own (R1-H1).
 *
 * An interrupted creation leaves a draft: `resume` posts what the draft lacks (the inputs it holds
 * are read back, so nothing is granted twice), sets the link and starts it, on the worker and
 * destination this browser kept for it, never the server's (G2-M5); or the admin deletes it
 * (`cancelExport`). A draft not started within a day is deleted by the server.
 */
import type { QueryClient } from "@tanstack/react-query";
import { uuidv7 } from "@yggdrasil/crypto";
import { type ExportParameters, validate } from "@yggdrasil/specs";
import { coversSaved } from "../anonymize/stores.ts";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { keyWorker, toBase64 } from "../crypto/keys.ts";
import { folderNames } from "../folders/data.ts";
import { DATA_CHECK } from "../projects/dataCheck.tsx";
import { onLatestLog } from "../projects/members.ts";
import { verifiedTaskTypes } from "../projects/published.ts";
import {
  type Destination,
  type ExportRow,
  type Purpose,
  refreshExports,
  type SharedLink,
  setLink,
} from "./api.ts";
import {
  type CoverInput,
  CoversChanged,
  collectCovers,
  coversDigest,
  coversParameter,
} from "./covers.ts";
import {
  type AnnotationChoice,
  collectInputs,
  collectProcessLog,
  type ExportInput,
  type ExportScope,
  type LogInput,
} from "./inputs.ts";
import type { Resolved } from "./selection.ts";

const PARAMETERS = "urn:ygg:schema:export:parameters:1";
/** At most this many objects per `inputs` request (the server's limit). */
export const INPUT_BATCH = 10_000;
/** Keys granted per call to the worker, so progress moves. */
const GRANT_BATCH = 1_000;

export interface ExportOptions {
  /** `sharing` only once the admin ticked the statement that the data was checked. */
  readonly purpose: Purpose;
  readonly worker: string;
  readonly destination: Destination;
  readonly days: number;
  readonly parameters: ExportParameters;
  /** Protect the link with a code (host destination). */
  readonly protectLink: boolean;
  /** Include the readers' process log (spec §12): every batch of the project's. */
  readonly processLog?: boolean;
  /**
   * The covered parts of the pictures (spec §7): black, or (an internal release) as they are.
   */
  readonly covers: "apply" | "leave";
  /** To share, resting on every picture having been looked at rather than on the statement. */
  readonly lookedThrough?: boolean;
}

export type Phase = "collect" | "draft" | "inputs" | "link" | "start";

export interface Progress {
  readonly phase: Phase;
  readonly done: number;
  readonly total: number;
}

/**
 * The server's draft names another worker or destination than the one this browser started
 * (review finding G2-M5): resuming would grant keys where the admin did not confirm.
 */
export class DraftMismatch extends Error {
  constructor() {
    super("the draft names another worker or destination than the one started here");
    this.name = "DraftMismatch";
  }
}

export class InvalidParameters extends Error {
  constructor(readonly detail: string) {
    super(`the export parameters are not valid: ${detail}`);
    this.name = "InvalidParameters";
  }
}

/** The parameters as the worker reads them, checked against their schema. */
export function checkedParameters(parameters: ExportParameters): Uint8Array {
  const result = validate(PARAMETERS, parameters);
  if (!result.ok) {
    const [first] = result.errors;
    throw new InvalidParameters(`${first?.instancePath || "/"} ${first?.message ?? ""}`);
  }
  return new TextEncoder().encode(JSON.stringify(parameters));
}

const exportPath = (projectId: string, exportId: string) => ({
  path: { project_id: projectId, export_id: exportId },
});

/** The IDs a draft already holds. */
async function heldInputs(projectId: string, exportId: string): Promise<Set<string>> {
  const held = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = unwrap(
      await api.GET("/v1/projects/{project_id}/exports/{export_id}", {
        params: { ...exportPath(projectId, exportId), query: { after, limit: 1000 } },
      }),
    );
    for (const input of page.inputs) held.add(input.id);
    if (page.next === null) return held;
    after = page.next;
  }
}

/** Grants `inputs` to the worker and posts them, in batches. */
async function postInputs(
  projectId: string,
  workerId: string,
  exportId: string,
  inputs: readonly (ExportInput | LogInput | CoverInput)[],
  progress: (p: Progress) => void,
): Promise<void> {
  const worker = keyWorker();
  let batch: Schemas["ExportInputIn"][] = [];
  let done = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    unwrap(
      await api.POST("/v1/projects/{project_id}/exports/{export_id}/inputs", {
        params: exportPath(projectId, exportId),
        body: { inputs: batch },
      }),
    );
    done += batch.length;
    batch = [];
    progress({ phase: "inputs", done, total: inputs.length });
  };
  progress({ phase: "inputs", done, total: inputs.length });
  for (let at = 0; at < inputs.length; at += GRANT_BATCH) {
    const slice = inputs.slice(at, at + GRANT_BATCH);
    const grants = await worker.grantExportKeys(
      projectId,
      workerId,
      exportId,
      slice.map((input) => input.ref),
    );
    slice.forEach((input, i) => {
      const grant = grants[i];
      if (!grant) throw new Error("a grant is missing");
      batch.push({
        kind: input.kind,
        id: input.ref.id,
        epoch: grant.epoch,
        grant: toBase64(grant.key),
        ...("revision" in input && input.revision !== undefined && { revision: input.revision }),
      });
    });
    if (batch.length >= INPUT_BATCH) await flush();
  }
  await flush();
}

/** Sets the link (host destination) and starts the export. */
async function finish(
  queryClient: QueryClient,
  projectId: string,
  exportId: string,
  destination: Destination,
  protect: boolean,
  progress: (p: Progress) => void,
  stated = false,
): Promise<{ row: ExportRow; link: SharedLink | null }> {
  let link: SharedLink | null = null;
  if (destination === "host") {
    progress({ phase: "link", done: 0, total: 1 });
    link = await setLink(queryClient, projectId, exportId, { protect });
  }
  progress({ phase: "start", done: 0, total: 1 });
  const row = unwrap(
    await api.POST("/v1/projects/{project_id}/exports/{export_id}:start", {
      params: exportPath(projectId, exportId),
      ...(stated && { body: { dataCheck: DATA_CHECK } }),
    }),
  );
  await refreshExports(queryClient, projectId);
  return { row, link };
}

/** An export of a dataset snapshot: its ID, and how its objects are worked out. */
export interface SnapshotSource {
  readonly id: string;
  readonly collect: (progress: (done: number) => void) => Promise<ExportScope>;
}

export interface Creation {
  readonly resolved: Resolved;
  readonly choice: AnnotationChoice;
  readonly options: ExportOptions;
  readonly progress: (p: Progress) => void;
  /**
   * Called with the export's ID, and the digest of the boxes it applies, before the draft is posted, so the page keeps it (with the
   * options) and can resume it after an interruption.
   */
  readonly onDraft: (exportId: string, covers: string | undefined) => void;
  /** The scope the admin was shown; worked out again when absent. */
  readonly scope?: ExportScope;
  /** Export this snapshot instead of `resolved` and `choice`. */
  readonly snapshot?: SnapshotSource;
}

export interface Created {
  readonly row: ExportRow;
  /** The link and its code, shown once the export started (the sealed copy keeps both). */
  readonly link: SharedLink | null;
  readonly scope: ExportScope;
}

/**
 * The release's title sealed for the project's admins (a `project-text` small object under a
 * fresh ID), so the Releases list can name it; none without a title.
 */
async function sealTitle(
  projectId: string,
  title: string | undefined,
): Promise<Schemas["EncryptedText"] | undefined> {
  if (!title) return undefined;
  const id = uuidv7();
  const { epoch, sealed } = await keyWorker().sealSmall(
    projectId,
    { context: { type: "project-text" }, objectId: id },
    new TextEncoder().encode(title),
  );
  return { id, epoch, enc: toBase64(sealed) };
}

/** Creates, fills and starts an export. */
export async function createExport(
  queryClient: QueryClient,
  projectId: string,
  { resolved, choice, options, progress, onDraft, scope: shown, snapshot }: Creation,
): Promise<Created> {
  const internal = options.purpose === "internal";
  // The archive says it too: the worker writes it in the export manifest. A worker cannot open
  // the folders' names either; one that predates them ignores the texts it does not look up.
  const texts = { ...(await folderNames(queryClient, projectId)), ...options.parameters.texts };
  progress({ phase: "collect", done: 0, total: 0 });
  await coversSaved(queryClient, projectId);
  const collected = (done: number) => progress({ phase: "collect", done, total: 0 });
  const scope =
    shown ??
    (snapshot
      ? await snapshot.collect(collected)
      : await collectInputs(projectId, resolved, choice, {
          types: await verifiedTaskTypes(queryClient, projectId),
          progress: collected,
        }));
  const apply = options.covers === "apply";
  const covers = await collectCovers(projectId, scope);
  const stated = await coversParameter(covers, apply);
  const plaintext = checkedParameters({
    ...options.parameters,
    ...(Object.keys(texts).length > 0 && { texts }),
    ...(internal && { internal }),
    ...stated,
  });
  progress({ phase: "draft", done: 0, total: 1 });
  // The ID comes first: the parameters and every grant are bound to it (YGG1 1.2).
  const exportId = uuidv7();
  onDraft(exportId, stated.covers?.apply ? stated.covers.sha256 : undefined);
  const draft = await onLatestLog(queryClient, projectId, async () => {
    const sealed = await keyWorker().sealExportParameters(
      projectId,
      options.worker,
      exportId,
      options.destination,
      options.days,
      plaintext,
    );
    const title = await sealTitle(projectId, options.parameters.card?.title);
    return unwrap(
      await api.POST("/v1/projects/{project_id}/exports", {
        params: { path: { project_id: projectId } },
        body: {
          id: exportId,
          purpose: options.purpose,
          ...(!internal &&
            (options.lookedThrough ? { lookedThrough: true } : { dataCheck: DATA_CHECK })),
          covers: options.covers,
          worker: options.worker,
          destination: options.destination,
          days: options.days,
          parameters: {
            id: sealed.id,
            epoch: sealed.epoch,
            key: toBase64(sealed.key),
            ciphertext: toBase64(sealed.ciphertext),
          },
          statement: {
            statement: toBase64(sealed.statement.statement),
            signature: toBase64(sealed.statement.signature),
          },
          ...(snapshot && { snapshot: snapshot.id }),
          ...(title && { title }),
        },
      }),
    );
  });
  if (draft.id !== exportId) throw new DraftMismatch();
  const logs = options.processLog ? await collectProcessLog(projectId) : [];
  await postInputs(
    projectId,
    options.worker,
    exportId,
    [...scope.inputs, ...(apply ? covers : []), ...logs],
    progress,
  );
  const { row, link } = await finish(
    queryClient,
    projectId,
    draft.id,
    options.destination,
    options.protectLink,
    progress,
  );
  return { row, link, scope };
}

/** What this browser kept of an interrupted creation (`PendingExport` of the form). */
export interface Started {
  readonly id: string;
  readonly worker: string;
  readonly destination: Destination;
  readonly protect: boolean;
  /** The process log was included (absent in drafts kept before). */
  readonly processLog?: boolean;
  /** The digest its sealed parameters state of the boxes it applies; absent: none. */
  readonly covers?: string;
}

/**
 * Resumes an interrupted creation of `draft` with the same selection: posts the inputs it lacks,
 * sets the link and starts it. `started` is what this browser kept when it started the export;
 * a server row naming another export, worker or destination is refused (`DraftMismatch`) before
 * anything is granted (review finding G2-M5).
 */
export async function resumeExport(
  queryClient: QueryClient,
  projectId: string,
  draft: ExportRow,
  started: Started,
  resolved: Resolved,
  choice: AnnotationChoice,
  progress: (p: Progress) => void,
  snapshot?: SnapshotSource,
  /** The admin states that the data was checked, where the release rested on looking. */
  stated = false,
): Promise<Created> {
  if (
    draft.id !== started.id ||
    draft.worker !== started.worker ||
    draft.destination !== started.destination ||
    (draft.snapshot ?? null) !== (snapshot?.id ?? null)
  ) {
    throw new DraftMismatch();
  }
  progress({ phase: "collect", done: 0, total: 0 });
  await coversSaved(queryClient, projectId);
  const collected = (done: number) => progress({ phase: "collect", done, total: 0 });
  const scope = snapshot
    ? await snapshot.collect(collected)
    : await collectInputs(projectId, resolved, choice, {
        types: await verifiedTaskTypes(queryClient, projectId),
        progress: collected,
      });
  // The parameters are sealed: boxes drawn, moved or removed since cannot be told to the worker.
  const covers = draft.covers === "leave" ? [] : await collectCovers(projectId, scope);
  if ((covers.length > 0 ? await coversDigest(covers) : undefined) !== started.covers) {
    throw new CoversChanged();
  }
  const held = await heldInputs(projectId, draft.id);
  const logs = started.processLog ? await collectProcessLog(projectId) : [];
  const missing = [...scope.inputs, ...covers, ...logs].filter((input) => !held.has(input.ref.id));
  await postInputs(projectId, started.worker, started.id, missing, progress);
  const { row, link } = await finish(
    queryClient,
    projectId,
    started.id,
    started.destination,
    started.destination === "host" && started.protect,
    progress,
    stated,
  );
  return { row, link, scope };
}
