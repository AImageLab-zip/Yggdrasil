/**
 * Processor proposals a reader dismissed (spec §6): they leave the reader's task panel, on every
 * device, and the Statistics page counts them per processor. The server keeps which member
 * dismissed which proposal (`proposal-dismissals`, spec §4); the proposal itself stays for
 * everyone else. Where the server keeps none for the reader (a demo project's visitor, a member
 * who does not annotate), a dismissal lasts for this page's life only.
 */
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { api, unwrap } from "../api/client.ts";

const path = (projectId: string) => ({ path: { project_id: projectId } });

/** The proposals the caller dismissed (members who annotate). */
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

/** Dismissals the server does not keep, for this page's life. */
let local: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function setLocal(id: string, dismissed: boolean): void {
  const next = new Set(local);
  if (dismissed) next.add(id);
  else next.delete(id);
  local = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface DismissedProposals {
  readonly ids: ReadonlySet<string>;
  /** Dismisses proposal `id`, or brings it back (`dismissed` false). */
  readonly set: (id: string, dismissed: boolean) => void;
}

/**
 * The reader's dismissed proposals in project `projectId`, and the way to change them. The server
 * is asked for them unless `enabled` is false (nobody annotates here).
 */
export function useDismissedProposals(projectId: string, enabled = true): DismissedProposals {
  const queryClient = useQueryClient();
  const query = useQuery({ ...dismissedQuery(projectId), enabled });
  const memory = useSyncExternalStore(subscribe, () => local);
  const kept = query.data;
  const ids = useMemo(
    () => (kept === undefined ? memory : new Set([...kept, ...memory])),
    [kept, memory],
  );
  const set = (id: string, dismissed: boolean) => {
    const { queryKey } = dismissedQuery(projectId);
    if (kept === undefined) {
      setLocal(id, dismissed);
      return;
    }
    queryClient.setQueryData(queryKey, (before: string[] | undefined) => [
      ...(before ?? []).filter((other) => other !== id),
      ...(dismissed ? [id] : []),
    ]);
    const params = { path: { project_id: projectId, annotation_id: id } };
    const sent = dismissed
      ? api.PUT("/v1/projects/{project_id}/proposal-dismissals/{annotation_id}", { params })
      : api.DELETE("/v1/projects/{project_id}/proposal-dismissals/{annotation_id}", { params });
    // Refused or lost: the list goes back to what the server keeps.
    void sent
      .then(({ response }) => {
        if (!response.ok) void queryClient.invalidateQueries({ queryKey });
      })
      .catch(() => void queryClient.invalidateQueries({ queryKey }));
  };
  return { ids, set };
}
