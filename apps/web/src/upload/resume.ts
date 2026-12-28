/**
 * An upload kept to resume after a reload or a crash, or a plan prepared and not started yet
 * (`prepared`: audit SETUP-33), in the encrypted draft store
 * (specs/ygg1 §10.2, one draft per project and identity on this device): the site, the plan
 * (pseudonyms, forms, assignments, and the real patient IDs, which never leave the device), the
 * imported mapping and the run's state without plaintext (`UploadRun.snapshot`: row IDs, the
 * assets complete and in flight by identity, their de-identified metadata). The user's files are
 * not kept: picking the same files again continues the upload, and only the assets missing on
 * the server are uploaded. The draft is deleted when the upload completes or is discarded.
 */
import { keyWorker } from "../crypto/keys.ts";
import { type FolderChoice, NO_FOLDER } from "./folders.ts";
import type { Mapping } from "./mapping.ts";
import type { PlanPatient } from "./plan.ts";
import { type RunSnapshot, UploadRun } from "./run.ts";

export interface KeptUpload {
  readonly siteId: string | undefined;
  readonly patients: readonly PlanPatient[];
  readonly mapping: Mapping;
  /** Where its new patients go (`folders.ts`); once started, the plan's patients say it. */
  readonly folder?: FolderChoice;
  readonly run: UploadRun;
  /** When the upload started (ISO 8601), to say which upload stopped. */
  readonly startedAt?: string;
  /**
   * What the uploader picked: the top folder's name, or the first file's, with the number of
   * files. Kept on this device only, encrypted like the real IDs, to say what to pick again.
   */
  readonly source?: { readonly name: string; readonly files: number };
  /** Prepared and not started: the page opens on the plan, waiting for the same files. */
  readonly prepared?: boolean;
}

interface Stored {
  readonly v: 1;
  readonly siteId?: string;
  readonly patients: readonly PlanPatient[];
  readonly mapping: readonly (readonly [string, string])[];
  readonly folder?: FolderChoice;
  readonly run: RunSnapshot;
  readonly startedAt?: string;
  readonly source?: { readonly name: string; readonly files: number };
  readonly prepared?: true;
}

/** What the user picked, as {@link KeptUpload.source}: the top folder, else the first file. */
export function sourceOf(
  files: readonly { readonly path: string }[],
): KeptUpload["source"] | undefined {
  const first = files[0];
  if (!first) return undefined;
  const top = first.path.split("/")[0] ?? first.path;
  const folder = first.path.includes("/") && files.every(({ path }) => path.startsWith(`${top}/`));
  return { name: folder ? top : (first.path.split("/").pop() ?? first.path), files: files.length };
}

/** The kept upload as draft text. */
export function encodeKept(upload: KeptUpload): string {
  const stored: Stored = {
    v: 1,
    ...(upload.siteId ? { siteId: upload.siteId } : {}),
    patients: upload.patients,
    mapping: [...upload.mapping],
    ...(upload.folder && upload.folder.kind !== "none" ? { folder: upload.folder } : {}),
    run: upload.run.snapshot(),
    ...(upload.startedAt ? { startedAt: upload.startedAt } : {}),
    ...(upload.source ? { source: upload.source } : {}),
    ...(upload.prepared ? { prepared: true as const } : {}),
  };
  return JSON.stringify(stored);
}

/** A kept upload from its draft text; undefined when there is none or it does not read. */
export function decodeKept(text: string | null): KeptUpload | undefined {
  if (!text) return undefined;
  try {
    const stored = JSON.parse(text) as Partial<Stored>;
    if (
      stored.v !== 1 ||
      !Array.isArray(stored.patients) ||
      !Array.isArray(stored.mapping) ||
      stored.run?.v !== 1
    ) {
      return undefined;
    }
    const run = UploadRun.restore(stored.run);
    return {
      siteId: typeof stored.siteId === "string" ? stored.siteId : undefined,
      patients: leaveOutMasked(stored.patients, run),
      mapping: new Map(stored.mapping),
      folder: stored.folder ?? NO_FOLDER,
      run,
      ...(typeof stored.startedAt === "string" ? { startedAt: stored.startedAt } : {}),
      ...(typeof stored.source?.name === "string" && typeof stored.source.files === "number"
        ? { source: { name: stored.source.name, files: stored.source.files } }
        : {}),
      ...(stored.prepared === true ? { prepared: true } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Uploads kept before 23 Dec 2026 may hold series whose pixels the uploader masked in the page,
 * which it no longer does: what is left of them is left out, never sent unmasked.
 */
function leaveOutMasked(patients: readonly PlanPatient[], run: UploadRun): PlanPatient[] {
  return patients.map((patient) => ({
    ...patient,
    studies: patient.studies.map((study) => ({
      ...study,
      series: study.series.map((series) => {
        const { masks, ...plain } = series as typeof series & { masks?: readonly unknown[] };
        return masks?.length && !run.finished.has(series.key)
          ? { ...plain, excluded: true }
          : plain;
      }),
    })),
  }));
}

export async function loadKeptUpload(projectId: string): Promise<KeptUpload | undefined> {
  return decodeKept(await keyWorker().loadDraft("upload", projectId));
}

export async function forgetKeptUpload(projectId: string): Promise<void> {
  await keyWorker().deleteDraft("upload", projectId);
}

/**
 * Saves `current()` to the draft store, one write at a time: a save asked for while one runs
 * starts once it ends, with the state as it is then, and saves asked for meanwhile share it.
 * `stop` drops the saves not started (the upload is over and its draft deleted).
 */
export function keptUploadSaver(
  projectId: string,
  current: () => KeptUpload,
  write: (text: string) => Promise<void> = (text) =>
    keyWorker().saveDraft("upload", projectId, text),
): { save(): Promise<void>; stop(): Promise<void> } {
  let running: Promise<void> | undefined;
  let queued: Promise<void> | undefined;
  let stopped = false;
  const once = async () => {
    if (stopped) return;
    await write(encodeKept(current()));
  };
  const save = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (!running) {
      running = once().finally(() => {
        running = undefined;
      });
      return running;
    }
    if (!queued) {
      queued = running
        .catch(() => {})
        .then(() => {
          queued = undefined;
          return save();
        });
    }
    return queued;
  };
  return {
    save,
    async stop() {
      stopped = true;
      await Promise.allSettled([running, queued]);
    },
  };
}
