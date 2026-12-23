/**
 * Projects on the page: API queries, and the project keys held by the crypto worker. The page
 * fetches the signed log and the caller's wrap and hands them to the worker, which verifies and
 * opens them (`crypto/service.ts`); decrypted texts come back one object at a time.
 */
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import { fromBase64, KEYED, keyWorker } from "../crypto/keys.ts";
import type { LogEntryBytes, LogStatus } from "../crypto/service.ts";

export type Project = Schemas["ProjectOut"];
export type ProjectStatus = Schemas["ProjectStatus"];
export type EncryptedText = Schemas["EncryptedText"];
export type AuditEvent = Schemas["AuditEventOut"];

/** Small-object types of the texts this module opens (specs/ygg1 §4). */
export type TextType = "project-text" | "project-secret" | "audit-reason";

const PAGE = 1000;

/** Every page of a keyset-paginated list. */
export async function allPages<T, C>(
  page: (after: C | undefined) => Promise<T[]>,
  cursor: (last: T) => C,
  size: number,
  from?: C,
): Promise<T[]> {
  const items: T[] = [];
  let after = from;
  for (;;) {
    const batch = await page(after);
    items.push(...batch);
    const last = batch.at(-1);
    if (batch.length < size || !last) return items;
    after = cursor(last);
  }
}

export const projectsQuery = queryOptions({
  queryKey: ["projects"],
  queryFn: () =>
    allPages<Project, string>(
      async (after) =>
        unwrap(await api.GET("/v1/projects", { params: { query: { after, limit: 500 } } })),
      (project) => project.id,
      500,
    ),
});

/**
 * Whether the user visits the project as a demo account without being a member (spec §9): it
 * reads the project and its images, and annotates in this tab's memory only.
 */
export const isVisitor = (project: Pick<Project, "membership">): boolean =>
  project.membership?.role === "visitor";

export async function readProject(projectId: string): Promise<Project> {
  return unwrap(
    await api.GET("/v1/projects/{project_id}", { params: { path: { project_id: projectId } } }),
  );
}

export const projectQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId],
    queryFn: () => readProject(projectId),
  });

/** Projects the user was invited to and cannot open yet. */
export const invitationsQuery = queryOptions({
  queryKey: ["me", "invitations"],
  queryFn: async () => unwrap(await api.GET("/v1/me/invitations")),
});

export const sitesQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "sites"],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/sites", {
          params: { path: { project_id: projectId } },
        }),
      ),
  });

export const secretsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "secrets"],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/secrets", {
          params: { path: { project_id: projectId } },
        }),
      ),
  });

const AUDIT_PAGE = 100;

/**
 * The project's audit chain, newest first, a page at a time: long chains no longer load
 * whole. Each next page holds the events before the last one shown.
 */
export const auditQuery = (projectId: string) =>
  infiniteQueryOptions({
    queryKey: ["projects", projectId, "audit"],
    queryFn: async ({ pageParam }: { pageParam: number | undefined }) =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/audit", {
          params: {
            path: { project_id: projectId },
            query: { order: "desc", limit: AUDIT_PAGE, ...(pageParam && { before: pageParam }) },
          },
        }),
      ),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (page: AuditEvent[]) => {
      const last = page[page.length - 1];
      return page.length < AUDIT_PAGE || !last || last.seq <= 1 ? undefined : last.seq;
    },
  });

/** The project's latest event of `action`, or null; under the audit chain's query key. */
export const latestEventQuery = (projectId: string, action: Schemas["AuditAction"]) =>
  queryOptions({
    queryKey: ["projects", projectId, "audit", "latest", action],
    queryFn: async (): Promise<AuditEvent | null> => {
      const [event] = unwrap(
        await api.GET("/v1/projects/{project_id}/audit", {
          params: {
            path: { project_id: projectId },
            query: { order: "desc", action: [action], limit: 1 },
          },
        }),
      );
      return event ?? null;
    },
  });

/** The project's log from `after` on, as the worker takes it. */
export async function fetchLog(
  projectId: string,
  after: number,
  { invited = false }: { readonly invited?: boolean } = {},
): Promise<LogEntryBytes[]> {
  const path = { project_id: projectId };
  const entries = await allPages<Schemas["LogEntry"], number>(
    async (from) => {
      const query = { after: from, limit: PAGE };
      // An invitee, not a member yet, reads the same records through its invitation.
      return unwrap(
        invited
          ? await api.GET("/v1/me/invitations/{project_id}/log", { params: { path, query } })
          : await api.GET("/v1/projects/{project_id}/log", { params: { path, query } }),
      );
    },
    (entry) => entry.seq,
    PAGE,
    after,
  );
  return entries.map(({ seq, record, signature, loggedAt }) => ({
    seq,
    record: fromBase64(record),
    signature: fromBase64(signature),
    loggedAt,
  }));
}

export interface ProjectKeys {
  /** Null while the project's log has not started: a shell before its genesis record. */
  readonly log: LogStatus | null;
  /** Epochs whose keys the worker holds; empty before the project is keyed or wrapped to us. */
  readonly epochs: readonly number[];
}

/**
 * Verifies the project's log in the worker, then opens the caller's wrap there. A log alert
 * comes back in `log` and leaves the project without keys.
 */
export const projectKeysQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "keys"],
    queryFn: async ({ client }): Promise<ProjectKeys> => {
      const worker = keyWorker();
      // A visitor reads no log (its invitation records name members' emails): the server's key
      // and epoch public keys instead (`openVisit`).
      const project = await client.ensureQueryData(projectQuery(projectId)).catch(() => null);
      if (project && isVisitor(project)) {
        const visit = unwrap(
          await api.GET("/v1/projects/{project_id}/visit", {
            params: { path: { project_id: projectId } },
          }),
        );
        const log = await worker.openVisit(projectId, {
          root: fromBase64(visit.root),
          escrow: fromBase64(visit.escrow),
          epoch: visit.epoch,
          epochs: visit.epochs.map((entry) => ({
            epoch: entry.epoch,
            publicKey: fromBase64(entry.publicKey),
          })),
          manifest: visit.manifest && {
            version: visit.manifest.version,
            sha256: fromBase64(visit.manifest.sha256),
          },
          wrap: {
            epoch: visit.wrap.epoch,
            key: fromBase64(visit.wrap.key),
            chain: visit.wrap.chain.map((entry) => ({
              epoch: entry.epoch,
              key: fromBase64(entry.key),
            })),
          },
        });
        return { log, epochs: visit.epochs.map((entry) => entry.epoch) };
      }
      const after = await worker.logCursor(projectId);
      const entries = await fetchLog(projectId, after);
      // Nothing to verify or pin yet: the creator has not posted the genesis record.
      if (after === 0 && entries.length === 0) return { log: null, epochs: [] };
      const log = await worker.syncLog(projectId, after, entries);
      if (log.alert || log.epoch === 0) return { log, epochs: [] };
      let wrap: Schemas["EpochWrap"];
      try {
        wrap = unwrap(
          await api.GET("/v1/projects/{project_id}/wrap", {
            params: { path: { project_id: projectId } },
          }),
        );
      } catch (error) {
        if (error instanceof ApiError && error.slug === "no-wrap") return { log, epochs: [] };
        throw error;
      }
      const epochs = await worker.openWrap(projectId, {
        epoch: wrap.epoch,
        key: fromBase64(wrap.key),
        chain: wrap.chain.map((entry) => ({ epoch: entry.epoch, key: fromBase64(entry.key) })),
      });
      return { log, epochs };
    },
    // A wrap of an epoch the fetched log did not reach yet fails, and a log fetched while another
    // sync moved the head is `log-stale`: one retry re-reads the log.
    retry: 1,
    staleTime: 60_000,
  });

/**
 * The log of a project the user was invited to, verified and pinned in the worker before they
 * are a member (first contact, specs/ygg1 §14.2), so that the project safety codes the Projects
 * page shows for its admins bind that root (§15.1, review finding G2-H1). The invitee's client
 * continues from this head once admitted.
 */
export const invitationLogQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "invitation-log"],
    queryFn: async (): Promise<LogStatus | null> => {
      const worker = keyWorker();
      const after = await worker.logCursor(projectId);
      const entries = await fetchLog(projectId, after, { invited: true });
      if (after === 0 && entries.length === 0) return null;
      return worker.syncLog(projectId, after, entries);
    },
    // A log fetched while another sync moved the head is `log-stale`: one retry reads it again.
    retry: 1,
    staleTime: 60_000,
  });

/** The plaintext of an encrypted text of the project, once its keys are open. */
export const openedQuery = (projectId: string, text: EncryptedText, type: TextType) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "opened", type, text.id, text.epoch],
    queryFn: async ({ client }): Promise<Uint8Array> => {
      await client.ensureQueryData(projectKeysQuery(projectId));
      return keyWorker().openSmall(
        projectId,
        text.epoch,
        { context: { type }, objectId: text.id },
        fromBase64(text.enc),
      );
    },
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

/** Decrypted text as UTF-8; `null` when the bytes are not text (a key, for example). */
export function asText(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function asHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
