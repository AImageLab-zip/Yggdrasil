/**
 * Uploads that a Lock interrupted (unconfirmed item 9 of the internal security review).
 *
 * Locking terminates the upload's ingest workers and drops every de-identified byte and every
 * piece of metadata derived from the project's keys (`UploadRun.dropPlaintext`). What resuming
 * needs is kept in this tab's memory, per project, until the page opens again after unlocking:
 * the handles of the user's own files, the plan they entered (site, pseudonyms, forms, mapping)
 * and the run's row IDs. The page then reads the files again and continues. Signing out keeps
 * nothing.
 */
import { onLock } from "../crypto/keys.ts";
import type { FolderChoice } from "./folders.ts";
import type { UploadFile } from "./ingest.ts";
import type { Mapping } from "./mapping.ts";
import type { PlanPatient } from "./plan.ts";
import type { UploadRun } from "./run.ts";

export interface InterruptedUpload {
  readonly files: readonly UploadFile[];
  readonly siteId: string | undefined;
  readonly patients: readonly PlanPatient[];
  readonly mapping: Mapping;
  readonly folder: FolderChoice;
  /** The run so far, without plaintext; undefined when the upload had not started. */
  readonly run: UploadRun | undefined;
}

const interrupted = new Map<string, InterruptedUpload>();

onLock((reason) => {
  if (reason === "sign-out") interrupted.clear();
});

/** Keeps a project's interrupted upload until its page opens again. */
export function keepInterrupted(projectId: string, upload: InterruptedUpload): void {
  interrupted.set(projectId, upload);
}

/** The project's interrupted upload, if any; `forgetInterrupted` once it is taken up. */
export function interruptedUpload(projectId: string): InterruptedUpload | undefined {
  return interrupted.get(projectId);
}

export function forgetInterrupted(projectId: string): void {
  interrupted.delete(projectId);
}
