/**
 * Covered parts of pictures and checked pictures from the server (`/projects/{id}/covers`), the
 * boxes opened in the crypto worker as annotations of the reserved task `ygg.covers@1`.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type { CoverBox } from "@yggdrasil/cornerstone/covers";
import type { AnnotationPayload } from "@yggdrasil/specs";
import { type Annotation, encryptedPayload, sealPayload } from "../annotate/api.ts";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { KEYED, keyWorker } from "../crypto/keys.ts";
import { sha256 } from "../processors/descriptor.ts";
import { type Project, projectKeysQuery } from "../projects/data.ts";
import { boxOf, COVERS_REF } from "./boxes.ts";

export type CoverRow = Schemas["CoverOut"];
export type PictureRow = Schemas["Picture"];
export type CheckProgress = Schemas["CheckProgress"];

/** A cover or a suggestion, opened. */
export interface Cover {
  readonly row: CoverRow;
  readonly payload: AnnotationPayload;
  readonly box: CoverBox;
}

/** A picture's covers as the server has them. */
export interface PictureCovers {
  readonly covers: readonly Cover[];
  /** A person's box that did not open: the picture must not show, since a part is unknown. */
  readonly unread: readonly CoverRow[];
}

/**
 * Whether pictures of the project may have covered parts: always asked while the mode is on, and
 * with it off unless the server says there are none.
 */
export const mayBeCovered = (project: Pick<Project, "anonymize" | "covered">) =>
  project.anonymize || project.covered !== false;

const path = (projectId: string) => ({ project_id: projectId });

export const coversKey = (projectId: string) => [...KEYED, projectId, "covers"] as const;

export const seriesCoversQuery = (projectId: string, seriesId: string) =>
  queryOptions({
    queryKey: [...coversKey(projectId), "series", seriesId],
    queryFn: async ({ client }): Promise<PictureCovers> => {
      await client.ensureQueryData(projectKeysQuery(projectId));
      return openCovers(projectId, await listCovers(projectId, seriesId));
    },
    staleTime: 15_000,
  });

async function listCovers(projectId: string, seriesId?: string): Promise<CoverRow[]> {
  const rows: CoverRow[] = [];
  let cursor: string | undefined;
  do {
    const page = unwrap(
      await api.GET("/v1/projects/{project_id}/covers", {
        params: {
          path: path(projectId),
          query: { limit: 1000, ...(seriesId && { seriesId }), ...(cursor && { cursor }) },
        },
      }),
    );
    rows.push(...page.items);
    cursor = page.next ?? undefined;
  } while (cursor);
  return rows;
}

async function openCovers(projectId: string, rows: readonly CoverRow[]): Promise<PictureCovers> {
  if (rows.length === 0) return { covers: [], unread: [] };
  const opened = await keyWorker().openAnnotations(
    projectId,
    // A cover has an annotation's envelope: opened and verified as one.
    rows.map((row) => encryptedPayload(row as unknown as Annotation)),
  );
  const covers: Cover[] = [];
  const unread: CoverRow[] = [];
  rows.forEach((row, n) => {
    const result = opened[n];
    const payload = result && "payload" in result ? result.payload : undefined;
    const box = payload && boxOf(row.id, row.target, payload);
    if (payload && box) covers.push({ row, payload, box });
    // A suggestion that does not open hides nothing yet; a person's box does.
    else if (row.status === "submitted") unread.push(row);
  });
  return { covers, unread };
}

export async function currentCover(
  projectId: string,
  seriesId: string,
  id: string,
): Promise<Cover | undefined> {
  const { covers } = await openCovers(projectId, await listCovers(projectId, seriesId));
  return covers.find(({ row }) => row.id === id);
}

export interface OpenedCovers {
  /** Every person's box on the project's pictures: what a release applies. */
  readonly rows: readonly CoverRow[];
  /** The boxes among them that did not open or verify. */
  readonly unread: ReadonlySet<string>;
}

export async function openProjectCovers(projectId: string): Promise<OpenedCovers> {
  const rows = (await listCovers(projectId)).filter((row) => row.status === "submitted");
  const { covers } = await openCovers(projectId, rows);
  const read = new Set(covers.map(({ row }) => row.id));
  return { rows, unread: new Set(rows.flatMap(({ id }) => (read.has(id) ? [] : [id]))) };
}

/** Every picture, in the worklist's order, with what was done to anonymize it. */
export const picturesQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...coversKey(projectId), "pictures"],
    queryFn: async (): Promise<PictureRow[]> => {
      const rows: PictureRow[] = [];
      let after: string | undefined;
      do {
        const page = unwrap(
          await api.GET("/v1/projects/{project_id}/covers/pictures", {
            params: { path: path(projectId), query: { limit: 1000, ...(after && { after }) } },
          }),
        );
        rows.push(...page.items);
        after = page.next ?? undefined;
      } while (after);
      return rows;
    },
    staleTime: 15_000,
  });

export const checkProgressQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...coversKey(projectId), "progress"],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/covers/progress", {
          params: { path: path(projectId) },
        }),
      ),
    staleTime: 15_000,
  });

/** Reads again what lists pictures and boxes, after a change of ours. */
export async function refreshCovers(client: QueryClient, projectId: string): Promise<void> {
  await client.invalidateQueries({ queryKey: coversKey(projectId) });
}

const seal = async (
  projectId: string,
  id: string,
  target: CoverRow["target"],
  payload: AnnotationPayload,
  derivedFrom: readonly string[],
  revision: number,
) => {
  const { enc, epoch, signedBy } = await sealPayload(
    projectId,
    { id, task: COVERS_REF, target, payload, derivedFrom },
    revision,
  );
  if (!signedBy) throw new Error("a cover is signed");
  return { enc, epoch, signedBy };
};

export async function createCover(
  projectId: string,
  id: string,
  target: CoverRow["target"],
  payload: AnnotationPayload,
  derivedFrom: readonly string[],
): Promise<CoverRow> {
  return unwrap(
    await api.POST("/v1/projects/{project_id}/covers", {
      params: { path: path(projectId) },
      body: {
        id,
        target,
        payload: await seal(projectId, id, target, payload, derivedFrom, 1),
        derivedFrom: [...derivedFrom],
      },
    }),
  );
}

export async function reviseCover(
  projectId: string,
  row: CoverRow,
  payload: AnnotationPayload,
): Promise<CoverRow> {
  const derivedFrom = row.provenance.derivedFrom ?? [];
  const revision = row.revision + 1;
  return unwrap(
    await api.POST("/v1/projects/{project_id}/covers/{cover_id}/revisions", {
      params: { path: { ...path(projectId), cover_id: row.id } },
      body: {
        revision,
        payload: await seal(projectId, row.id, row.target, payload, derivedFrom, revision),
        derivedFrom,
      },
    }),
  );
}

export async function removeCover(projectId: string, id: string): Promise<void> {
  unwrap(
    await api.DELETE("/v1/projects/{project_id}/covers/{cover_id}", {
      params: { path: { ...path(projectId), cover_id: id } },
    }),
  );
}

export async function setDismissed(projectId: string, id: string, on: boolean): Promise<void> {
  const params = { path: { ...path(projectId), cover_id: id } };
  const url = "/v1/projects/{project_id}/covers/{cover_id}/dismissed" as const;
  unwrap(await (on ? api.PUT(url, { params }) : api.DELETE(url, { params })));
}

/** SHA-256 over the files' IDs in ID order: what somebody who checks a picture had on screen. */
export async function filesDigest(files: readonly string[]): Promise<string> {
  const bytes = new Uint8Array(files.length * 16);
  [...files].sort().forEach((id, n) => {
    const hex = id.replaceAll("-", "");
    for (let at = 0; at < 16; at++) {
      bytes[n * 16 + at] = Number.parseInt(hex.slice(at * 2, at * 2 + 2), 16);
    }
  });
  return Array.from(await sha256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Says that nothing else needs hiding on a picture, whose `files` were on screen. */
export async function checkPicture(
  projectId: string,
  seriesId: string,
  files: readonly string[],
): Promise<void> {
  unwrap(
    await api.PUT("/v1/projects/{project_id}/covers/pictures/{series_id}/checked", {
      params: { path: { ...path(projectId), series_id: seriesId } },
      body: { files: await filesDigest(files) },
    }),
  );
}

/** Puts a picture back to check. */
export async function uncheckPicture(projectId: string, seriesId: string): Promise<void> {
  unwrap(
    await api.DELETE("/v1/projects/{project_id}/covers/pictures/{series_id}/checked", {
      params: { path: { ...path(projectId), series_id: seriesId } },
    }),
  );
}
