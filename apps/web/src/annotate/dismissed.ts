/**
 * Processor proposals a reader dismissed (spec §6): they leave the reader's task panel, on every
 * device, and the Statistics page counts them per processor. The server keeps which member
 * dismissed which proposal (`proposal-dismissals`, spec §4); the proposal itself stays for
 * everyone else. Where the server keeps none for the reader (a demo project's visitor, a member
 * who does not annotate), a dismissal lasts for this page's life only.
 *
 * Ground truth a reader deletes (an imported shape, `WorkspaceShapes.remove`) is dismissed the
 * same way: it leaves their image, their list and what submitting accepts, for them alone.
 */
import { type QueryClient, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { ApiError, api, unwrap } from "../api/client.ts";

const path = (projectId: string) => ({ path: { project_id: projectId } });

/** The proposals and ground truth the caller dismissed (members who annotate). */
export const dismissedQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "proposal-dismissals"],
    queryFn: async (): Promise<string[]> =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/proposal-dismissals", {
          params: path(projectId),
        }),
      ).annotations,
    staleTime: 60_000,
    // A member the server keeps none for is refused: page memory then holds their dismissals.
    retry: false,
  });

/** Per proposal, how many members dismissed it (members who read usage: the Statistics page). */
export const dismissalCountsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "proposal-dismissals", "counts"],
    queryFn: async (): Promise<ReadonlyMap<string, number>> =>
      new Map(
        unwrap(
          await api.GET("/v1/projects/{project_id}/proposal-dismissals/counts", {
            params: path(projectId),
          }),
        ).counts.map(({ annotation, readers }) => [annotation, readers]),
      ),
    staleTime: 60_000,
  });

// Dismissals were once kept on the device only: the server keeps them now.
try {
  globalThis.localStorage?.removeItem("ygg-dismissed-proposals");
} catch {
  // Storage refused (private mode): nothing was kept there.
}

/**
 * The reader's changes no list of the server's holds yet, by annotation ID (`dismissed` or not):
 * those on their way, and all of them where the server keeps none, for this page's life.
 */
let wanted: ReadonlyMap<string, boolean> = new Map();
const listeners = new Set<() => void>();

function want(id: string, dismissed: boolean | undefined): void {
  const next = new Map(wanted);
  if (dismissed === undefined) next.delete(id);
  else next.set(id, dismissed);
  wanted = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const RETRY_MS = 5000;
const MAX_RETRY_MS = 60_000;

/** The annotations being sent: one request at a time each, so an undo never overtakes its deletion. */
const sending = new Set<string>();

/**
 * Sends what the reader last wanted of annotation `id`, again after a lost connection. Refused, it
 * goes back to what the server keeps; where the server keeps none, the page does.
 */
async function send(queryClient: QueryClient, projectId: string, id: string): Promise<void> {
  if (sending.has(id)) return;
  sending.add(id);
  const query = dismissedQuery(projectId);
  let delay = RETRY_MS;
  try {
    for (let on = wanted.get(id); on !== undefined; on = wanted.get(id)) {
      let status: number;
      try {
        await queryClient.ensureQueryData(query);
        const options = {
          params: { path: { project_id: projectId, annotation_id: id } },
          // A page closed right after still sends it.
          keepalive: true,
        };
        const { response } = on
          ? await api.PUT("/v1/projects/{project_id}/proposal-dismissals/{annotation_id}", options)
          : await api.DELETE(
              "/v1/projects/{project_id}/proposal-dismissals/{annotation_id}",
              options,
            );
        status = response.status;
      } catch (error) {
        // The list itself is refused: the server keeps none for the reader.
        if (error instanceof ApiError && error.status < 500) return;
        status = 0;
      }
      if (status === 0 || status >= 500) {
        const wait = delay;
        delay = Math.min(delay * 2, MAX_RETRY_MS);
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      // Changed again meanwhile: that is sent now.
      if (wanted.get(id) !== on) continue;
      if (status < 400) {
        // A list asked for before the change would undo it here.
        await queryClient.cancelQueries({ queryKey: query.queryKey });
        queryClient.setQueryData(query.queryKey, (before: string[] | undefined) => [
          ...(before ?? []).filter((other) => other !== id),
          ...(on ? [id] : []),
        ]);
      } else {
        void queryClient.invalidateQueries({ queryKey: query.queryKey });
      }
      if (wanted.get(id) === on) want(id, undefined);
    }
  } finally {
    sending.delete(id);
  }
}

export interface DismissedProposals {
  readonly ids: ReadonlySet<string>;
  /** Dismisses annotation `id`, or brings it back (`dismissed` false). */
  readonly set: (id: string, dismissed: boolean) => void;
}

/**
 * What the reader dismissed in project `projectId`, and the way to change it. The server is asked
 * for it unless `enabled` is false (nobody annotates here).
 */
export function useDismissedProposals(projectId: string, enabled = true): DismissedProposals {
  const queryClient = useQueryClient();
  const { data: kept } = useQuery({ ...dismissedQuery(projectId), enabled });
  const changes = useSyncExternalStore(subscribe, () => wanted);
  return useMemo(() => {
    const ids = new Set(kept);
    for (const [id, on] of changes) {
      if (on) ids.add(id);
      else ids.delete(id);
    }
    return {
      ids,
      set: (id, dismissed) => {
        want(id, dismissed);
        void send(queryClient, projectId, id);
      },
    };
  }, [kept, changes, queryClient, projectId]);
}
