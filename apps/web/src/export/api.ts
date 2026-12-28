/**
 * Exports from an admin's app (spec §14, architecture §18): the project's export workers, their
 * registration and tokens, the exports list, and each export's link. Records are signed, keys
 * granted and parameters sealed in the crypto worker, on the log it verified; the page reads the
 * latest log into it before each change (`onLatestLog`).
 *
 * Trust, as for processors: a registration is signed from the descriptor bytes the admin
 * chose (or the hosting server announced), and the server's copy must then match the signed
 * record; an export worker's descriptor is used only once it checks against that record
 * (`verifiedWorkerDescriptor`), and keys are granted only to the X25519 key the verified log
 * names (the worker's `processorOf`).
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { statementHash, uuidv7 } from "@yggdrasil/crypto";
import { type ExportWorkerDescriptor, validate } from "@yggdrasil/specs";
import { api, authFetch, type Schemas, unwrap } from "../api/client.ts";
import { fromBase64, KEYED, keyWorker, toBase64 } from "../crypto/keys.ts";
import type { OpenedLogEntry } from "../crypto/service.ts";
import { canonicalJson, type PublicKeys, sha256 } from "../processors/descriptor.ts";
import { projectKeysQuery } from "../projects/data.ts";
import { onLatestLog, signed } from "../projects/members.ts";

export type ExportWorker = Schemas["ExportWorkerOut"];
export type BundledWorker = Schemas["BundledWorkerOut"];
export type ExportRow = Schemas["ExportOut"];
export type ExportStatus = Schemas["ExportStatus"];
export type Destination = Schemas["Destination"];
/** What a release is for: to share with others, or the project's own work. */
export type Purpose = Schemas["ExportPurpose"];

const WORKER_DESCRIPTOR = "urn:ygg:schema:export:worker-descriptor:1";
/** The fixed entry ID of every export worker's `processor` record (architecture §18). */
export const EXPORT_ENTRY = "export";

/** Exports a worker may still be working on: the list polls while one is. */
export const UNFINISHED: ReadonlySet<ExportStatus> = new Set([
  "queued",
  "claimed",
  "running",
  "uploading",
]);
/**
 * How recently a draft must have changed to count as being created: its creator posts
 * inputs in batches, each of which updates the row, so a draft untouched for longer was
 * interrupted. Another tab's creation in progress is then not offered for deletion.
 */
export const DRAFT_ACTIVE_MS = 120_000;

/** Whether `row` is a draft some tab is still filling, at time `now`. */
export function draftInProgress(
  row: { readonly status: ExportStatus; readonly updated: string },
  now = Date.now(),
): boolean {
  return row.status === "draft" && now - Date.parse(row.updated) < DRAFT_ACTIVE_MS;
}

/** Exports that ended: nothing changes them any more. */
export const ENDED: ReadonlySet<ExportStatus> = new Set([
  "expired",
  "revoked",
  "failed",
  "cancelled",
]);

const path = (projectId: string) => ({ path: { project_id: projectId } });
const workerPath = (projectId: string, workerId: string) => ({
  path: { project_id: projectId, worker_id: workerId },
});
const exportPath = (projectId: string, exportId: string) => ({
  path: { project_id: projectId, export_id: exportId },
});

/** The descriptor a worker was registered with (the server validated it against its schema). */
export function workerDescriptorOf(worker: ExportWorker): ExportWorkerDescriptor {
  return worker.descriptorDocument as unknown as ExportWorkerDescriptor;
}

export interface ParsedWorkerDescriptor {
  readonly descriptor: ExportWorkerDescriptor;
  /** The exact bytes the registration hashes. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: Uint8Array<ArrayBuffer>;
}

/**
 * SHA-256 (hex) of every descriptor the hosting server's export worker has shipped with
 * (`sdk/python-processor/src/yggdrasil_processor/export/export-worker-bundled.json`; a test
 * checks the current file is listed). Review finding R1-L1: the server's `deployment` label is
 * plaintext, but a registration's descriptor hash is in the admin's signed record, and this app
 * registers the hosting server's worker only with one of these. So a worker whose signed hash is
 * listed here is run by the server's operator, whatever the server labels it: the export
 * confirmation says so, and offers only the host's storage.
 */
export const BUNDLED_DESCRIPTORS: ReadonlySet<string> = new Set([
  // 0.4.0 (the statistics report).
  "b3768408ec344a4354baa4cbcb99a342867870fa7e7091eb4a00cb80698e495f",
  // 0.3.0 (the standard formats).
  "90d98c645e8d29f38b26e3b3a80c78eda60f5cd5beb15451f7fc2cb2babf050d",
  // 0.2.0 (tables and NIfTI labelmaps).
  "5f861167cba4957ac008605a100acac0d599014158e9a71afd38bc0980ea1041",
  // 0.1.0.
  "f1a8d9e04b80fd2c958d007ed8a1978cc67974c2420848a1bbbc05258bcd5137",
]);

function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether a signed descriptor hash is one of the hosting server's worker (`BUNDLED_DESCRIPTORS`). */
export function isBundledDescriptor(sha256: Uint8Array): boolean {
  return BUNDLED_DESCRIPTORS.has(hexOf(sha256));
}

/** Why a descriptor file was refused. */
export type DescriptorProblem =
  | { readonly code: "not-json" }
  | { readonly code: "invalid"; readonly pointer: string; readonly detail: string }
  /** The hosting server announced a descriptor this app does not know as its worker's. */
  | { readonly code: "not-bundled" };

export function isDescriptorProblem<T extends object>(
  value: T | DescriptorProblem,
): value is DescriptorProblem {
  return "code" in value;
}

/** An export-worker descriptor file's bytes, parsed and validated against its schema. */
export async function parseWorkerDescriptor(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<ParsedWorkerDescriptor | DescriptorProblem> {
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { code: "not-json" };
  }
  const result = validate(WORKER_DESCRIPTOR, document);
  if (!result.ok) {
    const [first] = result.errors;
    return { code: "invalid", pointer: first?.instancePath || "/", detail: first?.message ?? "" };
  }
  return { descriptor: result.value, bytes, sha256: await sha256(bytes) };
}

/** The project's export workers, oldest first, revoked ones included. */
export const exportWorkersQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "export-workers"],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/export-workers", { params: path(projectId) }),
      ),
    staleTime: 30_000,
  });

/** The hosting server's export worker, if it runs one and it announced itself. */
export const bundledWorkerQuery = queryOptions({
  queryKey: ["export-worker"],
  queryFn: async () => unwrap(await api.GET("/v1/export-worker")).bundled,
  staleTime: 60_000,
});

/** The project's exports, newest first (first page); polled while one is unfinished. */
export const exportsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "exports"],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/exports", {
          params: { ...path(projectId), query: { limit: 100 } },
        }),
      ),
    refetchInterval: (query) =>
      query.state.data?.items.some((row) => UNFINISHED.has(row.status) || draftInProgress(row))
        ? 3000
        : false,
  });

export async function refreshExports(queryClient: QueryClient, projectId: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["projects", projectId, "export-workers"] }),
    queryClient.invalidateQueries({ queryKey: ["projects", projectId, "exports"] }),
    queryClient.invalidateQueries({ queryKey: ["projects", projectId, "audit"] }),
  ]);
}

/**
 * What a worker's served descriptor says once checked against its signed `processor` record in
 * the verified log: the exact bytes hash to the record's `descriptorSha256` and parse to the
 * served document, the entry is `export` and the access per-job. `unverified` without bytes.
 */
export type WorkerCheck =
  | {
      readonly status: "verified";
      readonly descriptor: ExportWorkerDescriptor;
      /**
       * The signed descriptor is the hosting server's worker's (`isBundledDescriptor`): its
       * operator decrypts the exports, whatever the server's `deployment` label says (R1-L1).
       */
      readonly bundled: boolean;
    }
  | { readonly status: "unverified" }
  | { readonly status: "mismatch" };

interface SignedRegistration {
  readonly entryId: string;
  readonly access: string;
  readonly descriptorSha256: Uint8Array;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

export async function checkWorker(
  served: Pick<ExportWorker, "descriptorBytes" | "descriptorDocument" | "access">,
  record: SignedRegistration | undefined,
): Promise<WorkerCheck> {
  if (!record || record.entryId !== EXPORT_ENTRY || record.access !== "per-job") {
    return { status: "mismatch" };
  }
  if (served.access !== "per-job") return { status: "mismatch" };
  if (!served.descriptorBytes) return { status: "unverified" };
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64(served.descriptorBytes);
  } catch {
    return { status: "mismatch" };
  }
  if (!sameBytes(await sha256(bytes), record.descriptorSha256)) return { status: "mismatch" };
  const parsed = await parseWorkerDescriptor(bytes);
  if (isDescriptorProblem(parsed)) return { status: "mismatch" };
  if (canonicalJson(parsed.descriptor) !== canonicalJson(served.descriptorDocument)) {
    return { status: "mismatch" };
  }
  return {
    status: "verified",
    descriptor: parsed.descriptor,
    bundled: isBundledDescriptor(record.descriptorSha256),
  };
}

/**
 * Whether the hosting server's operator runs `worker`: the server says so, or the descriptor its
 * signed registration names is the hosting server's worker's (`WorkerCheck.bundled`). Only the
 * server's label can be faked, and only toward "bundled" does it count (review finding R1-L1).
 */
export function operatorRuns(worker: ExportWorker, check: WorkerCheck | undefined): boolean {
  return worker.deployment === "bundled" || (check?.status === "verified" && check.bundled);
}

/** A worker's served descriptor checked against its record in the verified log. */
export const workerCheckQuery = (projectId: string, worker: ExportWorker) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "export-workers", worker.id, "check", worker.descriptorBytes],
    queryFn: async ({ client }): Promise<WorkerCheck> => {
      const recordOf = async (fresh: boolean) => {
        const { log } = await client.fetchQuery({
          ...projectKeysQuery(projectId),
          ...(fresh && { staleTime: 0 }),
        });
        return log && log.alert === null
          ? log.processors.find((p) => p.id === worker.id && p.active)
          : undefined;
      };
      const record = (await recordOf(false)) ?? (await recordOf(true));
      return checkWorker(worker, record);
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

export class ExportTrustError extends Error {
  constructor(
    readonly code: "served-mismatch" | "descriptor-unverified" | "not-announced",
    message: string,
  ) {
    super(message);
    this.name = "ExportTrustError";
  }
}

/** The worker's descriptor as its signed record allows; refuses one that does not check. */
export async function verifiedWorkerDescriptor(
  queryClient: QueryClient,
  projectId: string,
  worker: ExportWorker,
): Promise<ExportWorkerDescriptor> {
  const check = await queryClient.fetchQuery(workerCheckQuery(projectId, worker));
  if (check.status !== "verified") {
    throw new ExportTrustError(
      "descriptor-unverified",
      "the export worker's descriptor is not the one an admin signed",
    );
  }
  return check.descriptor;
}

export interface WorkerRegistration {
  readonly descriptor: ParsedWorkerDescriptor;
  readonly keys: PublicKeys;
}

export interface RegisteredWorker {
  readonly worker: ExportWorker;
  readonly token: string;
}

/** What the admin signs for an export worker, shown before anything is signed. */
export interface WorkerRecordPreview {
  readonly entryId: string;
  readonly access: "per-job";
  readonly descriptorSha256: string;
  readonly x25519: string;
  readonly ed25519: string;
}

export function recordPreview({ descriptor, keys }: WorkerRegistration): WorkerRecordPreview {
  return {
    entryId: EXPORT_ENTRY,
    access: "per-job",
    descriptorSha256: hexOf(descriptor.sha256),
    x25519: keys.x25519,
    ed25519: keys.ed25519,
  };
}

/** The hosting server's worker as a registration: its announced keys and descriptor bytes. */
export async function bundledRegistration(
  bundled: BundledWorker,
): Promise<WorkerRegistration | DescriptorProblem> {
  const parsed = await parseWorkerDescriptor(fromBase64(bundled.descriptorBytes));
  if (isDescriptorProblem(parsed)) return parsed;
  // Only a descriptor known as the hosting server's worker's, so that the signed hash tells
  // every member's app this registration is the operator's (R1-L1).
  if (!isBundledDescriptor(parsed.sha256)) return { code: "not-bundled" };
  return { descriptor: parsed, keys: bundled.publicKeys };
}

/**
 * Registers an export worker with an admin-signed `processor` record (entry `export`, per-job
 * access, the descriptor's SHA-256 and the operator's keys; a registration ID chosen here). The
 * server makes it `bundled` when the keys are the hosting server's announced ones. The token is
 * in the result only. Nothing more happens unless the server's copy is the one signed.
 */
export async function registerWorker(
  queryClient: QueryClient,
  projectId: string,
  { descriptor, keys }: WorkerRegistration,
): Promise<RegisteredWorker> {
  const registered = await onLatestLog(queryClient, projectId, async () => {
    const record = await keyWorker().signLogRecord(projectId, {
      type: "processor",
      processorId: uuidv7(),
      entryId: EXPORT_ENTRY,
      descriptorSha256: descriptor.sha256,
      x25519: fromBase64(keys.x25519),
      ed25519: fromBase64(keys.ed25519),
      access: "per-job",
    });
    return unwrap(
      await api.POST("/v1/projects/{project_id}/export-workers", {
        params: path(projectId),
        body: {
          descriptor:
            descriptor.descriptor as unknown as Schemas["ExportWorkerRegistrationRequest"]["descriptor"],
          descriptorBytes: toBase64(descriptor.bytes),
          publicKeys: keys,
          signed: signed(record),
        },
      }),
    );
  });
  const worker = unwrap(
    await api.GET("/v1/projects/{project_id}/export-workers/{worker_id}", {
      params: workerPath(projectId, registered.processor.id),
    }),
  );
  const served = await checkWorker(worker, {
    entryId: EXPORT_ENTRY,
    access: "per-job",
    descriptorSha256: descriptor.sha256,
  });
  await refreshExports(queryClient, projectId);
  if (served.status !== "verified") {
    throw new ExportTrustError(
      "served-mismatch",
      "the server's copy of the registration is not the one signed",
    );
  }
  return { worker, token: registered.token };
}

/**
 * What keeps the hosting server's worker registered in an open project (`ownWorkerQuery`): whether
 * to register it, as announced now, and which of its earlier registrations to end. A registration
 * with a release under way waits: the worker packages it under the descriptor that registration
 * signed. One revoked before, when people still could, does not count: nobody chooses here.
 */
export function ownWorkerPlan(
  bundled: Pick<BundledWorker, "descriptorBytes">,
  workers: readonly ExportWorker[],
  exports: readonly Pick<ExportRow, "worker" | "status">[],
): { readonly register: boolean; readonly revoke: readonly string[] } {
  const active = workers.filter((w) => w.deployment === "bundled" && w.status === "active");
  const isCurrent = (w: ExportWorker) => !w.stale && w.descriptorBytes === bundled.descriptorBytes;
  const busy = new Set(
    exports.filter((e) => e.status === "draft" || UNFINISHED.has(e.status)).map((e) => e.worker),
  );
  return {
    register: !active.some(isCurrent),
    revoke: active.filter((w) => !isCurrent(w) && !busy.has(w.id)).map((w) => w.id),
  };
}

/**
 * In an open project, registers the hosting server's worker by itself, once an admin opens the
 * releases: the server reads the project's data anyway, so there is nothing to decide. Only on the
 * word of the verified log, never the server's `open` flag; an end-to-end encrypted project's
 * admins register it after reading that the operator sees what it packages. Answers whether that
 * worker is running, and asks again every minute, so a new release follows a stop, new keys or an
 * upgrade while the page stays open.
 */
export const ownWorkerQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "own-export-worker"],
    queryFn: async ({ client }): Promise<boolean> => {
      const { log } = await client.fetchQuery(projectKeysQuery(projectId));
      if (!log || log.alert !== null || !log.open) return false;
      const bundled = await client.fetchQuery({ ...bundledWorkerQuery, staleTime: 0 });
      if (!bundled) return false;
      const workers = await client.fetchQuery({ ...exportWorkersQuery(projectId), staleTime: 0 });
      const { items } = await client.fetchQuery(exportsQuery(projectId));
      const { register, revoke } = ownWorkerPlan(bundled, workers, items);
      if (register) {
        const registration = await bundledRegistration(bundled);
        if (isDescriptorProblem(registration)) return false;
        await registerWorker(client, projectId, registration);
      }
      for (const id of revoke) await revokeWorker(client, projectId, id);
      return bundled.live;
    },
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: 1,
  });

/** A new token for an institution-run worker; the previous one stops at once. */
export async function rotateWorkerToken(
  queryClient: QueryClient,
  projectId: string,
  workerId: string,
): Promise<string> {
  const { token } = unwrap(
    await api.POST("/v1/projects/{project_id}/export-workers/{worker_id}/token", {
      params: workerPath(projectId, workerId),
    }),
  );
  await refreshExports(queryClient, projectId);
  return token;
}

/** Revokes the worker at once: no token, its unfinished exports cancelled. Final. */
export async function revokeWorker(
  queryClient: QueryClient,
  projectId: string,
  workerId: string,
): Promise<void> {
  unwrap(
    await api.DELETE("/v1/projects/{project_id}/export-workers/{worker_id}/token", {
      params: workerPath(projectId, workerId),
    }),
  );
  await refreshExports(queryClient, projectId);
}

// --- Links -------------------------------------------------------------------------------------

/** A new link token: `ygx_` and 256 random bits, unpadded URL-safe base64. */
export function newLinkToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const text = toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  bytes.fill(0);
  return `ygx_${text}`;
}

/** The link anyone downloads from, on this app's origin. */
export function linkUrl(token: string): string {
  return `${window.location.origin}/x/${token}`;
}

/** Crockford's base32: no I, L, O or U, so a code read aloud or retyped is hard to get wrong. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The request header a protected link's code travels in (never the URL). */
export const CODE_HEADER = "X-Ygg-Link-Code";

/**
 * A new link code: 20 characters of Crockford's base32, 100 random
 * bits, in four groups of five. The server refuses any other shape, so a code is never weak.
 */
export function newLinkCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const chars = Array.from(bytes, (byte) => CROCKFORD[byte & 31]).join("");
  bytes.fill(0);
  return [0, 5, 10, 15].map((at) => chars.slice(at, at + 5)).join("-");
}

/** A link as admins copy it: the URL and, for a protected link, its code. */
export interface SharedLink {
  readonly url: string;
  readonly code: string | null;
}

/** The sealed copy's plaintext: the token, then the code on a second line when there is one. */
export function sealedLinkText(token: string, code: string | null): string {
  return code ? `${token}\n${code}` : token;
}

/** The token and code of a sealed copy's plaintext (`sealedLinkText`). */
export function parseSealedLink(text: string): { token: string; code: string | null } {
  const [token = "", code] = text.split("\n");
  return { token, code: code || null };
}

const encoder = new TextEncoder();

/**
 * Sets (or replaces) an export's link: a new token, and with `protect` a new code, sent with
 * their copy sealed for the project's admins (an `export-link` small object whose ID is the
 * export's). Returns the link and its code; the server keeps only their hashes.
 */
export async function setLink(
  queryClient: QueryClient,
  projectId: string,
  exportId: string,
  { protect }: { protect: boolean },
): Promise<SharedLink> {
  const token = newLinkToken();
  const code = protect ? newLinkCode() : null;
  await onLatestLog(queryClient, projectId, async () => {
    const { epoch, sealed } = await keyWorker().sealSmall(
      projectId,
      { context: { type: "export-link" }, objectId: exportId },
      encoder.encode(sealedLinkText(token, code)),
    );
    return unwrap(
      await api.PUT("/v1/projects/{project_id}/exports/{export_id}/link", {
        params: exportPath(projectId, exportId),
        body: {
          token,
          ...(code && { code }),
          link: { id: exportId, epoch, enc: toBase64(sealed) },
        },
      }),
    );
  });
  await queryClient.invalidateQueries({ queryKey: ["projects", projectId, "exports"] });
  return { url: linkUrl(token), code };
}

/** The export's link and code, from the sealed copy, opened in the worker. */
export async function openLink(projectId: string, row: ExportRow): Promise<SharedLink> {
  if (!row.link) throw new Error("the export has no link");
  const bytes = await keyWorker().openSmall(
    projectId,
    row.link.epoch,
    { context: { type: "export-link" }, objectId: row.id },
    fromBase64(row.link.enc),
  );
  const { token, code } = parseSealedLink(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  return { url: linkUrl(token), code };
}

export const linkQuery = (projectId: string, row: ExportRow) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "exports", row.id, "link", row.link?.enc ?? null],
    queryFn: async ({ client }) => {
      await client.ensureQueryData(projectKeysQuery(projectId));
      return openLink(projectId, row);
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/**
 * What an export link answers as JSON, at `path` (`/x/…`): with its code when it has one, and with
 * the session, which only an internal release's link reads (and answers 401 without).
 */
export function linkFetch(path: string, code: string | null): Promise<Response> {
  return authFetch(
    new Request(new URL(`${path}?format=json`, window.location.origin), {
      headers: { Accept: "application/json", ...(code && { [CODE_HEADER]: code }) },
      credentials: "same-origin",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    }),
  );
}

/**
 * Where an admin's own Download of a ready release goes, through its link (so it counts as a
 * download of the link): a one-part archive's fresh storage URL, asked for with the link's code
 * when it has one; for several parts, the link's page, which lists them.
 */
export async function releaseDownload(
  projectId: string,
  row: ExportRow,
): Promise<{ readonly url: string; readonly page: boolean }> {
  const { url, code } = await openLink(projectId, row);
  const token = url.slice(url.lastIndexOf("/") + 1);
  if (row.parts.length > 1) return { url: `/download#${token}`, page: true };
  const response = await linkFetch(`/x/${token}/1`, code);
  if (!response.ok) throw new Error(`the release's link answered ${response.status}`);
  return { url: ((await response.json()) as { url: string }).url, page: false };
}

/** The release's title, from the copy sealed for the admins; null when it has none. */
export const titleQuery = (projectId: string, row: ExportRow) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "exports", row.id, "title", row.title?.enc ?? null],
    queryFn: async ({ client }): Promise<string | null> => {
      const { title } = row;
      if (!title) return null;
      await client.ensureQueryData(projectKeysQuery(projectId));
      const bytes = await keyWorker().openSmall(
        projectId,
        title.epoch,
        { context: { type: "project-text" }, objectId: title.id },
        fromBase64(title.enc),
      );
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/** Revokes a ready export: the link stops at once and its files are deleted. */
export async function revokeExport(
  queryClient: QueryClient,
  projectId: string,
  exportId: string,
): Promise<void> {
  unwrap(
    await api.POST("/v1/projects/{project_id}/exports/{export_id}:revoke", {
      params: exportPath(projectId, exportId),
    }),
  );
  await refreshExports(queryClient, projectId);
}

/** Cancels an unfinished export (or deletes a draft): its stored parts are deleted. */
export async function cancelExport(
  queryClient: QueryClient,
  projectId: string,
  exportId: string,
): Promise<void> {
  unwrap(
    await api.POST("/v1/projects/{project_id}/exports/{export_id}:cancel", {
      params: exportPath(projectId, exportId),
    }),
  );
  await refreshExports(queryClient, projectId);
}

/** A failed export's details, signed by its worker and bound to the export, opened. */
export const exportErrorQuery = (projectId: string, row: ExportRow) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "exports", row.id, "error", row.updated],
    queryFn: async ({ client }): Promise<OpenedLogEntry | null> => {
      await client.ensureQueryData(projectKeysQuery(projectId));
      const detail = unwrap(
        await api.GET("/v1/projects/{project_id}/exports/{export_id}", {
          params: { ...exportPath(projectId, row.id), query: { limit: 1 } },
        }),
      );
      if (!detail.error) return null;
      const content = detail.error.content;
      const [opened] = await keyWorker().openJobLogs(
        projectId,
        {
          id: row.id,
          processor: row.worker,
          statementHash: detail.statement
            ? statementHash(fromBase64(detail.statement.statement))
            : null,
        },
        [
          {
            id: detail.error.id,
            epoch: content.epoch,
            sealedKey: fromBase64(content.sealedKey),
            ciphertext: fromBase64(content.ciphertext),
            signature: content.signature ? fromBase64(content.signature) : null,
          },
        ],
      );
      return opened ?? null;
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
