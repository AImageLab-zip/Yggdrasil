/**
 * Finding and reading agent replays: the files of a series' attachments (`ygg.attachment.file@1`)
 * whose media type is the replay's, whatever the task or project. A file is an encrypted derived
 * asset; it is decrypted, gunzipped and parsed in memory only.
 */
import { queryOptions } from "@tanstack/react-query";
import type { AttachedFile } from "@yggdrasil/specs";
import type { OpenedAnnotation } from "../annotate/api.ts";
import { KEYED } from "../crypto/keys.ts";
import { assetLoader } from "../data/assets.ts";
import { fetchRow } from "../data/verify.ts";
import {
  parseReplay,
  REPLAY_MEDIA_TYPE,
  type ReplayDocument,
  ReplayFormatError,
} from "./document.ts";

export const ATTACHMENT_TYPE = "ygg.attachment.file@1";

/** A replay file attached to a series, and the annotation that attaches it. */
export interface ReplayFile {
  readonly annotationId: string;
  readonly file: AttachedFile;
  /** When the annotation's current revision was written. */
  readonly modified: string;
}

/** The most bytes a replay may gunzip to: a run's masks are compressed far below it. */
export const MAX_REPLAY_BYTES = 512 * 1024 * 1024;

const isFile = (value: unknown): value is AttachedFile =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as AttachedFile).asset === "string" &&
  typeof (value as AttachedFile).name === "string" &&
  typeof (value as AttachedFile).mediaType === "string";

/** The replay files attached to series `seriesId` among `annotations`, the newest first. */
export function replayFiles(
  annotations: readonly OpenedAnnotation[] | undefined,
  seriesId: string | undefined,
): ReplayFile[] {
  if (!annotations || seriesId === undefined) return [];
  const found: ReplayFile[] = [];
  for (const { row, body } of annotations) {
    if (row.type !== ATTACHMENT_TYPE || row.deletedAt !== null) continue;
    if (row.target.kind !== "series" || row.target.id !== seriesId) continue;
    const files = (body as { files?: unknown } | undefined)?.files;
    if (!Array.isArray(files)) continue;
    for (const file of files) {
      if (isFile(file) && file.mediaType === REPLAY_MEDIA_TYPE) {
        found.push({ annotationId: row.id, file, modified: row.modified });
      }
    }
  }
  return found.sort((a, b) => b.modified.localeCompare(a.modified));
}

/** Gunzips `bytes` in memory (never a Blob or URL), refusing more than `limit` bytes out. */
export async function gunzip(
  bytes: Uint8Array<ArrayBuffer>,
  limit = MAX_REPLAY_BYTES,
): Promise<Uint8Array<ArrayBuffer>> {
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const reader = source.pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) {
      await reader.cancel();
      throw new Error("too-large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** A replay file's plaintext (gzip of the JSON document) as its document. */
export async function decodeReplay(bytes: Uint8Array<ArrayBuffer>): Promise<ReplayDocument> {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(await gunzip(bytes)));
  } catch (error) {
    if (error instanceof Error && error.message === "too-large") {
      throw new ReplayFormatError("file: too large");
    }
    throw new ReplayFormatError(
      error instanceof SyntaxError ? "json: not JSON" : "gzip: unreadable",
    );
  }
  return parseReplay(json);
}

/**
 * A replay attached to a series, decrypted (the asset its body names, never another row the
 * server answers with: `fetchRow`) and parsed; kept while it is open, with the project's other
 * decrypted data.
 */
export const replayQuery = (projectId: string, file: AttachedFile) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "replay", file.asset],
    queryFn: async (): Promise<ReplayDocument> => {
      const row = await fetchRow(projectId, "asset", file.asset);
      return decodeReplay(await assetLoader(projectId).read(row));
    },
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: false,
  });
