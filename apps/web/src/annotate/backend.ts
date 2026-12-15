/** The task panel's `Backend`: the annotation API and the worker's device drafts. */
import type { QueryClient } from "@tanstack/react-query";
import type { AnnotationPayload } from "@yggdrasil/specs";
import { isTransient } from "@yggdrasil/upload/retry";
import { ApiError } from "../api/client.ts";
import { KEYED, keyWorker } from "../crypto/keys.ts";
import { registry } from "../plugins.ts";
import { projectKeysQuery } from "../projects/data.ts";
import {
  createAnnotation,
  deleteAnnotation,
  fetchAnnotation,
  fetchMine,
  isMine,
  type OpenedAnnotation,
  reviseAnnotation,
  setStatus,
} from "./api.ts";
import { type Backend, SaveError, type ServerAnnotation, type SlotInfo } from "./session.ts";
import type { SyncIo } from "./sync.ts";
import { transientKind } from "./syncState.ts";

/** Problems meaning the server's annotation is not the one the save was made on. */
const CONFLICTS = new Set([
  "revision-conflict",
  "annotation-exists",
  "id-taken",
  "invalid-transition",
]);

/**
 * An annotation as the session holds it: its body, or for a shape (`shape`) its whole payload,
 * the value of a shape's slot.
 */
export function serverAnnotation(
  { row, body, payload }: OpenedAnnotation,
  shape = false,
): ServerAnnotation {
  return {
    id: row.id,
    revision: row.revision,
    status: row.status,
    body: shape ? payload : body,
    updatedAt: row.updatedAt,
    ...(row.provenance.derivedFrom && { derivedFrom: row.provenance.derivedFrom }),
  };
}

/** The payload a slot's value stands for. */
const payloadOf = (info: SlotInfo, value: object): AnnotationPayload =>
  info.shape === undefined
    ? {
        body: value as AnnotationPayload["body"],
        ...(info.selector && { selector: info.selector }),
      }
    : (value as AnnotationPayload);

/** The derived assets a payload's body references, as its type names them. */
function assetsOf(info: SlotInfo, payload: AnnotationPayload): readonly string[] {
  const type = registry.annotationType(info.type);
  return type?.assets?.(payload.body as never) ?? [];
}

/**
 * Whether the server refused the request itself, for good: a 4xx other than an ended session
 * (401), a timeout (408) or throttling (429), which a retry may get past. A 403 counts: the
 * reader's permissions changed, and only an admin can change them back.
 */
export function refused(error: ApiError): boolean {
  return error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);
}

function saveError(error: unknown): SaveError {
  if (error instanceof SaveError) return error;
  if (isTransient(error)) return new SaveError(transientKind(error), String(error));
  if (error instanceof ApiError) {
    if (error.status === 404 || CONFLICTS.has(error.slug)) {
      return new SaveError("conflict", error.message);
    }
    return new SaveError(error.slug || `http-${error.status}`, error.message, refused(error));
  }
  return new SaveError("error", String(error));
}

async function mapped<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    throw saveError(error);
  }
}

/**
 * The session's backend: the API, and the device drafts. `session` is the reader's annotation
 * session at the time of each write (none outside annotation mode), which revisions name.
 */
export function apiBackend(
  queryClient: QueryClient,
  projectId: string,
  userId: string,
  session: () => string | undefined = () => undefined,
): Backend {
  const worker = keyWorker();
  return {
    create: (info, id, value, status, derivedFrom, options) =>
      mapped(async () => {
        const payload = payloadOf(info, value);
        return serverAnnotation(
          await createAnnotation(queryClient, projectId, {
            id,
            task: info.taskRef,
            type: info.type,
            target: info.target,
            payload,
            status,
            assets: assetsOf(info, payload),
            derivedFrom,
            keepalive: options?.keepalive,
            session: session(),
            ...(info.frame !== undefined && { frame: info.frame }),
            ...(info.reading === 2 && { reading: 2 }),
          }),
          info.shape !== undefined,
        );
      }),
    revise: (info, server, value, status, derivedFrom, options) =>
      mapped(async () => {
        const payload = payloadOf(info, value);
        return serverAnnotation(
          await reviseAnnotation(queryClient, projectId, {
            id: server.id,
            revision: server.revision + 1,
            task: info.taskRef,
            target: info.target,
            payload,
            status,
            assets: assetsOf(info, payload),
            derivedFrom,
            keepalive: options?.keepalive,
            session: session(),
          }),
          info.shape !== undefined,
        );
      }),
    submit: (server) =>
      mapped(async () => {
        const row = await setStatus(
          queryClient,
          projectId,
          server.id,
          server.revision,
          "submitted",
        );
        return { ...server, status: row.status, updatedAt: row.updatedAt };
      }),
    remove: (server) =>
      mapped(async () => {
        try {
          await deleteAnnotation(projectId, server.id, session());
        } catch (error) {
          // Already gone (sent twice: by this page and a draft of it the background sync
          // replayed, or by another tab): what the reader asked for holds, no conflict.
          if (!(error instanceof ApiError && error.status === 404)) throw error;
        }
        // What view mode shows of the reader's work comes from the read annotations: not this one.
        void queryClient.invalidateQueries({ queryKey: [...KEYED, projectId, "annotations"] });
      }),
    fetchMine: (info, id) =>
      mapped(async () => {
        if (info.shape !== undefined) {
          const shape = await fetchAnnotation(projectId, id);
          return shape && isMine(shape.row, userId, info.taskId, info.target)
            ? serverAnnotation(shape, true)
            : null;
        }
        const mine = await fetchMine(
          projectId,
          userId,
          info.taskId,
          info.target,
          info.frame,
          info.reading,
        );
        return mine ? serverAnnotation(mine) : null;
      }),
    saveLocal: (id, text) => worker.saveAnnotationDraft(projectId, id, text),
    deleteLocal: (id) => worker.deleteAnnotationDraft(projectId, id),
  };
}

/** What the background sync reads and deletes on the device (`sync.ts`). */
export function syncIo(queryClient: QueryClient, backend: Backend, projectId: string): SyncIo {
  const worker = keyWorker();
  const keys = () => queryClient.ensureQueryData(projectKeysQuery(projectId));
  return {
    async loadAnswers() {
      await keys();
      return worker.loadAnnotationDrafts(projectId);
    },
    async loadMasks() {
      await keys();
      return worker.loadLabelmapDrafts(projectId);
    },
    deleteAnswer: (id) => worker.deleteAnnotationDraft(projectId, id),
    deleteMask: (id) => worker.deleteLabelmapDraft(projectId, id),
    fetchMine: (info, id) => backend.fetchMine(info, id),
  };
}
