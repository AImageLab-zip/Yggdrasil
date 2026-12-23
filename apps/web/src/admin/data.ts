/**
 * The superadmin console's data (spec §13): plaintext usage, health and audit chains from
 * `/v1/admin/…`, and the actions on a project. Nothing here touches keys; the console works
 * without them.
 */

import {
  infiniteQueryOptions,
  keepPreviousData,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import type { operations } from "../api/schema.d.ts";
import type { StepUpProof } from "../auth/secondStep.ts";
import { consoleSettingsQuery } from "./settings.ts";

export type AdminProject = Schemas["AdminProject"];
export type AdminProjectDetail = Schemas["AdminProjectDetail"];
export type ChainEvent = Schemas["ChainEventOut"];
export type InstanceHealth = Schemas["InstanceHealth"];
export type ProjectStatus = Schemas["ProjectStatus"];
export type Quotas = Schemas["Quotas"];
export type ProjectRequest = Schemas["ProjectRequestOut"];
export type ProjectRequestDetail = Schemas["ProjectRequestDetail"];
export type RequestStatus = Schemas["RequestStatus"];
export type AdminUser = Schemas["AdminUser"];
export type AdminUserDetail = Schemas["AdminUserDetail"];
export type UserStatus = Schemas["UserStatus"];

const AUDIT_PAGE = 100;
/** The largest page the requests and users listings serve. */
const LIST_PAGE = 500;
const USER_PAGE = 100;

export type ProjectSort = NonNullable<
  NonNullable<operations["admin_list_admin_projects"]["parameters"]["query"]>["sort"]
>;

/** What the projects table shows: the server filters, sorts and pages. */
export interface ProjectTableView {
  readonly text: string;
  readonly status: ProjectStatus | "all";
  readonly sort: ProjectSort;
  readonly order: "asc" | "desc";
  readonly page: number;
  /** Rows on one page (the console's rows-per-page select). */
  readonly pageSize: number;
}

/** One page of the projects table with its usage figures and the total that matches. */
export function adminProjectsQuery(view: ProjectTableView) {
  const q = view.text.trim();
  return queryOptions({
    queryKey: ["admin", "projects", "table", { ...view, text: q }],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/admin/projects", {
          params: {
            query: {
              sort: view.sort,
              order: view.order,
              offset: view.page * view.pageSize,
              limit: view.pageSize,
              ...(q && { q }),
              ...(view.status !== "all" && { status: [view.status] }),
            },
          },
        }),
      ),
    placeholderData: keepPreviousData,
  });
}

/** How many projects have one of `statuses` (all of them when empty), for the Overview. */
export function projectCountQuery(statuses: readonly ProjectStatus[]) {
  return queryOptions({
    queryKey: ["admin", "projects", "table", "count", [...statuses].sort()],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/admin/projects", {
          params: {
            query: {
              limit: 1,
              ...(statuses.length > 0 && { status: [...statuses] }),
            },
          },
        }),
      ).total,
  });
}

/** The slugs of `ids` (at most 200) that are still projects: audit objects named for people. */
export function projectSlugsQuery(ids: readonly string[]) {
  const sorted = [...new Set(ids)].sort().slice(0, 200);
  return queryOptions({
    queryKey: ["admin", "projects", "slugs", sorted],
    queryFn: async (): Promise<Map<string, string>> => {
      if (!sorted.length) return new Map();
      const page = unwrap(
        await api.GET("/v1/admin/projects", {
          params: { query: { ids: sorted, limit: sorted.length } },
        }),
      );
      return new Map(page.items.map((project) => [project.id, project.slug]));
    },
    placeholderData: keepPreviousData,
  });
}

export function adminProjectQuery(projectId: string, days: number) {
  return queryOptions({
    queryKey: ["admin", "projects", projectId, { days }],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/admin/projects/{project_id}", {
          params: { path: { project_id: projectId }, query: { days } },
        }),
      ),
  });
}

export const healthQuery = queryOptions({
  queryKey: ["admin", "health"],
  queryFn: async () => unwrap(await api.GET("/v1/admin/health")),
  refetchInterval: 30_000,
});

/** Chains list newest first; the next page holds the events before the last one shown. */
function olderThan(page: ChainEvent[]): number | undefined {
  return nextBefore(page, AUDIT_PAGE);
}

/**
 * One page of the instance chain, newest first: `size` events before `before` (the newest
 * without it). The page after it starts before its last event.
 */
/** What the instance chain's page is narrowed to on the server; empty fields narrow nothing. */
export interface AuditFilter {
  readonly actions: readonly string[];
  readonly actor: string | null;
  readonly object: string | null;
  /** ISO instants: events at or after `since`, before `until`. */
  readonly since: string | null;
  readonly until: string | null;
}

export const NO_AUDIT_FILTER: AuditFilter = {
  actions: [],
  actor: null,
  object: null,
  since: null,
  until: null,
};

export function instanceAuditQuery(
  size: number,
  before: number | undefined,
  filter: AuditFilter = NO_AUDIT_FILTER,
) {
  return queryOptions({
    queryKey: ["admin", "audit", "instance", { size, before, filter }],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/admin/audit", {
          params: {
            query: {
              order: "desc",
              limit: size,
              ...(before && { before }),
              ...(filter.actions.length > 0 && { action: [...filter.actions] }),
              ...(filter.actor && { actor: filter.actor }),
              ...(filter.object && { object: filter.object }),
              ...(filter.since && { since: filter.since }),
              ...(filter.until && { until: filter.until }),
            },
          },
        }),
      ),
    placeholderData: keepPreviousData,
  });
}

/** Where the page after `page` of a chain read `size` events at a time starts, if any. */
export function nextBefore(page: readonly ChainEvent[], size: number): number | undefined {
  const last = page[page.length - 1];
  return page.length < size || !last || last.seq <= 1 ? undefined : last.seq;
}

/** A project's chain without encrypted reasons (also for deleted projects), newest first. */
export function projectAuditQuery(projectId: string) {
  return infiniteQueryOptions({
    queryKey: ["admin", "audit", "project", projectId],
    queryFn: async ({ pageParam }: { pageParam: number | undefined }) =>
      unwrap(
        await api.GET("/v1/admin/projects/{project_id}/audit", {
          params: {
            path: { project_id: projectId },
            query: { order: "desc", limit: AUDIT_PAGE, ...(pageParam && { before: pageParam }) },
          },
        }),
      ),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: olderThan,
  });
}

/**
 * The email of an audit actor. Actors are users or processors; a processor (or a deleted account)
 * is not a user, so it resolves to null and the page shows its ID.
 */
export function actorQuery(actorId: string) {
  return queryOptions({
    queryKey: ["admin", "actor", actorId],
    queryFn: async (): Promise<string | null> => {
      const result = await api.GET("/v1/admin/users/{user_id}", {
        params: { path: { user_id: actorId } },
      });
      if (result.response.status === 404) return null;
      return unwrap(result).email;
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** The status changes a superadmin may make from `project`'s status (`ygg_api.instance.actions`). */
export type StatusAction = "read-only" | "active" | "archived" | "suspended" | "resume" | "restore";

export function statusActions(
  project: Pick<AdminProject, "status" | "resumeStatus" | "wasActive" | "restoreStatus">,
): StatusAction[] {
  switch (project.status) {
    case "shell":
    case "keyed":
      return ["archived", "suspended"];
    case "active":
      return ["read-only", "archived", "suspended"];
    case "read-only":
      return ["active", "archived", "suspended"];
    case "archived":
      // A project that was never active goes back to the status it had before.
      if (project.wasActive) return ["active", "read-only", "suspended"];
      return project.restoreStatus ? ["restore", "suspended"] : ["suspended"];
    case "suspended":
      return project.resumeStatus ? ["resume"] : [];
  }
}

/** Every console query: an action changes usage, the project's detail and both audit chains. */
function refresh(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: ["admin"] });
}

export async function setStatus(
  queryClient: QueryClient,
  project: Pick<AdminProject, "id" | "resumeStatus" | "restoreStatus" | "status">,
  action: StatusAction,
  reason = "",
): Promise<void> {
  const status =
    action === "resume"
      ? project.resumeStatus
      : action === "restore"
        ? project.restoreStatus
        : action;
  if (!status) throw new Error("This project has no status to go back to.");
  const why = reason.trim();
  const post = async (to: Schemas["ProjectStatus"]) =>
    unwrap(
      await api.POST("/v1/admin/projects/{project_id}/status", {
        params: { path: { project_id: project.id } },
        body: { status: to, ...(why && { reason: why }) },
      }),
    );
  try {
    // The server makes a project active only from read-only (`ygg_api.instance.actions`): an archive is
    // restored through it, both steps in the chains.
    if (status === "active" && project.status === "archived") await post("read-only");
    await post(status);
  } finally {
    await refresh(queryClient);
  }
}

export async function updateQuotas(
  queryClient: QueryClient,
  projectId: string,
  quotas: Quotas,
): Promise<void> {
  unwrap(
    await api.PATCH("/v1/admin/projects/{project_id}/quotas", {
      params: { path: { project_id: projectId } },
      body: quotas,
    }),
  );
  await refresh(queryClient);
}

/** Makes someone an admin of a server-encrypted project, whose admins are emailed. */
export async function appointAdmin(
  queryClient: QueryClient,
  projectId: string,
  email: string,
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/projects/{project_id}/admins", {
      params: { path: { project_id: projectId } },
      body: { email },
    }),
  );
  await refresh(queryClient);
}

/**
 * Lets an admin of a server-encrypted project who started over back in, once the superadmin made
 * sure it was them; `keyGeneration` as shown, so nobody who started over since gets in by it.
 */
export async function confirmMember(
  queryClient: QueryClient,
  projectId: string,
  { userId, keyGeneration }: { readonly userId: string; readonly keyGeneration: number },
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/projects/{project_id}/members/{user_id}/confirm", {
      params: { path: { project_id: projectId, user_id: userId } },
      body: { keyGeneration },
    }),
  );
  await refresh(queryClient);
}

/** Crypto-shreds the project; `confirm` is the slug the superadmin typed. */
export async function deleteProject(
  queryClient: QueryClient,
  projectId: string,
  confirm: string,
): Promise<void> {
  unwrap(
    await api.DELETE("/v1/admin/projects/{project_id}", {
      params: { path: { project_id: projectId }, query: { confirm } },
    }),
  );
  queryClient.removeQueries({ queryKey: ["admin", "projects", projectId] });
  await queryClient.invalidateQueries({ queryKey: ["admin", "projects", "table"] });
}

/**
 * Downloads a chain's NDJSON export (the instance chain without `projectId`). It holds
 * plaintext audit metadata and no patient data, so it goes through a Blob URL like a manifest
 * export (architecture §4.7).
 */
/** The export's last line: whether the chain verified, over how many events. */
export interface ChainVerification {
  readonly events: number;
  readonly verified: boolean;
  readonly brokenAt: number | null;
}

/** The `end` record of an NDJSON chain export, or null when the text has none. */
export function exportVerification(text: string): ChainVerification | null {
  const last = text.trimEnd().split("\n").at(-1);
  try {
    const end = JSON.parse(last ?? "") as Record<string, unknown>;
    if (end.type !== "end" || typeof end.events !== "number") return null;
    return {
      events: end.events,
      verified: end.verified === true,
      brokenAt: typeof end.brokenAt === "number" ? end.brokenAt : null,
    };
  } catch {
    return null;
  }
}

export async function downloadAuditExport(projectId?: string): Promise<ChainVerification | null> {
  const result = await api.GET("/v1/admin/audit/export", {
    params: { query: projectId ? { project: projectId } : {} },
    parseAs: "blob",
  });
  if (!result.response.ok) throw new ApiError(result.response, undefined);
  const disposition = result.response.headers.get("Content-Disposition") ?? "";
  const name =
    /filename="?([^";]+)"?/.exec(disposition)?.[1] ?? `audit-${projectId ?? "instance"}.ndjson`;
  const blob = result.data as Blob;
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  // The server verified the chain while writing it; say so on the page, not only in the file.
  return exportVerification(await blob.text());
}

// Project requests (spec §13 requests inbox).

/** Every project request, oldest first; the inbox filters them in the page. */
export const adminRequestsQuery = queryOptions({
  queryKey: ["admin", "requests"],
  queryFn: async (): Promise<ProjectRequest[]> => {
    const all: ProjectRequest[] = [];
    for (let after: string | undefined; ; ) {
      const page = unwrap(
        await api.GET("/v1/admin/project-requests", {
          params: { query: { limit: LIST_PAGE, ...(after && { after }) } },
        }),
      );
      all.push(...page);
      if (page.length < LIST_PAGE) return all;
      after = page[page.length - 1]?.id;
    }
  },
});

export function adminRequestQuery(requestId: string) {
  return queryOptions({
    queryKey: ["admin", "requests", requestId],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/admin/project-requests/{request_id}", {
          params: { path: { request_id: requestId } },
        }),
      ),
  });
}

/** `pending` and `details-requested` wait for a decision; `approved` and `declined` are final. */
export function isOpen(request: Pick<ProjectRequest, "status">): boolean {
  return request.status === "pending" || request.status === "details-requested";
}

export type RequestFilter = "open" | RequestStatus | "all";

export function filterRequests(
  requests: readonly ProjectRequest[],
  filter: RequestFilter,
  text: string,
): ProjectRequest[] {
  const needle = text.trim().toLocaleLowerCase();
  return requests.filter(
    (request) =>
      (filter === "all" || (filter === "open" ? isOpen(request) : request.status === filter)) &&
      (!needle ||
        [request.projectTitle, request.requesterName, request.institution, request.email].some(
          (value) => value.toLocaleLowerCase().includes(needle),
        )),
  );
}

const SLUG_MAX = 63;

/**
 * A slug suggested from a title: lowercase ASCII letters and digits joined by single hyphens,
 * as `Approval.slug` requires (`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`).
 */
export function slugify(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, SLUG_MAX)
    .replace(/^-+|-+$/g, "");
}

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface Approval {
  slug: string;
  title: string;
  summary: string;
  quotas: Quotas;
  encryption: "server" | "e2e";
}

/** Creates the shell with the requester as its first admin, who is emailed the invitation. */
export async function approveRequest(
  queryClient: QueryClient,
  requestId: string,
  approval: Approval,
): Promise<ProjectRequest> {
  const request = unwrap(
    await api.POST("/v1/admin/project-requests/{request_id}/approve", {
      params: { path: { request_id: requestId } },
      body: approval,
    }),
  );
  await refresh(queryClient);
  return request;
}

/** Emails `message` to the requester; the request stays open (`details-requested`). */
/** Creates a project shell with `adminEmail` as its first admin, who is emailed (on-prem path). */
export async function createProject(
  queryClient: QueryClient,
  project: Approval & { adminEmail: string; brief?: string },
): Promise<void> {
  unwrap(await api.POST("/v1/admin/projects", { body: project }));
  await refresh(queryClient);
}

export async function askForDetails(
  queryClient: QueryClient,
  requestId: string,
  message: string,
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/project-requests/{request_id}/ask", {
      params: { path: { request_id: requestId } },
      body: { message },
    }),
  );
  await refresh(queryClient);
}

/** Declines the request and emails the decision, with `message` when given. */
export async function declineRequest(
  queryClient: QueryClient,
  requestId: string,
  message: string,
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/project-requests/{request_id}/decline", {
      params: { path: { request_id: requestId } },
      body: message.trim() ? { message } : {},
    }),
  );
  await refresh(queryClient);
}

// Users (spec §13 users).

export interface UserFilter {
  /** A case-insensitive substring of the email. */
  readonly email: string;
  readonly status: UserStatus | "all";
}

/** Accounts matching `filter`, a page of 100 at a time (the server searches). */
export function adminUsersQuery(filter: UserFilter) {
  const email = filter.email.trim();
  return infiniteQueryOptions({
    queryKey: ["admin", "users", { email, status: filter.status }],
    queryFn: async ({ pageParam }: { pageParam: string | undefined }) =>
      unwrap(
        await api.GET("/v1/admin/users", {
          params: {
            query: {
              limit: USER_PAGE,
              ...(email && { email }),
              ...(filter.status !== "all" && { status: filter.status }),
              ...(pageParam && { after: pageParam }),
            },
          },
        }),
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: AdminUser[]) =>
      page.length < USER_PAGE ? undefined : page[page.length - 1]?.id,
  });
}

export function adminUserQuery(userId: string) {
  return queryOptions({
    queryKey: ["admin", "users", userId],
    queryFn: async () =>
      unwrap(await api.GET("/v1/admin/users/{user_id}", { params: { path: { user_id: userId } } })),
  });
}

/** Suspends (which also ends every session) or reinstates an account. */
export async function setUserStatus(
  queryClient: QueryClient,
  userId: string,
  status: UserStatus,
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/users/{user_id}/status", {
      params: { path: { user_id: userId } },
      body: { status },
    }),
  );
  await refresh(queryClient);
}

/**
 * Makes the account a superadmin (`superadmin`), or stops it being one. Granting sends the
 * email the superadmin typed and their own second step (`proof`).
 */
export async function setSuperadmin(
  queryClient: QueryClient,
  userId: string,
  superadmin: boolean,
  confirmEmail?: string,
  proof?: StepUpProof,
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/users/{user_id}/superadmin", {
      params: { path: { user_id: userId } },
      body: { superadmin, confirmEmail: confirmEmail ?? null, ...proof },
    }),
  );
  await refresh(queryClient);
}

/** Takes a person's second sign-in step away, with the superadmin's own (`proof`). */
export async function resetSecondStep(
  queryClient: QueryClient,
  userId: string,
  proof: StepUpProof,
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/users/{user_id}/second-step/reset", {
      params: { path: { user_id: userId } },
      body: proof,
    }),
  );
  await refresh(queryClient);
}

/**
 * Says that a person's second sign-in step, turned on (`since`) with nothing but their mailbox
 * behind it, is theirs, with the superadmin's own (`proof`).
 */
export async function confirmSecondStep(
  queryClient: QueryClient,
  userId: string,
  since: string,
  proof: StepUpProof,
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/users/{user_id}/second-step/confirm", {
      params: { path: { user_id: userId } },
      body: { ...proof, since },
    }),
  );
  await refresh(queryClient);
}

export interface ProjectCreationRight {
  allowed: boolean;
  limit: number;
}

/**
 * Lets the account create its own projects up to `limit`, changes that limit, or stops it
 * (never a demo account or a superadmin). Applies at once; each change is audited.
 */
export async function setProjectCreation(
  queryClient: QueryClient,
  userId: string,
  right: ProjectCreationRight,
): Promise<AdminUserDetail> {
  const user = unwrap(
    await api.POST("/v1/admin/users/{user_id}/project-creation", {
      params: { path: { user_id: userId } },
      body: right,
    }),
  );
  queryClient.setQueryData(adminUserQuery(userId).queryKey, user);
  await refresh(queryClient);
  return user;
}

/**
 * Clears the account's identity keys. Its active memberships wait for an admin of each project
 * to re-share the key once the person has set up new keys. With `removePasskeys`, its passkeys
 * go too (a lost device would otherwise still sign in).
 */
export async function resetIdentity(
  queryClient: QueryClient,
  userId: string,
  removePasskeys = false,
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/users/{user_id}/reset-identity", {
      params: { path: { user_id: userId } },
      body: { removePasskeys },
    }),
  );
  await refresh(queryClient);
}

/** Ends every session of the account; it stays active and its owner signs in again. */
export async function revokeSessions(queryClient: QueryClient, userId: string): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/users/{user_id}/sessions/revoke", {
      params: { path: { user_id: userId } },
    }),
  );
  await refresh(queryClient);
}

/** Removes one passkey of the account (a lost device) and ends the sessions it opened. */
export async function removePasskey(
  queryClient: QueryClient,
  userId: string,
  passkeyId: string,
): Promise<void> {
  unwrap(
    await api.DELETE("/v1/admin/users/{user_id}/passkeys/{passkey_id}", {
      params: { path: { user_id: userId, passkey_id: passkeyId } },
    }),
  );
  await refresh(queryClient);
}

/**
 * Whether the console offers to delete the account: one never used (an invitation sent to a wrong
 * address), as the server checks it (`delete_user`): never signed in, never had identity keys,
 * not a superadmin, and in no project (revoked invitations are not listed and go with it).
 */
export function canDeleteUser(
  user: Pick<
    AdminUserDetail,
    "isSuperadmin" | "lastSignInAt" | "hasKeys" | "keyGeneration" | "memberships"
  >,
): boolean {
  return (
    !user.isSuperadmin &&
    user.lastSignInAt === null &&
    !user.hasKeys &&
    user.keyGeneration === 0 &&
    user.memberships.length === 0
  );
}

/**
 * Deletes an account never used. The console's lists are only marked stale: the account's own
 * page, still shown until the caller navigates away, must not ask for it again.
 */
export async function deleteUser(queryClient: QueryClient, userId: string): Promise<void> {
  unwrap(await api.DELETE("/v1/admin/users/{user_id}", { params: { path: { user_id: userId } } }));
  await queryClient.invalidateQueries({ queryKey: ["admin"], refetchType: "none" });
}

// The signed-in superadmin's own console settings.

export { consoleSettingsQuery } from "./settings.ts";

/** Turns this superadmin's emails about new project requests on or off. */
export async function setRequestNotices(queryClient: QueryClient, on: boolean): Promise<void> {
  const settings = unwrap(await api.PATCH("/v1/admin/me", { body: { requestNotices: on } }));
  queryClient.setQueryData(consoleSettingsQuery.queryKey, settings);
}

/** Turns this superadmin's emails about new feedback on or off. */
export async function setFeedbackNotices(queryClient: QueryClient, on: boolean): Promise<void> {
  const settings = unwrap(await api.PATCH("/v1/admin/me", { body: { feedbackNotices: on } }));
  queryClient.setQueryData(consoleSettingsQuery.queryKey, settings);
}

/** One daily digest of new requests instead of one email each. */
export async function setRequestDigest(queryClient: QueryClient, on: boolean): Promise<void> {
  const settings = unwrap(await api.PATCH("/v1/admin/me", { body: { requestDigest: on } }));
  queryClient.setQueryData(consoleSettingsQuery.queryKey, settings);
}

/** The inbox was opened: what arrived until now is no longer unread for this superadmin. */
export async function markRequestsSeen(queryClient: QueryClient): Promise<void> {
  unwrap(await api.POST("/v1/admin/project-requests/seen"));
  await queryClient.invalidateQueries({ queryKey: consoleSettingsQuery.queryKey });
}

// --- The installation's processor catalog -------------------------------------------

export type AdminCatalogEntry = Schemas["AdminCatalogEntry"];

/** Every catalog entry, withdrawn ones included, newest first. */
export const adminCatalogQuery = queryOptions({
  queryKey: ["admin", "processor-catalog"],
  queryFn: async () => unwrap(await api.GET("/v1/admin/processor-catalog")),
});

/** After a change: the console's lists and the members' list of what is offered. */
async function refreshCatalog(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    refresh(queryClient),
    queryClient.invalidateQueries({ queryKey: ["processor-catalog"] }),
  ]);
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export interface CatalogEntryFields {
  readonly image: string | null;
  readonly note: string | null;
  /** The public keys of the processor this installation runs for the entry, if it runs one. */
  readonly publicKeys: { readonly x25519: string; readonly ed25519: string } | null;
}

/** Offers a processor from its descriptor file's exact bytes. */
export async function addCatalogEntry(
  queryClient: QueryClient,
  bytes: Uint8Array,
  fields: CatalogEntryFields,
  /** Offer it to this project only (a project-specific processor, contracts 1.63.0). */
  project?: string | null,
): Promise<AdminCatalogEntry> {
  const added = unwrap(
    await api.POST("/v1/admin/processor-catalog", {
      body: {
        descriptorBytes: base64(bytes),
        ...(fields.image && { image: fields.image }),
        ...(fields.note && { note: fields.note }),
        ...(fields.publicKeys && { publicKeys: fields.publicKeys }),
        ...(project && { project }),
      },
    }),
  );
  await refreshCatalog(queryClient);
  return added;
}

/** Changes an entry's image, note and public keys (null clears one). */
export async function updateCatalogEntry(
  queryClient: QueryClient,
  entryId: string,
  fields: CatalogEntryFields,
): Promise<void> {
  unwrap(
    await api.PATCH("/v1/admin/processor-catalog/{entry_id}", {
      params: { path: { entry_id: entryId } },
      body: fields,
    }),
  );
  await refreshCatalog(queryClient);
}

/** Stops offering an entry; projects that registered its processor keep it. */
export async function withdrawCatalogEntry(
  queryClient: QueryClient,
  entryId: string,
): Promise<void> {
  unwrap(
    await api.POST("/v1/admin/processor-catalog/{entry_id}/withdraw", {
      params: { path: { entry_id: entryId } },
    }),
  );
  await refreshCatalog(queryClient);
}

/** Deletes a withdrawn entry for good. */
export async function deleteCatalogEntry(queryClient: QueryClient, entryId: string): Promise<void> {
  unwrap(
    await api.DELETE("/v1/admin/processor-catalog/{entry_id}", {
      params: { path: { entry_id: entryId } },
    }),
  );
  await refreshCatalog(queryClient);
}

/** Which entries the console lists: those on offer (the default), withdrawn ones, or all. */
export type CatalogShow = "offered" | "withdrawn" | "all";

/**
 * The entries to list: those `show` names whose processor name, version or description contains
 * `text` (case-insensitive; blank matches every entry).
 */
export function filterCatalog(
  entries: readonly AdminCatalogEntry[],
  text: string,
  show: CatalogShow,
): AdminCatalogEntry[] {
  const needle = text.trim().toLocaleLowerCase();
  return entries.filter((entry) => {
    const withdrawn = entry.withdrawnAt !== null;
    if (show === "offered" ? withdrawn : show === "withdrawn" ? !withdrawn : false) return false;
    if (!needle) return true;
    const { name, version, description } = entry.descriptor;
    return [name, version, description].some(
      (value) => typeof value === "string" && value.toLocaleLowerCase().includes(needle),
    );
  });
}

// --- The installation's plugin catalog ---------------------------------------------

export type AdminPluginEntry = Schemas["AdminPluginEntry"];

/** Every plugin in the catalog, newest first. */
export const adminPluginsQuery = queryOptions({
  queryKey: ["admin", "plugins"],
  queryFn: async () => unwrap(await api.GET("/v1/admin/plugins")),
});

/** Adds a plugin package (disabled) from its manifest file's and module's exact bytes. */
export async function addPlugin(
  queryClient: QueryClient,
  manifest: Uint8Array,
  module: Uint8Array,
  files: readonly { readonly name: string; readonly bytes: Uint8Array }[] = [],
): Promise<AdminPluginEntry> {
  const added = unwrap(
    await api.POST("/v1/admin/plugins", {
      body: {
        manifestBytes: base64(manifest),
        moduleBytes: base64(module),
        files: files.map((file) => ({ name: file.name, bytes: base64(file.bytes) })),
      },
    }),
  );
  await refresh(queryClient);
  return added;
}

/** Enables or disables a plugin: web apps load it, or stop, from their next start. */
export async function setPluginEnabled(
  queryClient: QueryClient,
  entryId: string,
  enabled: boolean,
): Promise<void> {
  const params = { params: { path: { entry_id: entryId } } };
  unwrap(
    enabled
      ? await api.POST("/v1/admin/plugins/{entry_id}/enable", params)
      : await api.POST("/v1/admin/plugins/{entry_id}/disable", params),
  );
  await refresh(queryClient);
}

/** Removes a disabled plugin and its module. */
export async function removePlugin(queryClient: QueryClient, entryId: string): Promise<void> {
  unwrap(
    await api.DELETE("/v1/admin/plugins/{entry_id}", {
      params: { path: { entry_id: entryId } },
    }),
  );
  await refresh(queryClient);
}

/** Emails a project's admins that it ends on `endsOn` (YYYY-MM-DD). */
export async function sendEndNotice(projectId: string, endsOn: string): Promise<number> {
  const sent = unwrap(
    await api.POST("/v1/admin/projects/{project_id}/end-notice", {
      params: { path: { project_id: projectId } },
      body: { endsOn },
    }),
  );
  return sent.recipients;
}

/** Emails every project's admins that the terms of use change on `effectiveOn`. */
export async function sendTermsNotice(body: {
  effectiveOn: string;
  summary: string;
  requiredByLaw: boolean;
}): Promise<number> {
  return unwrap(await api.POST("/v1/admin/terms-notice", { body })).recipients;
}

export type AdminMaintenanceWindow = Schemas["AdminMaintenanceWindow"];
export type MaintenanceState = Schemas["MaintenanceState"];
export type Activity = Schemas["Activity"];
export type OnlineUser = Schemas["OnlineUser"];

/** The open maintenance window and the latest ones (architecture §42). */
export const adminMaintenanceQuery = queryOptions({
  queryKey: ["admin", "maintenance"],
  queryFn: async () => unwrap(await api.GET("/v1/admin/maintenance")),
  refetchInterval: 15_000,
});

/** Who is online, the work a restart interrupts, and active accounts per hour. */
export const activityQuery = queryOptions({
  queryKey: ["admin", "activity"],
  queryFn: async () => unwrap(await api.GET("/v1/admin/activity")),
  refetchInterval: 30_000,
});

/** The console's list and every page's banner show the change at once. */
async function maintenanceChanged(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: adminMaintenanceQuery.queryKey }),
    queryClient.invalidateQueries({ queryKey: ["instance", "maintenance"] }),
  ]);
}

export async function scheduleMaintenance(
  queryClient: QueryClient,
  body: Schemas["ScheduleMaintenance"],
): Promise<AdminMaintenanceWindow> {
  const window = unwrap(await api.POST("/v1/admin/maintenance", { body }));
  await maintenanceChanged(queryClient);
  return window;
}

export async function rescheduleMaintenance(
  queryClient: QueryClient,
  windowId: string,
  body: Schemas["RescheduleMaintenance"],
): Promise<AdminMaintenanceWindow> {
  const window = unwrap(
    await api.PATCH("/v1/admin/maintenance/{window_id}", {
      params: { path: { window_id: windowId } },
      body,
    }),
  );
  await maintenanceChanged(queryClient);
  return window;
}

export async function cancelMaintenance(
  queryClient: QueryClient,
  windowId: string,
): Promise<AdminMaintenanceWindow> {
  const window = unwrap(
    await api.POST("/v1/admin/maintenance/{window_id}/cancel", {
      params: { path: { window_id: windowId } },
    }),
  );
  await maintenanceChanged(queryClient);
  return window;
}

/** End now: a window in progress, or one whose start has passed, is done. */
export async function endMaintenance(
  queryClient: QueryClient,
  windowId: string,
): Promise<AdminMaintenanceWindow> {
  const window = unwrap(
    await api.POST("/v1/admin/maintenance/{window_id}/end", {
      params: { path: { window_id: windowId } },
    }),
  );
  await maintenanceChanged(queryClient);
  return window;
}
