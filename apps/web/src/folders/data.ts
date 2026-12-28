/**
 * The project's folders from the server, their names opened in the crypto worker, and what an
 * admin does to them (`/projects/{id}/folders`). A name is `enc_meta` of kind `folder`, sealed
 * here like a patient's.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { uuidv7 } from "@yggdrasil/crypto";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { KEYED, keyWorker } from "../crypto/keys.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { projectKeysQuery } from "../projects/data.ts";
import { sealMeta } from "../upload/sealing.ts";
import type { Folder, Folders } from "./model.ts";

/** The highest revision verified per folder on this page: a lower one is refused. */
const revisions = new Map<string, number>();

async function openFolders(projectId: string, listed: Schemas["Folders"]): Promise<Folders> {
  const opened =
    listed.items.length === 0
      ? []
      : await keyWorker().openRows(
          projectId,
          "folder",
          listed.items.map(({ id, encMeta }) => {
            const minRevision = revisions.get(id);
            return {
              id,
              parentId: null,
              encMeta,
              ...(minRevision !== undefined && { minRevision }),
            };
          }),
        );
  const metas = new Map(opened.map((row) => [row.id, row]));
  return {
    items: listed.items.map((folder): Folder => {
      const row = metas.get(folder.id);
      const meta = row && "meta" in row && row.meta.kind === "folder" ? row.meta : undefined;
      if (row && "meta" in row) revisions.set(folder.id, row.revision);
      return {
        id: folder.id,
        name: meta?.name,
        revision: folder.encMeta.revision,
        readers: folder.readers,
        patients: folder.patients,
        done: folder.done,
        total: folder.total,
      };
    }),
    none: listed.noFolder,
    people: new Map(listed.people.map(({ userId, name }) => [userId, name ?? undefined])),
  };
}

const path = (projectId: string) => ({ path: { project_id: projectId } });

export const foldersQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "folders"],
    queryFn: async ({ client }): Promise<Folders> => {
      await client.ensureQueryData(projectKeysQuery(projectId));
      const listed = unwrap(
        await api.GET("/v1/projects/{project_id}/folders", { params: path(projectId) }),
      );
      return openFolders(projectId, listed);
    },
    structuralSharing: false,
    staleTime: 15_000,
  });

/** The names this member could read, by folder ID: an export's worker gets them (`texts`). */
export async function folderNames(
  client: QueryClient,
  projectId: string,
): Promise<Record<string, string>> {
  const { items } = await client.fetchQuery({ ...foldersQuery(projectId), staleTime: 0 });
  return Object.fromEntries(items.flatMap(({ id, name }) => (name ? [[id, name]] : [])));
}

/** After folders changed: their list, the patients' places and everybody's open work. */
export async function refreshFolders(client: QueryClient, projectId: string): Promise<void> {
  await Promise.all([
    client.invalidateQueries({ queryKey: foldersQuery(projectId).queryKey }),
    client.invalidateQueries({ queryKey: projectIndexQuery(projectId).queryKey }),
    client.invalidateQueries({ queryKey: [projectId, "annotations"] }),
    client.invalidateQueries({ queryKey: ["projects", projectId, "annotations"] }),
  ]);
}

// --- What an admin does -----------------------------------------------------------------------

export async function createFolder(projectId: string, name: string): Promise<string> {
  const id = uuidv7();
  const encMeta = await sealMeta(projectId, id, { kind: "folder", name }, null);
  unwrap(
    await api.POST("/v1/projects/{project_id}/folders", {
      params: path(projectId),
      body: { id, encMeta },
    }),
  );
  return id;
}

export async function renameFolder(projectId: string, folder: Folder, name: string): Promise<void> {
  const encMeta = await sealMeta(
    projectId,
    folder.id,
    { kind: "folder", name },
    null,
    folder.revision + 1,
  );
  unwrap(
    await api.PATCH("/v1/projects/{project_id}/folders/{folder_id}", {
      params: { path: { project_id: projectId, folder_id: folder.id } },
      body: { encMeta },
    }),
  );
}

export async function deleteFolder(projectId: string, folderId: string): Promise<void> {
  unwrap(
    await api.DELETE("/v1/projects/{project_id}/folders/{folder_id}", {
      params: { path: { project_id: projectId, folder_id: folderId } },
    }),
  );
}

export async function orderFolders(projectId: string, folderIds: string[]): Promise<void> {
  unwrap(
    await api.PUT("/v1/projects/{project_id}/folders/order", {
      params: path(projectId),
      body: { folderIds },
    }),
  );
}

export async function setFolderReaders(
  projectId: string,
  folderId: string,
  userIds: readonly string[],
): Promise<void> {
  unwrap(
    await api.PUT("/v1/projects/{project_id}/folders/{folder_id}/readers", {
      params: { path: { project_id: projectId, folder_id: folderId } },
      body: { userIds: [...userIds] },
    }),
  );
}

/** Patients one request moves at most (`MAX_MOVED` on the server). */
const MOVED_AT_ONCE = 5000;

export async function movePatients(
  projectId: string,
  folderId: string | null,
  patientIds: readonly string[],
): Promise<void> {
  for (let at = 0; at < patientIds.length; at += MOVED_AT_ONCE) {
    unwrap(
      await api.POST("/v1/projects/{project_id}/folders/move", {
        params: path(projectId),
        body: { folderId, patientIds: patientIds.slice(at, at + MOVED_AT_ONCE) },
      }),
    );
  }
}
