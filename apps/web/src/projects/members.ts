/**
 * A project's members, managed from an admin's app (specs/ygg1 §13, §14.3).
 *
 * Changes to roles, keys and membership are records the crypto worker signs on the head of the
 * log it verified (`crypto/service.ts`), so every change first reads the latest log into the
 * worker. When another admin's record lands first (`log-conflict`), it reads the log again, and
 * the worker re-checks the change against the new state before signing it once more.
 *
 * Key wraps follow the worker's policy: `autoAdmit` shares the project key only where the worker
 * allows it without asking; any other key waits for an admin to confirm its safety code.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { uuidv7 } from "@yggdrasil/crypto";
import { RpcError } from "@yggdrasil/plugin-api/rpc";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import { fromBase64, KEYED, keyWorker, toBase64 } from "../crypto/keys.ts";
import type { KeyCandidate, Rotation, SignedByMe } from "../crypto/service.ts";
import { allPages, invitationsQuery, projectKeysQuery, projectsQuery } from "./data.ts";

export type Member = Schemas["MemberOut"];

/** A member's name from their profile, or null until they give it. */
export function memberName(member: Pick<Member, "givenName" | "familyName">): string | null {
  const name = [member.givenName, member.familyName].filter(Boolean).join(" ").trim();
  return name || null;
}

/**
 * Members as their work names them (opinions, assignment loads): their profile name, else their
 * email; a name two members share is followed by the email, so their work stays apart.
 */
export function readerNames(
  members: readonly Pick<Member, "userId" | "givenName" | "familyName" | "email">[],
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const member of members) {
    const name = memberName(member);
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return new Map(
    members.map((member) => {
      const name = memberName(member);
      if (!name) return [member.userId, member.email];
      return [member.userId, (counts.get(name) ?? 0) > 1 ? `${name} (${member.email})` : name];
    }),
  );
}

/** As `initials` takes it: the member's profile names and email (an empty name stays out). */
export function memberProfile(member: Pick<Member, "givenName" | "familyName" | "email">) {
  return {
    email: member.email,
    profile:
      member.givenName || member.familyName
        ? {
            givenName: member.givenName ?? "",
            familyName: member.familyName ?? "",
          }
        : null,
  };
}
export type MemberFlags = Schemas["MemberFlags"];

const ADMISSIONS_KEY = [...KEYED, "admissions"] as const;

/** The built-in roles an admin assigns (spec §2). */
export const ROLES = ["admin", "annotator", "viewer"] as const;

export const NO_FLAGS: MemberFlags = {
  canUpload: false,
  canRunProcessors: false,
};

const PAGE = 500;

async function listMembers(projectId: string, state?: Member["state"]): Promise<Member[]> {
  return allPages<Member, string>(
    async (after) =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/members", {
          params: { path: { project_id: projectId }, query: { state, after, limit: PAGE } },
        }),
      ),
    (member) => member.userId,
    PAGE,
  );
}

/** The project's memberships, removed ones included. Needs `usage.read` (admins). */
export const membersQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "members"],
    queryFn: () => listMembers(projectId),
  });

/** The member's current keys as the worker reviews them; null until they set up keys. */
export function candidateOf(member: Member): KeyCandidate | null {
  if (!member.keys) return null;
  return {
    userId: member.userId,
    email: member.email,
    invitationId: member.invitationId,
    x25519: fromBase64(member.keys.x25519),
    ed25519: fromBase64(member.keys.ed25519),
  };
}

/** What the worker says about wrapping the project key to a waiting member's keys. */
export const keyReviewQuery = (projectId: string, member: Member) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "review", member.userId, member.keys?.fingerprint ?? null],
    queryFn: async ({ client }) => {
      const candidate = candidateOf(member);
      if (!candidate) return null;
      await client.ensureQueryData(projectKeysQuery(projectId));
      return keyWorker().reviewKey(projectId, candidate);
    },
    retry: false,
  });

/** A record the worker signed, as the API takes it. */
export function signed(record: SignedByMe): Schemas["SignedRecord"] {
  return {
    record: toBase64(record.record),
    signature: toBase64(record.signature),
    signer: record.signer,
  };
}

function rotation(next: Rotation): Schemas["Rotation"] {
  return {
    record: signed(next.record),
    chain: toBase64(next.chain),
    wraps: next.wraps.map((wrap) => ({ recipientId: wrap.recipientId, key: toBase64(wrap.key) })),
    ...(next.escrow && { escrow: toBase64(next.escrow) }),
  };
}

/** Problems that a fresh read of the log resolves: another admin changed it first. */
const STALE = new Set(["log-conflict", "epoch-conflict", "stale-epoch"]);
const RETRIES = 2;

/** Runs `submit` once the worker holds the latest log and keys, retrying lost races. */
export async function onLatestLog<T>(
  queryClient: QueryClient,
  projectId: string,
  submit: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await queryClient.fetchQuery({ ...projectKeysQuery(projectId), staleTime: 0 });
    try {
      return await submit();
    } catch (error) {
      if (attempt < RETRIES && error instanceof ApiError && STALE.has(error.slug)) continue;
      throw error;
    }
  }
}

/**
 * Drops what a membership change makes stale: members, the project, its keys and audit, and who
 * waits to be let in, so that the app shares the key at once with an invitee who has keys.
 */
export async function refreshMembers(queryClient: QueryClient, projectId: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["projects", projectId] }),
    queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey, exact: true }),
    queryClient.invalidateQueries({ queryKey: invitationsQuery.queryKey }),
    queryClient.invalidateQueries({ queryKey: projectKeysQuery(projectId).queryKey }),
    queryClient.invalidateQueries({ queryKey: [...KEYED, projectId, "review"] }),
    queryClient.invalidateQueries({ queryKey: ADMISSIONS_KEY }),
  ]);
}

const path = (projectId: string) => ({ path: { project_id: projectId } });
const memberPath = (projectId: string, userId: string) => ({
  path: { project_id: projectId, user_id: userId },
});

export interface Invitation {
  readonly email: string;
  readonly role: string;
  readonly flags: MemberFlags;
  readonly siteId: string | null;
}

/**
 * Invites someone with a signed `invitation` record; the server emails them. Someone who has
 * keys already is let in before this ends, as `autoAdmit` would: the emailed link then opens the
 * project. The invitation stands if that fails, and the app tries again (`admissionsQuery`).
 */
export async function invite(queryClient: QueryClient, projectId: string, invitation: Invitation) {
  // The record must carry the address as the server normalizes it.
  const email = invitation.email.trim().toLowerCase();
  const member = await onLatestLog(queryClient, projectId, async () => {
    const record = await keyWorker().signLogRecord(projectId, {
      type: "invitation",
      invitationId: uuidv7(),
      email,
      role: invitation.role,
    });
    return unwrap(
      await api.POST("/v1/projects/{project_id}/invitations", {
        params: path(projectId),
        body: { record: signed(record), flags: invitation.flags, siteId: invitation.siteId },
      }),
    );
  });
  if (member.state === "awaiting_key" && member.keys) {
    await inTurn(projectId, () => autoAdmit(queryClient, projectId, [member])).catch(
      () => undefined,
    );
  }
  return member;
}

export function changeRole(
  queryClient: QueryClient,
  projectId: string,
  userId: string,
  role: string,
) {
  return onLatestLog(queryClient, projectId, async () => {
    const record = await keyWorker().signLogRecord(projectId, {
      type: "role-change",
      userId,
      role,
    });
    return unwrap(
      await api.POST("/v1/projects/{project_id}/members/{user_id}/role", {
        params: memberPath(projectId, userId),
        body: signed(record),
      }),
    );
  });
}

/** Flags and site scope: the server's alone, unsigned. */
export async function updateAccess(
  projectId: string,
  userId: string,
  access: { flags: MemberFlags; siteId: string | null },
) {
  return unwrap(
    await api.PATCH("/v1/projects/{project_id}/members/{user_id}", {
      params: memberPath(projectId, userId),
      body: access,
    }),
  );
}

/** Removes a member (rotating the epoch) or revokes a pending invitation. */
export function remove(queryClient: QueryClient, projectId: string, member: Member) {
  return onLatestLog(queryClient, projectId, async () => {
    const removal = await keyWorker().removeMember(projectId, member);
    return unwrap(
      await api.POST("/v1/projects/{project_id}/removals", {
        params: path(projectId),
        body: {
          record: signed(removal.removal),
          rotation: removal.rotation && rotation(removal.rotation),
        },
      }),
    );
  });
}

/**
 * Rotates the project key on its own (`POST …/epochs`): what the admin's app offers once a key
 * change is confirmed, since the member's old keys still open the current key (YGG1 1.3 §14.3,
 * review finding R1-L3).
 */
export function rotateKey(queryClient: QueryClient, projectId: string) {
  return onLatestLog(queryClient, projectId, async () => {
    const next = await keyWorker().rotateProjectKey(projectId);
    return unwrap(
      await api.POST("/v1/projects/{project_id}/epochs", {
        params: path(projectId),
        body: rotation(next),
      }),
    );
  });
}

/**
 * Binds `candidate`'s keys and wraps the project key to them. Unless the worker's policy allows
 * it without asking, the admin must have `confirmed` the safety code; in a server-encrypted
 * project (`"without-code"`) it is enough that they say it was them.
 */
export function admit(
  queryClient: QueryClient,
  projectId: string,
  candidate: KeyCandidate,
  confirmed: boolean | "without-code",
) {
  return onLatestLog(queryClient, projectId, async () => {
    const admission = await keyWorker().admitMember(projectId, candidate, {
      confirmed: confirmed !== false,
      withoutCode: confirmed === "without-code",
    });
    return unwrap(
      await api.POST("/v1/projects/{project_id}/members/{user_id}/key", {
        params: memberPath(projectId, candidate.userId),
        body: {
          record: signed(admission.record),
          wrap: { epoch: admission.wrap.epoch, key: toBase64(admission.wrap.key) },
        },
      }),
    );
  });
}

/**
 * The server's keys for open projects, or null when it takes none (404 `open-projects-off`):
 * its X25519 escrow key and the Ed25519 key it signs records with (YGG1 1.11). Only an admin
 * of the project reads them.
 */
export const escrowKeyQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "escrow-key"],
    queryFn: async (): Promise<{ x25519: Uint8Array; signer: Uint8Array } | null> => {
      try {
        const { publicKey, signer } = unwrap(
          await api.GET("/v1/projects/{project_id}/escrow-key", { params: path(projectId) }),
        );
        return { x25519: fromBase64(publicKey), signer: fromBase64(signer) };
      } catch (error) {
        if (error instanceof ApiError && error.slug === "open-projects-off") return null;
        throw error;
      }
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/**
 * Makes the server an admin of an open project's log (YGG1 1.16), once and without asking: when
 * the verified log is open and the server is no admin of it yet, the admin's worker signs the
 * records and the server lets in, from then on, everyone who would wait for an admin. Nothing in
 * an end-to-end encrypted project, whatever the server says: the worker refuses to sign.
 */
export async function ensureServerAdmin(
  queryClient: QueryClient,
  projectId: string,
): Promise<void> {
  const needed = async () => {
    const { log } = await queryClient.fetchQuery({ ...projectKeysQuery(projectId), staleTime: 0 });
    return !!log && log.alert === null && log.open && !log.serverIsAdmin;
  };
  if (!(await needed())) return;
  const keys = await queryClient.fetchQuery(escrowKeyQuery(projectId));
  if (!keys) return;
  await onLatestLog(queryClient, projectId, async () => {
    // Another admin's app may have been first.
    if (!(await needed())) return;
    const records = await keyWorker().signServerAdmin(projectId, keys.signer);
    unwrap(
      await api.POST("/v1/projects/{project_id}/server-admin", {
        params: path(projectId),
        body: { records: records.map(signed) },
      }),
    );
  });
  await refreshMembers(queryClient, projectId);
}

/** `ensureServerAdmin` as a query: the app runs it once for each project that needs it. */
export const serverAdminQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "server-admin"],
    queryFn: async ({ client }) => {
      await inTurn(projectId, () => ensureServerAdmin(client, projectId));
      return null;
    },
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });

/** Why the worker declines an automatic admission: a key to confirm, or nothing to wrap. */
const NOT_AUTOMATIC = new Set(["confirmation-required", "record-refused"]);

/**
 * Shares the project key with every waiting member the worker admits without asking: invitees
 * whose keys this client has never seen. Returns their addresses. In an open project only the
 * server lets people in, and this app at most makes it an admin of the log first.
 */
async function autoAdmit(
  queryClient: QueryClient,
  projectId: string,
  listed?: readonly Member[],
): Promise<string[]> {
  const { log } = await queryClient.fetchQuery({ ...projectKeysQuery(projectId), staleTime: 0 });
  if (log && log.alert === null && log.open) {
    await ensureServerAdmin(queryClient, projectId);
    return [];
  }
  const waiting = (listed ?? (await listMembers(projectId, "awaiting_key"))).flatMap(
    (member) => candidateOf(member) ?? [],
  );
  const admitted: string[] = [];
  for (const candidate of waiting) {
    try {
      // The worker reviews the keys again on every fresh read of the log.
      await admit(queryClient, projectId, candidate, false);
      admitted.push(candidate.email);
    } catch (error) {
      const declined = error instanceof RpcError && NOT_AUTOMATIC.has(error.code);
      // The account's keys changed since the list was read: the next load sees the new ones.
      const changed = error instanceof ApiError && error.slug === "keys-changed";
      if (!declined && !changed) throw error;
    }
  }
  if (admitted.length > 0) await refreshMembers(queryClient, projectId);
  return admitted;
}

/** The shares under way, by project: two at once would only race for the head of its log. */
const sharing = new Map<string, Promise<unknown>>();

/** Runs `share` after the project's earlier ones: it finds admitted whom they let in. */
function inTurn<T>(projectId: string, share: () => Promise<T>): Promise<T> {
  const turn = (sharing.get(projectId) ?? Promise.resolve()).catch(() => undefined).then(share);
  sharing.set(projectId, turn);
  const done = () => {
    if (sharing.get(projectId) === turn) sharing.delete(projectId);
  };
  turn.then(done, done);
  return turn;
}

/**
 * `autoAdmit` as a query, once per set of people waiting (each invitation with its keys): the
 * app runs it for each project where the server says someone waits (`admissionsQuery`, with
 * those people), and the members page whenever it opens (listing them itself). Someone else
 * waiting, or the same person with other keys, is another query, so it runs again; those left
 * to an admin's confirmation are not tried again.
 */
export const autoAdmitQuery = (projectId: string, waiting?: readonly Member[]) =>
  queryOptions({
    queryKey: [
      ...KEYED,
      projectId,
      "auto-admit",
      waiting?.map((member) => [member.userId, member.invitationId, member.keys?.fingerprint]) ??
        null,
    ],
    queryFn: ({ client }) => inTurn(projectId, () => autoAdmit(client, projectId, waiting)),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });

export type PendingAdmissions = Schemas["PendingAdmissions"];

/** How often an admin's visible app asks who waits, and tries a share that failed again. */
export const ADMISSIONS_POLL_MS = 45_000;

/**
 * Who waits for the project key in each project the user manages (`GET /v1/me/admissions`),
 * asked again while the app is visible and when it becomes so: the server lists them from
 * plaintext membership rows, so the app opens only the projects where someone waits. Their keys
 * are still reviewed by the worker before a wrap.
 */
export const admissionsQuery = queryOptions({
  queryKey: ADMISSIONS_KEY,
  queryFn: async (): Promise<PendingAdmissions[]> => unwrap(await api.GET("/v1/me/admissions")),
  staleTime: ADMISSIONS_POLL_MS,
  // Not while the page is hidden (`refetchIntervalInBackground` is off).
  refetchInterval: ADMISSIONS_POLL_MS,
  refetchOnWindowFocus: true,
  retry: false,
});

/**
 * Says that another admin, whose second sign-in step was turned on (`since`) with nothing but their
 * mailbox behind it, is who they say: they act as an admin of the project again.
 */
export async function confirmStep(projectId: string, userId: string, since: string): Promise<void> {
  unwrap(
    await api.POST("/v1/projects/{project_id}/members/{user_id}/confirm", {
      params: { path: { project_id: projectId, user_id: userId } },
      body: { since },
    }),
  );
}
