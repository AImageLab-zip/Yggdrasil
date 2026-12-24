/**
 * What setting a project up changes on the server: the admin's declaration, the start of the
 * signed log and epoch 1 (specs/ygg1 §12.1, §13.3), and the first manifest version. Records are
 * signed by the crypto worker on the log it verified.
 */
import { type QueryClient, queryOptions, useQuery } from "@tanstack/react-query";
import type { Manifest } from "@yggdrasil/specs";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import { KEYED, keyWorker, toBase64 } from "../crypto/keys.ts";
import { processorsQuery } from "../processors/api.ts";
import {
  auditQuery,
  latestEventQuery,
  type Project,
  projectKeysQuery,
  projectQuery,
} from "../projects/data.ts";
import { ensureDeidSecret } from "../projects/deidSecret.ts";
import {
  ensureServerAdmin,
  escrowKeyQuery,
  onLatestLog,
  refreshMembers,
  signed,
} from "../projects/members.ts";
import type { DraftProblem } from "./check.ts";
import { deleteDraft } from "./draft.ts";
import { sealManifestText } from "./text.ts";

const path = (projectId: string) => ({ params: { path: { project_id: projectId } } });

/** The audit action recording the declaration of spec §8. */
export const DECLARE = "project.declare" as const;

/**
 * Whether the project's admin declared that its data is lost if every admin loses access, from its
 * audit chain. Only an end-to-end encrypted project asks it (spec §8): nothing is awaited in a
 * server-encrypted one.
 */
export function useDeclaration(project: Pick<Project, "id" | "encryption">) {
  const asked = project.encryption === "e2e";
  const event = useQuery({ ...latestEventQuery(project.id, DECLARE), enabled: asked });
  return {
    declared: !asked || !!event.data,
    event: event.data,
    isPending: asked && event.isPending,
    error: event.error,
  };
}

/** Records it. */
export async function declare(queryClient: QueryClient, project: Project): Promise<void> {
  unwrap(
    await api.POST("/v1/projects/{project_id}/declarations", {
      ...path(project.id),
      body: { unrecoverableData: true },
    }),
  );
  await queryClient.invalidateQueries({ queryKey: auditQuery(project.id).queryKey });
}

/** Runs `submit`; a record that lost a race to another tab of this account has done its work. */
async function unlessDone(submit: () => Promise<void>): Promise<void> {
  try {
    await submit();
  } catch (error) {
    if (!(error instanceof ApiError && error.slug === "log-conflict")) throw error;
  }
}

/**
 * Keys a project the server did not found, as its creator: the genesis record if the log has not
 * started, then epoch 1 wrapped to the log's members. An end-to-end encrypted project's worker
 * refuses a log it did not found (`createFirstEpoch`). A server-encrypted project from before the
 * server founded them (contracts of 23 December 2026) is made what it was marked: the `escrow`
 * record naming the server's escrow key before the epoch, whose key is then also wrapped to it,
 * and the server an admin of the log after it (YGG1 1.16).
 */
export async function keyProject(
  queryClient: QueryClient,
  { id: projectId, encryption }: Pick<Project, "id" | "encryption">,
): Promise<void> {
  const worker = keyWorker();
  const read = () => queryClient.fetchQuery({ ...projectKeysQuery(projectId), staleTime: 0 });
  let { log } = await read();
  if (log === null) {
    await unlessDone(async () => {
      const genesis = await worker.signGenesis(projectId);
      unwrap(
        await api.POST("/v1/projects/{project_id}/genesis", {
          ...path(projectId),
          body: signed(genesis),
        }),
      );
    });
    ({ log } = await read());
  }
  if (encryption === "server" && !(log && log.alert === null && log.open)) {
    const escrow = await queryClient.fetchQuery(escrowKeyQuery(projectId));
    if (!escrow) throw new Error("This server takes no server-encrypted projects.");
    await onLatestLog(queryClient, projectId, async () => {
      const record = await worker.signEscrow(projectId, escrow.x25519);
      unwrap(
        await api.POST("/v1/projects/{project_id}/escrow", {
          ...path(projectId),
          body: signed(record),
        }),
      );
    });
  }
  await onLatestLog(queryClient, projectId, async () => {
    const keys = queryClient.getQueryData(projectKeysQuery(projectId).queryKey);
    // Another tab of this account made it meanwhile.
    if (keys?.log && keys.log.alert === null && keys.log.epoch > 0) return;
    const first = await worker.createFirstEpoch(projectId, encryption);
    unwrap(
      await api.POST("/v1/projects/{project_id}/epochs", {
        ...path(projectId),
        body: {
          record: signed(first.record),
          wraps: first.wraps.map((wrap) => ({
            recipientId: wrap.recipientId,
            key: toBase64(wrap.key),
          })),
          ...(first.escrow && { escrow: toBase64(first.escrow) }),
        },
      }),
    );
  });
  // The project is set up already: if this fails, the app does it when it next opens.
  if (encryption === "server") {
    await ensureServerAdmin(queryClient, projectId).catch(() => undefined);
  }
  await Promise.all([
    refreshMembers(queryClient, projectId),
    queryClient.invalidateQueries({ queryKey: ["projects", projectId] }),
    queryClient.invalidateQueries({ queryKey: auditQuery(projectId).queryKey }),
  ]);
}

/**
 * `keyProject` as a query, run by itself while the project's setup is open (`useProjectKey`):
 * nobody has to turn encryption on.
 */
const projectKeyQuery = (project: Pick<Project, "id" | "encryption">) =>
  queryOptions({
    queryKey: [...KEYED, project.id, "make-key"],
    queryFn: async ({ client }) => {
      await keyProject(client, project);
      return null;
    },
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });

/**
 * Makes the project's key as soon as it may be: an end-to-end encrypted project's once its admin
 * recorded the declaration, a server-encrypted one's (from before the server made them) at once.
 * Returns how that stands, and `retry` after a failure.
 */
export function useProjectKey(project: Project, declared: boolean) {
  const due = project.epoch === 0 && declared;
  const made = useQuery({ ...projectKeyQuery(project), enabled: due });
  return {
    done: project.epoch > 0,
    /** It is being made, or the page is about to read that it was. */
    making: due && !made.isError,
    error: due ? made.error : null,
    retry: () => void made.refetch(),
  };
}

/**
 * Publishes `draft` (exact JSON text) with a `manifest` record over its UTF-8 bytes. With
 * `encryptText`, its names and guidelines are first encrypted under the current epoch. Creates
 * the project's `deid-uid` secret first if it has none. Processors are the pipeline's (YGG1 1.14,
 * the processors page): once the project has one, the manifest carries none, so any left in the
 * draft are dropped. `note`, for version 2 or later, is emailed to the members.
 */
export async function publish(
  queryClient: QueryClient,
  projectId: string,
  draft: string,
  version: number,
  encryptText: boolean,
  migration?: Schemas["Migration"],
  note?: string,
): Promise<string[]> {
  await publishManifest(queryClient, projectId, draft, version, encryptText, {
    migration,
    note,
    afterPublish: () => deleteDraft(queryClient, projectId),
  });
  return [];
}

/**
 * Publishes `text` as `publish` does, keeping the settings draft: the Processors page publishes
 * the tasks a processor needs this way, then adds them to the draft (`processors/neededTasks.ts`).
 */
export async function publishManifest(
  queryClient: QueryClient,
  projectId: string,
  draft: string,
  version: number,
  encryptText: boolean,
  {
    migration,
    note,
    afterPublish,
  }: {
    migration?: Schemas["Migration"] | undefined;
    note?: string | undefined;
    /** Runs once the version is published, before the page's queries refresh. */
    afterPublish?: () => Promise<void>;
  } = {},
): Promise<void> {
  // The worker needs the current epoch's key, which a cached read from before keying lacks.
  await queryClient.fetchQuery({ ...projectKeysQuery(projectId), staleTime: 0 });
  // Uploads de-identify with it; creating it now means it exists before any data.
  await ensureDeidSecret(queryClient, projectId);
  const project = await queryClient.fetchQuery({ ...projectQuery(projectId), staleTime: 0 });
  const text = publicationText(project, draft);
  const manifest = encryptText ? await sealManifestText(projectId, text) : text;
  const bytes = new TextEncoder().encode(manifest);
  const sha256 = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  await onLatestLog(queryClient, projectId, async () => {
    const record = await keyWorker().signLogRecord(projectId, {
      type: "manifest",
      version,
      sha256,
    });
    return unwrap(
      await api.POST("/v1/projects/{project_id}/manifests", {
        ...path(projectId),
        body: {
          manifest,
          record: signed(record),
          ...(migration && { migration }),
          ...(note?.trim() && { note: note.trim() }),
        },
      }),
    );
  });
  await afterPublish?.();
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["projects", projectId] }),
    queryClient.invalidateQueries({ queryKey: projectKeysQuery(projectId).queryKey }),
    // Migrated or archived annotations and answers.
    ...(migration ? [queryClient.invalidateQueries({ queryKey: [...KEYED, projectId] })] : []),
  ]);
  await queryClient.invalidateQueries({ queryKey: processorsQuery(projectId).queryKey });
}

/**
 * The text publishing `draft` sends, before its names are sealed: once the project has a pipeline
 * (YGG1 1.14) its processors are the pipeline's, so a draft's own are left out.
 */
export function publicationText(
  project: { readonly pipelineVersion?: number | null | undefined },
  draft: string,
): string {
  const parsed = JSON.parse(draft) as Partial<Manifest>;
  return project.pipelineVersion && parsed.processors !== undefined
    ? `${JSON.stringify({ ...parsed, processors: undefined }, null, 2)}\n`
    : draft;
}

/**
 * The server's dry run of the publication's checks on a draft that passes the client's own
 * (`POST …/manifests/check`, contracts 1.72.0): what only the server knows, such as duplicate JSON
 * members and what the project's pipeline needs. Writes nothing. The first version's site is
 * left out: the review step says it already. Pointers are into the manifest.
 */
export const manifestCheckQuery = (
  project: { readonly id: string; readonly pipelineVersion?: number | null | undefined },
  draft: string,
) =>
  queryOptions({
    queryKey: ["projects", project.id, "manifest-check", draft],
    queryFn: async (): Promise<DraftProblem[]> => {
      const checked = unwrap(
        await api.POST("/v1/projects/{project_id}/manifests/check", {
          params: { path: { project_id: project.id } },
          body: { manifest: publicationText(project, draft) },
        }),
      );
      return checked.problems
        .filter((problem) => problem.code !== "site-required")
        .map((problem) => ({
          pointer: problem.pointer.replace(/^\/manifest/, ""),
          code: problem.code,
          source: "check",
          detail: problem.detail,
        }));
    },
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: false,
  });

export { manifestQuery } from "../projects/published.ts";
