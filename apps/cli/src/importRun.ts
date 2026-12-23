/**
 * Runs an annotation import (`ygg annotate`, `ygg upload --annotations`): each matched mask read
 * and checked, written as the platform's labelmap, encrypted and uploaded as a derived asset of
 * its series (attached files byte for byte, as format `attachment`, like the web app's), then its
 * annotation created as the dataset's (sealed and signed as the importing member's, `dataset`
 * set). What is done is kept (`ImportState`), so running the command again after an interruption
 * sends only what is left; a target that already holds the dataset's attachment of the task is
 * not sent again either, kept state or not.
 */
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { draftStoreKey, type Identity, openSmallObject, sealSmallObject } from "@yggdrasil/crypto";
import { type AttachedFile, validate } from "@yggdrasil/specs";
import { isAbort, withRetry } from "@yggdrasil/upload/retry";
import { type TransferApi, transferAssets } from "@yggdrasil/upload/transfer";
import {
  type Candidate,
  type FilesCandidate,
  filesPayload,
  labelmapOf,
  MAX_ATTACHMENT_BYTES,
  type MaskCandidate,
  MaskError,
  maskPayload,
  newAnnotationId,
  readMask,
  readShapes,
  shapePayload,
} from "./annotate.ts";
import { ApiError, type Schemas, unwrap } from "./api.ts";
import { sha256Hex } from "./bytes.ts";
import { configDir, readOptional, writePrivate } from "./config.ts";
import type { Project } from "./project.ts";
import { sealSource } from "./run.ts";

const KIND = "ygg-cli-import";

/** One candidate's progress: the annotation ID it takes, and whether it is stored. */
interface Entry {
  readonly annotationId: string;
  readonly done: boolean;
}

/** The kept state of one import (server, account, project, dataset and folder). */
export class ImportState {
  private entries = new Map<string, Entry>();
  private writes: Promise<void> = Promise.resolve();

  private constructor(
    private readonly path: string,
    private readonly key: Uint8Array,
    private readonly projectId: string,
  ) {}

  static async of(
    identity: Identity,
    userId: string,
    server: string,
    projectId: string,
    dataset: string,
    folder: string,
  ): Promise<ImportState> {
    const name = await sha256Hex(`${server}\n${userId}\n${projectId}\n${dataset}\n${folder}`);
    const key = await draftStoreKey(identity, userId);
    return new ImportState(join(configDir(), "imports", `${name}.ygg`), key, projectId);
  }

  async load(): Promise<void> {
    const sealed = await readOptional(this.path);
    if (!sealed) return;
    try {
      const plaintext = openSmallObject(this.key, sealed, {
        type: "draft-store",
        objectId: this.projectId,
      });
      const kept = JSON.parse(new TextDecoder().decode(plaintext)) as {
        kind: string;
        entries: [string, Entry][];
      };
      if (kept.kind === KIND) this.entries = new Map(kept.entries);
    } catch {
      // Another identity's, or damaged: started over.
    }
  }

  get(key: string): Entry | undefined {
    return this.entries.get(key);
  }

  set(key: string, entry: Entry): Promise<void> {
    this.entries.set(key, entry);
    const plaintext = new TextEncoder().encode(
      JSON.stringify({ kind: KIND, entries: [...this.entries] }),
    );
    const sealed = sealSmallObject(this.key, plaintext, {
      type: "draft-store",
      objectId: this.projectId,
    });
    const write = this.writes.then(() => writePrivate(this.path, sealed));
    this.writes = write.catch(() => undefined);
    return write;
  }

  discard(): Promise<void> {
    this.entries.clear();
    const write = this.writes.then(() => rm(this.path, { force: true }));
    this.writes = write.catch(() => undefined);
    return write;
  }
}

export interface ImportEvents {
  done?(candidate: Candidate): void;
  /** Already imported (by an earlier run, or another import of the same dataset). */
  already?(candidate: Candidate): void;
  failed?(candidate: Candidate, error: unknown): void;
}

export interface ImportOptions {
  readonly project: Project;
  readonly folder: string;
  readonly dataset: string;
  readonly manifestVersion: number;
  readonly state: ImportState;
  /** Checks the masks and sends nothing. */
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

function isSlug(error: unknown, ...slugs: string[]): boolean {
  return error instanceof ApiError && slugs.includes(error.slug);
}

const MASK_META = { kind: "asset", format: "nifti", mediaType: "application/gzip" } as const;
const ATTACHMENT_BODY = "urn:ygg:schema:types:ygg.attachment.file:body:1";

/** Imports `candidates` one after the other; returns how many failed. */
/** How many files a candidate imports: an attachment's files, else its one mask or shapes file. */
export function fileCount(candidate: Candidate): number {
  return candidate.kind === "files" ? candidate.files.length : 1;
}

export async function runImport(
  candidates: readonly Candidate[],
  options: ImportOptions,
  events: ImportEvents = {},
): Promise<{ failed: number; done: number; already: number; imported: Set<string> }> {
  const { project, state, signal } = options;
  const { api } = project.session;
  const projectId = project.id;
  const transferApi: TransferApi<Schemas["AssetIn"]> = {
    slots: async (assets, signal) =>
      unwrap(
        await api.POST("/v1/projects/{project_id}/assets", {
          params: { path: { project_id: projectId } },
          body: { assets: [...assets] },
          signal,
        }),
      ).slots,
    complete: async (id, signal) =>
      unwrap(
        await api.POST("/v1/projects/{project_id}/assets/{asset_id}/complete", {
          params: { path: { project_id: projectId, asset_id: id } },
          signal,
        }),
      ),
  };
  let failed = 0;
  let done = 0;
  let already = 0;
  /** Targets whose every file is stored (imported now or before), for `--supersede`. */
  const imported = new Set<string>();
  const failedTargets = new Set<string>();

  /** Whether annotation `id` exists as this dataset's (a create whose answer was lost). */
  async function exists(id: string): Promise<boolean> {
    const found = await api.GET("/v1/projects/{project_id}/annotations/{annotation_id}", {
      params: { path: { project_id: projectId, annotation_id: id } },
      ...(signal && { signal }),
    });
    return found.response.ok && found.data?.dataset === options.dataset;
  }

  /**
   * Creates annotation `annotationId` (kept under `key` first, so a lost answer is found again),
   * sealing `payload` for it; `assets` the derived assets it names.
   */
  async function create(
    key: string,
    candidate: Candidate,
    payloadOf: () => Promise<{ payload: unknown; assets: string[] }>,
  ): Promise<"done" | "already"> {
    const kept = state.get(key);
    if (kept?.done) return "already";
    if (kept && (await exists(kept.annotationId))) {
      await state.set(key, { ...kept, done: true });
      return "already";
    }
    const attempt = async () => {
      const { payload: plaintext, assets } = await payloadOf();
      const annotationId = newAnnotationId();
      await state.set(key, { annotationId, done: false });
      const task = `${candidate.task.id}@${options.manifestVersion}`;
      unwrap(
        await api.POST("/v1/projects/{project_id}/annotations", {
          params: { path: { project_id: projectId } },
          body: {
            id: annotationId,
            task,
            type: candidate.task.type,
            target: candidate.target,
            status: "submitted",
            payload: project.sealAnnotation(annotationId, candidate.target, task, plaintext),
            assets,
            dataset: options.dataset,
            reading: 1,
            ...(candidate.frame !== undefined && { frame: candidate.frame }),
          },
          ...(signal && { signal }),
        }),
      );
      await state.set(key, { annotationId, done: true });
    };
    try {
      await withRetry(attempt, { ...(signal && { signal }) });
    } catch (error) {
      // Imported before, by a run whose state is gone: the dataset's answer stands.
      if (isSlug(error, "annotation-exists")) return "already";
      if (!isSlug(error, "stale-epoch")) throw error;
      // The project's key rotated: read the keys again and seal everything once more.
      await project.refreshKeys();
      await withRetry(attempt, { ...(signal && { signal }) });
    }
    return "done";
  }

  async function importShapes(candidate: MaskCandidate): Promise<"done" | "already"> {
    const bytes = await readFile(join(options.folder, candidate.file));
    const shapes = readShapes(
      new Uint8Array(bytes),
      candidate.output,
      candidate.task.type,
      new Set(
        ((candidate.task.config as { labels?: { id: string }[] } | undefined)?.labels ?? []).map(
          ({ id }) => id,
        ),
      ),
    );
    if (options.dryRun) return "done";
    let any = false;
    for (const [i, shape] of shapes.entries()) {
      const outcome = await create(`${candidate.key}#${i}`, candidate, async () => ({
        payload: shapePayload(shape, candidate.output),
        assets: [],
      }));
      any ||= outcome === "done";
    }
    return any || shapes.length === 0 ? "done" : "already";
  }

  /** Whether the target already holds this dataset's annotation of the candidate's task. */
  async function importedOn(candidate: Candidate): Promise<string | undefined> {
    let cursor: string | undefined;
    do {
      const page = unwrap(
        await api.GET("/v1/projects/{project_id}/annotations", {
          params: {
            path: { project_id: projectId },
            query: {
              targetId: candidate.target.id,
              task: candidate.task.id,
              ...(cursor ? { cursor } : {}),
            },
          },
          ...(signal && { signal }),
        }),
      );
      const found = page.items.find(
        (item) => item.dataset === options.dataset && item.target.id === candidate.target.id,
      );
      if (found) return found.id;
      cursor = page.next ?? undefined;
    } while (cursor);
    return undefined;
  }

  /** Attaches a target's files, all in one annotation, as they are. */
  async function importFiles(candidate: FilesCandidate): Promise<"done" | "already"> {
    const kept = state.get(candidate.key);
    if (kept?.done) return "already";
    for (const file of candidate.files) {
      const { size } = await stat(join(options.folder, file.path));
      if (size > MAX_ATTACHMENT_BYTES) {
        throw new MaskError(`${file.path} is larger than ${MAX_ATTACHMENT_BYTES / 1e6} MB`);
      }
    }
    if (options.dryRun) return "done";
    // Imported before (by another machine, or a run whose state is gone): nothing is sealed or
    // uploaded again, so no orphan assets.
    const existing = await importedOn(candidate);
    if (existing) {
      await state.set(candidate.key, { annotationId: existing, done: true });
      return "already";
    }
    return create(candidate.key, candidate, async () => {
      const sources: Awaited<ReturnType<typeof sealSource>>[] = [];
      const files: AttachedFile[] = [];
      for (const file of candidate.files) {
        const bytes = new Uint8Array(await readFile(join(options.folder, file.path)));
        const source = await sealSource(
          project,
          { seriesId: candidate.seriesId },
          bytes,
          { kind: "asset", format: "attachment", mediaType: file.mediaType },
          "derived",
        );
        sources.push(source);
        files.push({
          asset: source.slot.id,
          name: file.name,
          mediaType: file.mediaType,
          size: bytes.length,
        });
      }
      const payload = filesPayload(files, candidate.output);
      const checked = validate(ATTACHMENT_BODY, payload.body);
      if (!checked.ok) {
        throw new MaskError(`not a valid attachment: ${JSON.stringify(checked.errors)}`);
      }
      await transferAssets(transferApi, sources, { ...(signal && { signal }) });
      return { payload, assets: sources.map(({ slot }) => slot.id) };
    });
  }

  async function importOne(candidate: Candidate): Promise<"done" | "already"> {
    if (candidate.kind === "files") return importFiles(candidate);
    if (candidate.kind === "shapes") return importShapes(candidate);
    const kept = state.get(candidate.key);
    if (kept?.done) return "already";
    const bytes = await readFile(join(options.folder, candidate.file));
    const mask = await readMask(bytes, candidate.file, candidate);
    if (options.dryRun) return "done";
    const plaintext = await labelmapOf(mask, candidate.geometry);
    return create(candidate.key, candidate, async () => {
      const source = await sealSource(
        project,
        { seriesId: candidate.seriesId },
        plaintext,
        MASK_META,
        "derived",
      );
      await transferAssets(transferApi, [source], { ...(signal && { signal }) });
      return { payload: maskPayload(candidate, source.slot.id, mask), assets: [source.slot.id] };
    });
  }

  for (const candidate of candidates) {
    signal?.throwIfAborted();
    try {
      const outcome = await importOne(candidate);
      imported.add(candidate.target.id);
      if (outcome === "done") {
        done += fileCount(candidate);
        events.done?.(candidate);
      } else {
        already += fileCount(candidate);
        events.already?.(candidate);
      }
    } catch (error) {
      if (isAbort(error) || signal?.aborted) throw error;
      failed += fileCount(candidate);
      failedTargets.add(candidate.target.id);
      events.failed?.(candidate, error);
    }
  }
  for (const target of failedTargets) imported.delete(target);
  return { failed, done, already, imported };
}

export { MaskError };
