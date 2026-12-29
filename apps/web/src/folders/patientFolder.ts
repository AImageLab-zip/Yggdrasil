/**
 * The folder of the patient on screen, for one member: whose it is, and what they may do there
 * (spec §6). Somebody else's folder is for looking; the server refuses a new annotation
 * (`not-a-reader`).
 */
import type { Manifest } from "@yggdrasil/specs";
import type { Schemas } from "../api/client.ts";
import { type Folder, type Folders, kindOf } from "./model.ts";

export interface PatientFolder {
  readonly folder: Folder;
  /** The names on it who read this patient (the server leaves out who may not see it). */
  readonly readers: readonly string[];
  readonly own: boolean;
}

type Work = Pick<Schemas["Work"], "patients">;

/** The patient's folder when it has names; undefined for one open to every reader. */
export function patientFolder(
  folders: Folders | undefined,
  folderId: string | undefined,
  patientId: string | undefined,
  userId: string,
  work: Work | undefined,
): PatientFolder | undefined {
  const folder = folders?.items.find(({ id }) => id === folderId);
  if (!folder || kindOf(folder, userId) === "open") return undefined;
  const here = work?.patients.find((entry) => entry.patientId === patientId)?.readers;
  const names = folder.readers.map((reader) => reader.userId);
  return {
    folder,
    readers: here ? names.filter((id) => here.some((reader) => reader.userId === id)) : names,
    own: names.includes(userId),
  };
}

/**
 * The manifest as it holds for a patient `readers` names read (none: any reader): they are the
 * readers of every task that has no people of its own, whatever its `readers` says.
 */
export function manifestIn<M extends Pick<Manifest, "tasks">>(manifest: M, readers: number): M {
  if (readers === 0) return manifest;
  return {
    ...manifest,
    tasks: manifest.tasks.map((task) =>
      task.assignment === "assigned" ? task : { ...task, readers },
    ),
  };
}
