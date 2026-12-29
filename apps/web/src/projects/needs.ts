/**
 * What waits for the user across their projects, for the "Needs you" box on Home: people whose
 * keys wait for an admin, releases ready to download, items whose readers are done and that wait
 * for a consensus, the user's own drafts, and unfinished setups. Failed jobs are not listed: they
 * show only in the processors page's jobs list (owner, 3 Dec 2026).
 *
 * One request, `GET /v1/me/needs`, gives the counts from plaintext columns, each where the user's
 * role allows it; nothing is decrypted. Only whether a waiting person needs a human confirmation
 * is decided here, on the verified log, and only in the projects where someone waits.
 */
import { queryOptions, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { consensusCurrent } from "../annotate/consensusCurrent.ts";
import { api, type Schemas, unwrap } from "../api/client.ts";
import type { Project } from "./data.ts";
import { knownEncryption, waitsForPeople } from "./encryption.ts";
import { needsSetup } from "./home.ts";
import { keyReviewQuery, memberName } from "./members.ts";

type AnnotationRow = Schemas["AnnotationOut"];
type TaskProgress = Schemas["TaskProgress"];

/** Kinds of items, in the order the box lists them. */
export const NEED_KINDS = ["keys", "consensus", "release", "drafts", "queue", "setup"] as const;
export type NeedKind = (typeof NEED_KINDS)[number];

/** One line of the box: what, in which project, how many, and where to act. */
export interface Need {
  readonly kind: NeedKind;
  readonly project: Pick<Project, "id" | "title">;
  readonly count: number;
  /** A release's expiry (the soonest of the project's). */
  readonly expires?: string | null;
  /** Keys: the one person to confirm, by name (or email), when only one waits. */
  readonly name?: string;
  /** The workspace item to open (consensus: the first waiting target; drafts: the first draft's). */
  readonly item?: string;
}

/** How many lines the box shows before "+N more". */
export const NEEDS_SHOWN = 8;
const ROW_PAGE = 1000;
/** Annotation rows read per multi-reader task before giving up on its consensus count. */
const CONSENSUS_ROWS = 5000;
const STALE = 60_000;
/** Waiting members of one project whose keys the box reviews. */
const REVIEWED = 20;

const can = (project: Project, permission: Schemas["Permission"]) =>
  !!project.membership?.permissions.includes(permission);

/** Projects that still need their setup are set up by their admins in the wizard. */
export function canSetUp(project: Project): boolean {
  return needsSetup(project) && can(project, "manifest.edit");
}

/**
 * Members whose keys are set up and wait for an admin's app to share the project key, at most
 * {@link REVIEWED} of them. The admin's app shares by itself where its policy allows
 * (`AutoAdmit`): only those whose review asks for a confirmation need the admin.
 */
export function waitingForKey<T extends Pick<Schemas["MemberOut"], "state" | "keys">>(
  members: readonly T[],
): T[] {
  return members
    .filter((member) => member.state === "awaiting_key" && !!member.keys)
    .slice(0, REVIEWED);
}

/**
 * Tasks with completed targets several people read: the ones that may wait for a consensus.
 * `shared`: tasks whose patients may be in a folder with several names, whatever they ask.
 */
export function consensusTasks(
  tasks: readonly Pick<TaskProgress, "task" | "readers" | "completed">[],
  shared: ReadonlySet<string> = new Set(),
): { task: string; readers: number }[] {
  return tasks
    .filter((task) => (task.readers > 1 || shared.has(task.task)) && task.completed > 0)
    .map(({ task, readers }) => ({ task, readers }));
}

/** What an item waits for from whoever records consensuses. */
export type ConsensusState = "waiting" | "outdated";

/** Statuses of the annotations a consensus combines (as `annotate/consensus.ts` has them). */
const OPINION = new Set<AnnotationRow["status"]>(["submitted", "proposal"]);

/**
 * Targets (per video frame) of one task waiting for a consensus, from the annotations list's
 * plaintext columns: at least `readers` readers' submitted annotations and no live consensus yet
 * (`waiting`), or a live consensus that no longer holds for the opinions as they are (`outdated`,
 * as the consensus card says: `consensusCurrent`). Returns the waiting count and the
 * first waiting target, as Home shows them, and every worklist item (the target's series, else its
 * study, else its patient) with its state, outdated winning.
 * Corrections, known answers, second readings of a repeat and a dataset's imported answers are no
 * opinions. On a patient `namesOf` gives names for (its folder's), those are the readers: each of
 * them, two at least.
 */
export function pendingConsensus(
  rows: readonly Pick<
    AnnotationRow,
    | "id"
    | "target"
    | "frame"
    | "status"
    | "provenance"
    | "consensus"
    | "correction"
    | "reference"
    | "reading"
    | "dataset"
    | "published"
    | "deletedAt"
    | "modified"
    | "updatedAt"
    | "patientId"
    | "studyId"
    | "seriesId"
  >[],
  readers: number,
  namesOf: (patientId: string) => readonly string[] | undefined = () => undefined,
): {
  count: number;
  first?: AnnotationRow["target"];
  items: ReadonlyMap<string, ConsensusState>;
} {
  type Entry = {
    target: AnnotationRow["target"];
    item: string;
    patientId: string;
    readers: Set<string>;
    opinions: (typeof rows)[number][];
  };
  const entries = new Map<string, Entry>();
  const recorded = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (row.deletedAt) continue;
    const key = `${row.target.id}|${row.frame ?? ""}`;
    if (row.consensus) {
      recorded.set(key, row);
      continue;
    }
    if (row.correction || row.reference || row.dataset || row.reading === 2) continue;
    if (!OPINION.has(row.status)) continue;
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        target: row.target,
        item: row.seriesId ?? row.studyId ?? row.patientId,
        patientId: row.patientId,
        readers: new Set(),
        opinions: [],
      };
      entries.set(key, entry);
    }
    entry.opinions.push(row);
    if (row.status !== "submitted") continue;
    const { actor } = row.provenance;
    entry.readers.add(`${actor.kind}:${actor.id}`);
  }
  let count = 0;
  let first: AnnotationRow["target"] | undefined;
  const items = new Map<string, ConsensusState>();
  for (const [key, entry] of entries) {
    const consensus = recorded.get(key);
    if (consensus) {
      if (!consensusCurrent(consensus, entry.opinions)) items.set(entry.item, "outdated");
      continue;
    }
    const names = namesOf(entry.patientId);
    const enough = names
      ? names.length > 1 && names.every((id) => entry.readers.has(`user:${id}`))
      : readers > 1 && entry.readers.size >= readers;
    if (!enough) continue;
    count++;
    first ??= entry.target;
    if (items.get(entry.item) !== "outdated") items.set(entry.item, "waiting");
  }
  return first ? { count, first, items } : { count, items };
}

/** The lines in the box's order: by kind, then by project title. */
export function sortNeeds(needs: readonly Need[], locale: string): Need[] {
  const collator = new Intl.Collator(locale, { sensitivity: "base", numeric: true });
  return needs
    .filter((need) => need.count > 0)
    .sort(
      (a, b) =>
        NEED_KINDS.indexOf(a.kind) - NEED_KINDS.indexOf(b.kind) ||
        collator.compare(a.project.title, b.project.title),
    );
}

// --- Queries ---------------------------------------------------------------------------------

const path = (projectId: string) => ({ path: { project_id: projectId } });

/** Every project's counts at once: `GET /v1/me/needs`. */
export const needsQuery = () =>
  queryOptions({
    queryKey: ["me", "needs"],
    queryFn: async () => unwrap(await api.GET("/v1/me/needs")),
    staleTime: STALE,
  });

const waitingQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "members", "awaiting-key"],
    queryFn: async () =>
      waitingForKey(
        unwrap(
          await api.GET("/v1/projects/{project_id}/members", {
            params: { ...path(projectId), query: { state: "awaiting_key", limit: 100 } },
          }),
        ),
      ),
    staleTime: STALE,
  });

/** A task's annotation rows, up to {@link CONSENSUS_ROWS}; null past that (too many to count). */
export async function taskRows(projectId: string, task: string): Promise<AnnotationRow[] | null> {
  const rows: AnnotationRow[] = [];
  let cursor: string | null = null;
  do {
    if (rows.length >= CONSENSUS_ROWS) return null;
    const page: Schemas["AnnotationPage"] = unwrap(
      await api.GET("/v1/projects/{project_id}/annotations", {
        params: {
          ...path(projectId),
          query: { task, limit: ROW_PAGE, ...(cursor && { cursor }) },
        },
      }),
    );
    rows.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return rows;
}

/**
 * The lines of the box, besides invitations, for `projects` (Home's, or one project's page).
 * With `queue` (a project's own page), also the items left in the member's queue.
 * `loading` while an answer is still awaited; a failed answer leaves its lines out.
 */
export function useNeeds(
  projects: readonly Project[],
  { queue = false }: { readonly queue?: boolean } = {},
): { needs: Need[]; loading: boolean } {
  const queryClient = useQueryClient();
  const found = useQuery(needsQuery());
  const byId = useMemo(() => new Map(projects.map((p) => [p.id, p] as const)), [projects]);
  const rows = (found.data ?? []).flatMap((row) => {
    const project = byId.get(row.projectId);
    return project ? [{ row, project }] : [];
  });
  // Waiting people: the People page's review of each one's keys (the crypto worker, on the
  // verified log), only where someone waits.
  // Where the server holds the key it says itself who waits for a person: an admin who started
  // over (`needsConfirmation`).
  const waitingIn = rows.filter(({ row }) => (row.awaitingKey ?? 0) > 0);
  const reviewed = (project: Project) => waitsForPeople(knownEncryption(queryClient, project));
  const waitingQueries = useQueries({
    queries: waitingIn.map(({ project }) => waitingQuery(project.id)),
  });
  const waitingMembers = waitingIn.flatMap(({ project }, i) =>
    (waitingQueries[i]?.data ?? []).map((member) => ({ project, member })),
  );
  const reviewQueries = useQueries({
    queries: waitingMembers.map(({ project, member }) => ({
      ...keyReviewQuery(project.id, member),
      enabled: reviewed(project),
    })),
  });

  const needs: Need[] = [];
  for (const { row, project } of rows) {
    if (row.awaitingKey != null) {
      const confirm = waitingMembers.filter(
        (entry, i) =>
          entry.project === project &&
          (reviewed(project)
            ? reviewQueries[i]?.data?.kind === "confirm"
            : entry.member.needsConfirmation),
      );
      const only = confirm.length === 1 ? confirm[0]?.member : undefined;
      const name = only && (memberName(only) ?? only.email);
      needs.push({ kind: "keys", project, count: confirm.length, ...(name && { name }) });
    }
    if (row.consensus != null) {
      const item = row.consensusItem ?? undefined;
      needs.push({ kind: "consensus", project, count: row.consensus, ...(item && { item }) });
    }
    if (row.readyReleases != null) {
      needs.push({
        kind: "release",
        project,
        count: row.readyReleases,
        expires: row.releaseExpires ?? null,
      });
    }
    if (row.drafts != null) {
      const item = row.draftItem ?? undefined;
      needs.push({ kind: "drafts", project, count: row.drafts, ...(item && { item }) });
    }
    if (queue && row.queue != null) needs.push({ kind: "queue", project, count: row.queue });
  }
  for (const project of projects.filter(canSetUp)) needs.push({ kind: "setup", project, count: 1 });

  const loading =
    found.isPending ||
    [...waitingQueries, ...reviewQueries].some(
      (query) => query.isPending && query.fetchStatus !== "idle",
    );
  return { needs, loading };
}
