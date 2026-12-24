/**
 * Annotations on the page (spec §6, §12): the reader's and others' annotations of a patient with
 * their payloads decrypted in the worker, the progress counts and the "next item" queue, and the
 * writes the task panel makes. Payloads are `annotation-payload` small objects bound to the
 * annotation ID, the revision, the target and the task ref (specs/ygg1 §4.1, YGG1 1.1), sealed
 * under the current epoch.
 */

import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { RpcError } from "@yggdrasil/plugin-api/rpc";
import type { AnnotationOrigin, AnnotationPayload, ConsensusRule } from "@yggdrasil/specs";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import type { Authorship } from "../crypto/data.ts";
import { KEYED, keyWorker, toBase64 } from "../crypto/keys.ts";
import type { EncryptedPayload } from "../crypto/service.ts";
import { checkId } from "../data/verify.ts";
import { isVisitor, projectKeysQuery, projectQuery } from "../projects/data.ts";

export type Annotation = Schemas["AnnotationOut"];
export type AnnotationStatus = Schemas["AnnotationStatus"];
export type Target = Schemas["Target"];
export type NextItem = Schemas["NextItem"];
export type ItemStage = Schemas["ItemStage"];

/** An annotation at its current revision, with its payload decrypted when that worked. */
export interface OpenedAnnotation {
  readonly row: Annotation;
  /** The payload's body; absent when the payload could not be opened (`error`). */
  readonly body?: object;
  /** The whole payload: the body and, for shapes, the selector. */
  readonly payload?: AnnotationPayload;
  readonly error?: string;
  /** For a processor's annotation, the registration whose output signature verified. */
  readonly signer?: string;
  /**
   * For a member's annotation, whether its current revision is signed by who the row says wrote
   * it (YGG1 1.7 §6.5); a revision that is not is shown as "author not verified".
   */
  readonly authorship?: Authorship;
  /**
   * Shown to a visitor of a demo project as the project publishes it (spec §9): taken on the
   * server's word, not verified against the log, its author a pseudonym.
   */
  readonly published?: true;
}

/** Whether a member's annotation's author is not verified (YGG1 1.7 §6.5). */
export function authorUnverified(item: OpenedAnnotation): boolean {
  return item.authorship !== undefined && !item.authorship.verified;
}

const PAGE = 500;

async function listAnnotations(
  projectId: string,
  query: { patientId?: string; targetId?: string; task?: string },
): Promise<Annotation[]> {
  const items: Annotation[] = [];
  let cursor: string | null = null;
  do {
    const page: Schemas["AnnotationPage"] = unwrap(
      await api.GET("/v1/projects/{project_id}/annotations", {
        params: {
          path: { project_id: projectId },
          query: { ...query, limit: PAGE, ...(cursor && { cursor }) },
        },
      }),
    );
    // A processor's answers a dataset's import superseded stay on the server, out of sight.
    items.push(...page.items.filter((item) => !item.superseded));
    cursor = page.next;
  } while (cursor);
  return items;
}

/**
 * Whether an annotation is imported: a dataset's own answer brought in with `ygg annotate`
 * (envelope `dataset`, specs 1.66.0). It is a member's annotation (the importer signed it), shown
 * as the dataset's, and no reading: annotators start from it as from a processor's proposal.
 */
export function isImported(row: Pick<Annotation, "dataset">): boolean {
  return typeof row.dataset === "string" && row.dataset !== "";
}

/**
 * Where an imported annotation was made (payload `origin`, contracts 1.79.0): only on imported
 * ones, and only while the importer's signature, which covers it, verifies.
 */
export function originOf(
  item: Pick<OpenedAnnotation, "row" | "payload" | "authorship">,
): AnnotationOrigin | undefined {
  const verified = item.authorship === undefined || item.authorship.verified;
  return isImported(item.row) && verified ? item.payload?.origin : undefined;
}

/**
 * Whether an annotation is ground truth, made and accepted for everyone: a dataset's imported
 * answer (`isImported`), or a processor's output its task takes as it is (`autoAccept`, written
 * `submitted` rather than `proposal`). It shows as an answer, never as a proposal to decide on.
 */
export function isGroundTruth(
  row: Pick<Annotation, "dataset" | "status"> & {
    provenance: Pick<Annotation["provenance"], "actor">;
  },
): boolean {
  return (
    isImported(row) || (row.provenance.actor.kind === "processor" && row.status === "submitted")
  );
}

/** Who wrote an annotation's current revision: a member (`user`) or a processor. */
export function writerOf(provenance: Annotation["provenance"]): "member" | "processor" {
  return provenance.actor.kind === "user" ? "member" : "processor";
}

/**
 * What the worker needs to open a row's current payload: what it is bound to, who wrote it and,
 * for a processor, the manifest entry whose registered processors may have signed it.
 */
export function encryptedPayload({
  id,
  revision,
  target,
  task,
  provenance,
  payload,
  consensus,
  dataset,
}: Annotation): EncryptedPayload {
  const { actor } = provenance;
  return {
    id,
    revision,
    target,
    task,
    writer: writerOf(provenance),
    ...(actor.kind === "processor" && { processor: actor.id }),
    payload,
    ...(actor.kind === "user" && {
      // A consensus may be revised by any admin, an imported annotation by any member who may
      // import; a reader's revision is its author's, or the admin's whose manifest edit
      // migrated it.
      writtenBy: consensus || dataset ? null : (provenance.migratedBy ?? actor.id),
      author: actor.id,
      consensus: consensus ?? null,
      derivedFrom: provenance.derivedFrom ?? [],
    }),
  };
}

/** Decrypts the current payloads of `rows` in the worker; a bad one keeps its error. */
export async function openAnnotations(
  projectId: string,
  rows: readonly Annotation[],
): Promise<OpenedAnnotation[]> {
  if (rows.length === 0) return [];
  const opened = await keyWorker().openAnnotations(projectId, rows.map(encryptedPayload));
  return rows.map((row, i) => {
    const result = opened[i];
    if (!result || "error" in result) return { row, error: result?.error ?? "missing" };
    // A video frame's mask: the frame the server lists is the one its payload names
    // (the column is not bound into the ciphertext).
    if (row.frame !== undefined && row.frame !== null) {
      const selector = result.payload.selector;
      if (selector?.space !== "pixel" || (selector.frame ?? 0) !== row.frame) {
        return { row, error: "frame-mismatch" };
      }
    }
    return {
      row,
      body: result.payload.body,
      payload: result.payload,
      ...(result.signer && { signer: result.signer }),
      ...(result.authorship && { authorship: result.authorship }),
    };
  });
}

/** The live annotations of a patient, at every level below it, with their bodies decrypted. */
export const patientAnnotationsQuery = (projectId: string, patientId: string) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "annotations", "patient", patientId],
    queryFn: async ({ client }): Promise<OpenedAnnotation[]> => {
      // A visitor of a demo project reads what it publishes (spec §9); its own work stays in its
      // tab.
      const project = await client.ensureQueryData(projectQuery(projectId));
      await client.ensureQueryData(projectKeysQuery(projectId));
      const opened = await openAnnotations(
        projectId,
        await listAnnotations(projectId, { patientId }),
      );
      return isVisitor(project) ? opened.map((item) => ({ ...item, published: true })) : opened;
    },
    staleTime: 30_000,
  });

/** The task ID of an annotation's `task@version`. */
export function taskIdOf(task: string): string {
  return task.split("@")[0] ?? task;
}

/**
 * Whether `row` is `userId`'s live annotation of task `taskId` on `target`, by its columns. Its
 * payload is bound to the target and task ref the columns name (YGG1 1.1 §4.1), so one that also
 * opens is that slot's: the server cannot hand over the caller's annotation of another target or
 * task (review finding G2-L2).
 */
export function isMine(
  row: Annotation,
  userId: string,
  taskId: string,
  target: Target,
  frame?: number,
  reading?: 2,
): boolean {
  return (
    row.deletedAt === null &&
    (row.frame ?? undefined) === frame &&
    (row.reading === 2) === (reading === 2) &&
    !row.consensus &&
    row.provenance.actor.kind === "user" &&
    row.provenance.actor.id === userId &&
    row.target.kind === target.kind &&
    row.target.id === target.id &&
    taskIdOf(row.task) === taskId
  );
}

/** The caller's live annotation of `task` on `target` (of their `reading`), opened, or null. */
export async function fetchMine(
  projectId: string,
  userId: string,
  task: string,
  target: Target,
  frame?: number,
  reading?: 2,
): Promise<OpenedAnnotation | null> {
  const rows = await listAnnotations(projectId, { targetId: target.id, task });
  const mine = rows.find((row) => isMine(row, userId, task, target, frame, reading));
  if (!mine) return null;
  const [opened] = await openAnnotations(projectId, [mine]);
  return opened ?? null;
}

/**
 * Annotation `id` as the server has it now, opened; null once it is deleted or gone. An answer
 * for another annotation is refused (`SubstitutedRow`).
 */
export async function fetchAnnotation(
  projectId: string,
  id: string,
): Promise<OpenedAnnotation | null> {
  const result = await api.GET("/v1/projects/{project_id}/annotations/{annotation_id}", {
    params: { path: { project_id: projectId, annotation_id: id } },
  });
  if (result.response.status === 404) return null;
  const row = checkId("annotation", id, unwrap(result));
  if (row.deletedAt !== null) return null;
  const [opened] = await openAnnotations(projectId, [row]);
  return opened ?? null;
}

/**
 * The next target of the caller's queue after `after` (the current item's), or null. Once nothing
 * required is left after it, the queue offers optional work (`optional` on the item), unless
 * `optional` is false.
 */
export async function nextItem(
  projectId: string,
  after?: string,
  optional = true,
): Promise<NextItem | null> {
  const next = unwrap(
    await api.GET("/v1/projects/{project_id}/annotations/next", {
      params: {
        path: { project_id: projectId },
        query: { optional, ...(after && { after }) },
      },
    }),
  );
  return next.item;
}

/**
 * The caller's stage on item `targetId` of each split task with a correction stage (reader,
 * assigned corrector or neither, and how many readers the split gives it), as the server decides
 * who corrects it.
 */
export const itemStagesQuery = (projectId: string, targetId: string) =>
  queryOptions({
    queryKey: [projectId, "annotations", "stages", targetId],
    queryFn: async (): Promise<ItemStage[]> =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/annotations/stages", {
          params: { path: { project_id: projectId }, query: { target: [targetId] } },
        }),
      ).items,
    staleTime: 60_000,
  });

// --- Writes -------------------------------------------------------------------------------------

/**
 * The payload of revision `revision` of annotation `id`, sealed under the current epoch and bound
 * to its target and task ref (YGG1 1.1), so the server cannot re-target it, and signed by this
 * member (YGG1 1.7 §6.5) with its consensus rule and the annotations it was derived from.
 */
export async function sealPayload(
  projectId: string,
  input: Pick<
    WriteInput,
    "id" | "task" | "target" | "payload" | "consensus" | "derivedFrom" | "author"
  >,
  revision: number,
): Promise<Schemas["Payload"]> {
  const plaintext = new TextEncoder().encode(JSON.stringify(input.payload));
  const { epoch, sealed, signedBy } = await keyWorker().sealAnnotation(
    projectId,
    {
      annotationId: input.id,
      ...(input.author && { author: input.author }),
      revision,
      context: { targetKind: input.target.kind, targetId: input.target.id, task: input.task },
      consensus: input.consensus ?? null,
      derivedFrom: [...(input.derivedFrom ?? [])],
    },
    plaintext,
  );
  return {
    enc: toBase64(sealed),
    epoch,
    keyMode: "derived",
    signedBy: { user: signedBy.user, signature: toBase64(signedBy.signature) },
  };
}

export function isProblem(error: unknown, ...slugs: string[]): error is ApiError {
  return error instanceof ApiError && slugs.includes(error.slug);
}

/**
 * Whether a write failed because the project's key moved on: the server refused the epoch
 * (`stale-epoch`), or the worker saw objects of a later epoch than its verified log
 * (`epoch-behind`). Either way the keys are read again before the write is retried.
 */
export function isStaleEpoch(error: unknown): boolean {
  return (
    isProblem(error, "stale-epoch") || (error instanceof RpcError && error.code === "epoch-behind")
  );
}

/**
 * Runs a write that seals under the current epoch; after `stale-epoch` or `epoch-behind` (the
 * project's key rotated), re-reads the keys and runs it once more, sealing again.
 */
async function sealed<T>(
  queryClient: QueryClient,
  projectId: string,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!isStaleEpoch(error)) throw error;
    await queryClient.fetchQuery({ ...projectKeysQuery(projectId), staleTime: 0 });
    return write();
  }
}

export interface WriteInput {
  readonly id: string;
  /** `task@manifestVersion`. */
  readonly task: string;
  readonly type: string;
  readonly target: Target;
  /** The body, and the selector of a shape. */
  readonly payload: AnnotationPayload;
  readonly status: "draft" | "submitted";
  /** Derived assets the body references (a labelmap's mask). */
  readonly assets?: readonly string[];
  /**
   * Annotations it was made from (an edited processor proposal, the readers' annotations a
   * correction corrects, a consensus's inputs).
   */
  readonly derivedFrom?: readonly string[];
  /** How it was made: by hand (the default), or computed (a consensus by a rule). */
  readonly method?: "manual" | "automatic";
  /**
   * Writes a consensus with this rule (admins); `derivedFrom` names its inputs. A
   * revision of a consensus names its rule too: it is signed (YGG1 1.7 §6.5), not sent.
   */
  readonly consensus?: ConsensusRule;
  /**
   * The annotation's author when it is not the caller (a consensus another admin created, an
   * annotation an admin migrates): signed (YGG1 1.7 §6.5), not sent.
   */
  readonly author?: string;
  /** The video frame of a frame's mask, which its selector names too. */
  readonly frame?: number;
  /** 2: the reader's second reading of a hidden repeat item (create only). */
  readonly reading?: 2;
  /** The reader's annotation session it is written in (`recorder.ts`), while there is one. */
  readonly session?: string;
  /** A deleted annotation session of the reader's whose work this revision reverts (`history.ts`). */
  readonly reverts?: string;
  /** Sent so that it outlives the page (the tab is being hidden; bodies up to 64 KiB). */
  readonly keepalive?: boolean;
}

export async function createAnnotation(
  queryClient: QueryClient,
  projectId: string,
  input: WriteInput,
): Promise<OpenedAnnotation> {
  const row = await sealed(queryClient, projectId, async () =>
    unwrap(
      await api.POST("/v1/projects/{project_id}/annotations", {
        params: { path: { project_id: projectId } },
        ...(input.keepalive && { keepalive: true }),
        body: {
          id: input.id,
          task: input.task,
          type: input.type,
          target: input.target,
          status: input.status,
          provenance: {
            method: input.method ?? "manual",
            derivedFrom: [...(input.derivedFrom ?? [])],
          },
          payload: await sealPayload(projectId, input, 1),
          assets: [...(input.assets ?? [])],
          ...(input.consensus && { consensus: input.consensus }),
          ...(input.frame !== undefined && { frame: input.frame }),
          ...(input.session && { session: input.session }),
          reading: input.reading ?? 1,
        },
      }),
    ),
  );
  return { row, body: input.payload.body, payload: input.payload };
}

export async function reviseAnnotation(
  queryClient: QueryClient,
  projectId: string,
  input: Omit<WriteInput, "type"> & {
    readonly revision: number;
    /** Brings back a deleted annotation with this revision (deleted in an annotation session). */
    readonly undelete?: boolean;
  },
): Promise<OpenedAnnotation> {
  const row = await sealed(queryClient, projectId, async () => {
    const request = {
      params: { path: { project_id: projectId, annotation_id: input.id } },
      ...(input.keepalive && { keepalive: true }),
      body: {
        revision: input.revision,
        task: input.task,
        status: input.status,
        provenance: {
          method: input.method ?? "manual",
          derivedFrom: [...(input.derivedFrom ?? [])],
        },
        payload: await sealPayload(projectId, input, input.revision),
        assets: [...(input.assets ?? [])],
        ...(input.session && { session: input.session }),
        ...(input.reverts && { reverts: input.reverts }),
      },
    };
    return unwrap(
      input.undelete
        ? await api.POST("/v1/projects/{project_id}/annotations/{annotation_id}/undelete", request)
        : await api.POST(
            "/v1/projects/{project_id}/annotations/{annotation_id}/revisions",
            request,
          ),
    );
  });
  return { row, body: input.payload.body, payload: input.payload };
}

/** Submits a draft (its author; an admin, a consensus). */
export async function setStatus(
  queryClient: QueryClient,
  projectId: string,
  id: string,
  revision: number,
  status: "submitted",
): Promise<Annotation> {
  return sealed(queryClient, projectId, async () =>
    unwrap(
      await api.POST("/v1/projects/{project_id}/annotations/{annotation_id}/status", {
        params: { path: { project_id: projectId, annotation_id: id } },
        body: { status, revision },
      }),
    ),
  );
}

/**
 * Deletes an annotation (its author; an admin, a consensus). One deleted in the reader's annotation
 * session `session` comes back when that session is deleted or an earlier one restored.
 */
export async function deleteAnnotation(
  projectId: string,
  id: string,
  session?: string,
): Promise<void> {
  unwrap(
    await api.DELETE("/v1/projects/{project_id}/annotations/{annotation_id}", {
      params: {
        path: { project_id: projectId, annotation_id: id },
        ...(session && { query: { session } }),
      },
    }),
  );
}
