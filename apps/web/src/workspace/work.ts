/**
 * The member's own work, per worklist row (spec §12): from the server's work status
 * (`GET …/annotations/work`, plaintext columns only, spec §4), what is still to do, what holds a
 * draft and what is done; who else has finished each patient; and, for members who record
 * consensuses, which items wait for one (`projects/needs.ts`). Nothing here is decrypted, and
 * nothing tells another member's answers.
 */
import { queryOptions, useQueries, useQuery } from "@tanstack/react-query";
import type { Manifest } from "@yggdrasil/specs";
import { useMemo } from "react";
import { derivesAny } from "../annotate/Proposals.tsx";
import { api, type Schemas, unwrap } from "../api/client.ts";
import type { Project } from "../projects/data.ts";
import {
  type ConsensusState,
  consensusTasks,
  pendingConsensus,
  taskRows,
} from "../projects/needs.ts";
import { progressQuery } from "../projects/progress.ts";
import type { StatusFilter } from "./statusFilter.ts";

type WorkItem = Schemas["WorkItem"];

/** One worklist item's own status: open work wins over a draft, a draft over done work. */
export type ItemStatus = "todo" | "draft" | "done";

/** A worklist row's work: its own item's and, for a patient or study, that of every item below. */
export interface RowWork {
  /** The row's status: a draft below wins, then open work, then done work. */
  readonly status: ItemStatus | undefined;
  /** The row's own item's status (filters match on it). */
  readonly own: ItemStatus | undefined;
  /** Items at and below the row with work for the member, and how many of them are done. */
  readonly total: number;
  readonly done: number;
  /** Other members with work on the row's own item (tasks that are not independent only). */
  readonly others: number;
  /** When the latest of their work there was saved. */
  readonly othersSavedAt: string | undefined;
}

/** The later of two ISO times. */
const later = (a: string | undefined, b: string | undefined) =>
  a === undefined ? b : b === undefined ? a : Date.parse(b) > Date.parse(a) ? b : a;

const RANK: Record<ItemStatus, number> = { done: 0, todo: 1, draft: 2 };
const stronger = (a: ItemStatus | undefined, b: ItemStatus | undefined) =>
  a === undefined ? b : b === undefined ? a : RANK[a] >= RANK[b] ? a : b;

/** The worklist item a target lies in: its series, else its study, else its patient. */
export const itemOf = (row: Pick<WorkItem, "patientId" | "studyId" | "seriesId">): string =>
  row.seriesId ?? row.studyId ?? row.patientId;

/**
 * The rows' work from the server's items: each item's status from its targets (a draft wins,
 * then open work, then submitted work), then summed up into its study and patient rows.
 */
export function rowWork(
  items: readonly (Pick<WorkItem, "patientId" | "studyId" | "seriesId" | "status"> & {
    readonly others?: number;
    readonly othersSavedAt?: string | null;
  })[],
): ReadonlyMap<string, RowWork> {
  type Own = {
    status: ItemStatus | undefined;
    parents: string[];
    others: number;
    savedAt: string | undefined;
  };
  const own = new Map<string, Own>();
  for (const row of items) {
    const id = itemOf(row);
    const status: ItemStatus | undefined =
      row.status === "submitted" ? "done" : (row.status ?? undefined);
    const held = own.get(id);
    const parents = [row.patientId, row.studyId].filter(
      (parent): parent is string => typeof parent === "string" && parent !== id,
    );
    if (held) {
      // Done only when every target of the item is done.
      held.status =
        held.status === "draft" || status === "draft"
          ? "draft"
          : held.status === "todo" || status === "todo"
            ? "todo"
            : (held.status ?? status);
      // Members per target: across an item's targets, the most of any.
      held.others = Math.max(held.others, row.others ?? 0);
      held.savedAt = later(held.savedAt, row.othersSavedAt ?? undefined);
    } else {
      own.set(id, {
        status,
        parents,
        others: row.others ?? 0,
        savedAt: row.othersSavedAt ?? undefined,
      });
    }
  }
  const rows = new Map<string, { -readonly [K in keyof RowWork]: RowWork[K] }>();
  const row = (id: string) => {
    let found = rows.get(id);
    if (!found) {
      found = {
        status: undefined,
        own: undefined,
        total: 0,
        done: 0,
        others: 0,
        othersSavedAt: undefined,
      };
      rows.set(id, found);
    }
    return found;
  };
  for (const [id, item] of own) {
    for (const target of [id, ...item.parents]) {
      const into = row(target);
      if (target === id) {
        into.own = item.status;
        into.others = item.others;
        into.othersSavedAt = item.savedAt;
      }
      into.status = stronger(into.status, item.status);
      if (item.status !== undefined) {
        into.total++;
        if (item.status === "done") into.done++;
      }
    }
  }
  return rows;
}

export { STATUS_FILTERS, type StatusFilter } from "./statusFilter.ts";

/** Whether a row's own item matches the filter. */
export function matches(
  filter: StatusFilter,
  work: RowWork | undefined,
  consensus: ConsensusState | undefined,
): boolean {
  switch (filter) {
    case "todo":
      return work?.own === "todo" || work?.own === "draft";
    case "draft":
      return work?.own === "draft";
    case "done":
      return work?.own === "done";
    // Others' work, on tasks that are not independent (`useWorkShowsOthers`).
    case "others":
      return (work?.others ?? 0) > 0;
    case "nobody":
      return (work?.others ?? 0) === 0 && work?.own !== "draft" && work?.own !== "done";
    case "consensus":
      return consensus !== undefined;
  }
}

export const workQuery = (projectId: string) =>
  queryOptions({
    queryKey: [projectId, "annotations", "work"],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/annotations/work", {
          params: { path: { project_id: projectId } },
        }),
      ),
    staleTime: 15_000,
  });

/**
 * Whether the work summary says how many others worked on each item: some task of the manifest
 * is not independent. Only then are the "others" filters offered.
 */
export function useWorkShowsOthers(project: Project, enabled: boolean): boolean {
  const query = useQuery({ ...workQuery(project.id), enabled });
  return query.data?.others ?? false;
}

/** The member's work per worklist row; empty for a member who does not annotate. */
export function useRowWork(project: Project, enabled: boolean): ReadonlyMap<string, RowWork> {
  const query = useQuery({ ...workQuery(project.id), enabled });
  return useMemo(() => (query.data ? rowWork(query.data.items) : new Map()), [query.data]);
}

/**
 * The worklist items waiting for a consensus, for members who record one (permission
 * `annotations.consensus`): Home's count of the same tasks' rows, kept per item.
 */
export function useConsensusItems(
  project: Project,
  enabled: boolean,
  folders: {
    readonly manifest: Pick<Manifest, "tasks"> | undefined;
    /** The names that read a patient (its folder's); undefined where any reader may. */
    readonly namesOf: (patientId: string) => readonly string[] | undefined;
    /** Some folder has several names. */
    readonly shared: boolean;
  },
): ReadonlyMap<string, ConsensusState> {
  const progress = useQuery({ ...progressQuery(project.id), enabled });
  const shared = new Set(
    folders.shared
      ? (folders.manifest?.tasks ?? [])
          .filter((task) => task.assignment !== "assigned")
          .map((task) => task.id)
      : [],
  );
  const tasks = enabled && progress.data ? consensusTasks(progress.data.tasks, shared) : [];
  const queries = useQueries({
    queries: tasks.map(({ task }) =>
      queryOptions({
        queryKey: ["projects", project.id, "annotations", "consensus-items", task],
        queryFn: () => taskRows(project.id, task),
        staleTime: 60_000,
      }),
    ),
  });
  const data = queries.map((query) => query.data);
  // The queries' data, as one key: their number changes with the tasks.
  const fetched = tasks.map(({ task }, n) => `${task}@${queries[n]?.dataUpdatedAt}`).join(" ");
  const { namesOf } = folders;
  return useMemo(() => {
    const merged = new Map<string, ConsensusState>();
    for (const [n, { readers }] of tasks.entries()) {
      for (const [id, state] of pendingConsensus(data[n] ?? [], readers, namesOf).items) {
        if (merged.get(id) !== "outdated") merged.set(id, state);
      }
    }
    return merged;
  }, [namesOf, fetched]);
}

/**
 * Whether the worklist reads as a correction project's (`WorklistStatus.review`): every task
 * derives from any annotation, so each item starts from an answer (a dataset's, another
 * reader's) that readers fix where they find a problem, instead of annotating it from scratch.
 */
export function reviewOnly(manifest: Pick<Manifest, "tasks"> | undefined): boolean {
  const tasks = manifest?.tasks ?? [];
  return tasks.length > 0 && tasks.every(derivesAny);
}
