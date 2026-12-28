/**
 * The setup draft of a project (its manifest, the encrypted-text switch and the note to members).
 *
 * Two copies: the crypto worker's encrypted draft store on this device (specs/ygg1 §10.2), written
 * at once, and, once the project has a key, the server's copy for the project's admins, sealed
 * like other admin-only text as a `project-text` small object whose object ID is the project's
 * (spec §4, architecture §4.7). The server copy is written a second after the last change, with
 * the revision it replaces; a second admin, or another device, continues from it. The local copy
 * remembers that revision and whether it holds changes the server lacks, so a draft typed offline
 * (or before the key existed) reaches the server on the next load. It lives under the `KEYED`
 * query prefix, so locking drops it from memory.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { ApiError, api, unwrap } from "../api/client.ts";
import { fromBase64, KEYED, keyWorker, toBase64 } from "../crypto/keys.ts";
import { projectKeysQuery } from "../projects/data.ts";

/** What a setup draft holds beside its manifest and the encrypted-text switch. */
interface Extras {
  /** The note to the project's people, emailed with version 2 or later; absent or empty: none. */
  readonly note?: string;
  /** The admin left dictation out of the new project (absent: it is added when offered). */
  readonly noDictation?: true;
}

/** A project's setup draft. */
export interface Draft extends Extras {
  /** The manifest as exact JSON text. */
  readonly manifest: string;
  /** The encrypted-text switch: names and guidelines are encrypted when published. */
  readonly encryptText: boolean;
}

/** What the draft store holds for a project. */
interface StoredDraft extends Extras {
  readonly format: 1;
  readonly manifest: string;
  /** Absent means off. */
  readonly encryptText?: boolean;
  /** The server revision this copy was read from or last written as; absent: none. */
  readonly base?: number;
  /** Changes the server does not have yet. Absent on drafts kept before the server copy. */
  readonly synced?: true;
}

/** What the server copy's small object holds (JSON). */
interface SealedDraft extends Extras {
  readonly format: 1;
  readonly manifest: string;
  readonly encryptText: boolean;
}

/** The server revision and sync state each project's draft is at, as this page knows it. */
const states = new Map<string, { base: number; synced: boolean }>();

const ref = (projectId: string) =>
  ({ context: { type: "project-text" }, objectId: projectId }) as const;
const path = (projectId: string) => ({ params: { path: { project_id: projectId } } });

/** A draft's note, when it has a non-empty one, and whether dictation was left out. */
const extrasOf = (draft: { readonly note?: unknown; readonly noDictation?: unknown }): Extras => ({
  ...(typeof draft.note === "string" && draft.note !== "" && { note: draft.note }),
  ...(draft.noDictation === true && { noDictation: true }),
});

function parseStored(text: string | null): StoredDraft | null {
  if (text === null) return null;
  try {
    const draft = JSON.parse(text) as StoredDraft;
    if (draft.format !== 1 || typeof draft.manifest !== "string") return null;
    return draft;
  } catch {
    return null;
  }
}

function writeLocal(projectId: string, draft: Draft, base: number, synced: boolean) {
  const stored: StoredDraft = {
    format: 1,
    manifest: draft.manifest,
    ...(draft.encryptText && { encryptText: true }),
    ...extrasOf(draft),
    ...(base > 0 && { base }),
    ...(synced && { synced: true }),
  };
  return keyWorker().saveDraft("manifest", projectId, JSON.stringify(stored));
}

/** The server copy, opened, or null when there is none. */
async function readServer(
  queryClient: QueryClient,
  projectId: string,
): Promise<{ draft: Draft; revision: number } | null> {
  const stored = unwrap(await api.GET("/v1/projects/{project_id}/setup-draft", path(projectId)));
  if (!stored) return null;
  await queryClient.ensureQueryData(projectKeysQuery(projectId));
  const bytes = await keyWorker().openSmall(
    projectId,
    stored.epoch,
    ref(projectId),
    fromBase64(stored.enc),
  );
  const sealed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as SealedDraft;
  if (sealed.format !== 1 || typeof sealed.manifest !== "string") return null;
  return {
    draft: {
      manifest: sealed.manifest,
      encryptText: sealed.encryptText === true,
      ...extrasOf(sealed),
    },
    revision: stored.revision,
  };
}

/** Reads the draft and, with `remote`, settles which copy wins (`draftQuery`). */
async function readDraft(
  client: QueryClient,
  projectId: string,
  remote: boolean,
): Promise<Draft | null> {
  const local = parseStored(await keyWorker().loadDraft("manifest", projectId));
  const localDraft: Draft | null = local && {
    manifest: local.manifest,
    encryptText: local.encryptText === true,
    ...extrasOf(local),
  };
  const base = local?.base ?? 0;
  const synced = local?.synced === true;
  states.set(projectId, { base, synced });
  if (!remote) return localDraft;
  let server: Awaited<ReturnType<typeof readServer>>;
  try {
    server = await readServer(client, projectId);
  } catch {
    // Offline, or the server copy does not open: keep working on this device's copy.
    return localDraft;
  }
  if (localDraft && !synced && (server?.revision ?? 0) === base) {
    // Changes made here from what the server holds: send them.
    void push(client, projectId, localDraft);
    return localDraft;
  }
  if (server === null) {
    // Published or discarded elsewhere since this device last wrote it.
    if (local) await keyWorker().deleteDraft("manifest", projectId);
    states.set(projectId, { base: 0, synced: true });
    return null;
  }
  states.set(projectId, { base: server.revision, synced: true });
  await writeLocal(projectId, server.draft, server.revision, true);
  return server.draft;
}

/**
 * The setup draft of `projectId`, or null when there is none. With `remote` (the project has a
 * key and takes writes), the server copy is read too: it wins unless this device holds changes
 * made from that same revision, which are then sent. A change made while it is read wins: the key
 * is made, and the draft read again, while the person already types.
 */
export const draftQuery = (projectId: string, remote: boolean) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "draft", remote],
    queryFn: async ({ client, queryKey }): Promise<Draft | null> => {
      const before = client.getQueryData<Draft | null>(queryKey);
      const read = await readDraft(client, projectId, remote);
      const now = client.getQueryData<Draft | null>(queryKey);
      return now === undefined || now === before ? read : now;
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/** Writes of each project's draft to this device, in the order they were made. */
const writes = new Map<string, Promise<void>>();
/** Each project's pending server write: its timer and the draft it will send. */
const pending = new Map<string, ReturnType<typeof setTimeout>>();
/** Server writes in flight, so they go one at a time and in order. */
const sending = new Map<string, Promise<void>>();

/** How long the server write waits after the last change. */
export const SERVER_DELAY_MS = 1000;

/** Called when another admin's version replaced this device's changes. */
let onReplaced: (() => void) | undefined;
/** Tells the page when another admin's draft replaced this device's changes (409). */
export function onDraftReplaced(callback: (() => void) | undefined) {
  onReplaced = callback;
}

function push(queryClient: QueryClient, projectId: string, draft: Draft): Promise<void> {
  const send = (sending.get(projectId) ?? Promise.resolve()).then(async () => {
    const state = states.get(projectId) ?? { base: 0, synced: false };
    await queryClient.ensureQueryData(projectKeysQuery(projectId));
    const sealed: SealedDraft = {
      format: 1,
      manifest: draft.manifest,
      encryptText: draft.encryptText,
      ...extrasOf(draft),
    };
    const { epoch, sealed: enc } = await keyWorker().sealSmall(
      projectId,
      ref(projectId),
      new TextEncoder().encode(JSON.stringify(sealed)),
    );
    try {
      const stored = unwrap(
        await api.PUT("/v1/projects/{project_id}/setup-draft", {
          ...path(projectId),
          body: { base: state.base, epoch, enc: toBase64(enc) },
        }),
      );
      const changedSince = pending.has(projectId);
      states.set(projectId, { base: stored.revision, synced: !changedSince });
      await (writes.get(projectId) ?? Promise.resolve()).catch(() => undefined);
      if (!changedSince) await writeLocal(projectId, draft, stored.revision, true);
    } catch (error) {
      if (error instanceof ApiError && error.slug === "draft-changed") {
        // Another admin wrote first: theirs is the draft now.
        clearTimeout(pending.get(projectId));
        pending.delete(projectId);
        states.set(projectId, { base: state.base, synced: true });
        await keyWorker().deleteDraft("manifest", projectId);
        await queryClient.invalidateQueries({ queryKey: [...KEYED, projectId, "draft"] });
        onReplaced?.();
        return;
      }
      // Kept on this device and sent with the next change or the next load.
      states.set(projectId, { base: state.base, synced: false });
    }
  });
  const quiet = send.catch(() => undefined);
  sending.set(projectId, quiet);
  return quiet;
}

/**
 * Replaces the draft at once on the page, then on this device after earlier writes, and with
 * `remote` on the server a second after the last change. The promise is this device's write.
 */
export function saveDraft(
  queryClient: QueryClient,
  projectId: string,
  remote: boolean,
  draft: Draft,
) {
  queryClient.setQueryData(draftQuery(projectId, remote).queryKey, draft);
  const state = states.get(projectId) ?? { base: 0, synced: false };
  states.set(projectId, { base: state.base, synced: false });
  const write = (writes.get(projectId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => writeLocal(projectId, draft, state.base, false));
  writes.set(projectId, write);
  if (remote) {
    clearTimeout(pending.get(projectId));
    pending.set(
      projectId,
      setTimeout(() => {
        pending.delete(projectId);
        void push(queryClient, projectId, draft);
      }, SERVER_DELAY_MS),
    );
  }
  return write;
}

/** Forgets the draft, here and on the server: once its manifest is published, or discarded. */
export async function deleteDraft(queryClient: QueryClient, projectId: string): Promise<void> {
  clearTimeout(pending.get(projectId));
  pending.delete(projectId);
  await writes.get(projectId)?.catch(() => undefined);
  await sending.get(projectId);
  unwrap(await api.DELETE("/v1/projects/{project_id}/setup-draft", path(projectId)));
  await keyWorker().deleteDraft("manifest", projectId);
  states.set(projectId, { base: 0, synced: true });
  queryClient.setQueriesData({ queryKey: [...KEYED, projectId, "draft"] }, null);
}
