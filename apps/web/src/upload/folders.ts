/**
 * Which folder (spec §6) the patients of an upload go to. Only patients the upload creates get
 * one: those already in the project stay where they are.
 */
import { createFolder } from "../folders/data.ts";
import { type Folder, shuffled } from "../folders/model.ts";
import type { PlanPatient } from "./plan.ts";

export type FolderChoice =
  | { readonly kind: "none" }
  | { readonly kind: "folder"; readonly id: string }
  /** Made when the upload starts; an existing folder of that name is used instead. */
  | { readonly kind: "new"; readonly name: string }
  /** Dealt evenly, in a random order, among the folders with names. */
  | { readonly kind: "share" };

export const NO_FOLDER: FolderChoice = { kind: "none" };

/** The folder called `name`, made when there is none. */
export async function folderNamed(
  projectId: string,
  folders: readonly Folder[],
  name: string,
): Promise<string> {
  return folders.find((folder) => folder.name === name)?.id ?? createFolder(projectId, name);
}

/**
 * Deals `keys` among `folders`, so that their shares differ by at most one; those with fewer
 * patients come first.
 */
export function shareOut(
  keys: readonly string[],
  folders: readonly Pick<Folder, "id" | "patients">[],
): Map<string, string> {
  const order = [...folders].sort((a, b) => a.patients - b.patients);
  return new Map(
    keys.flatMap((key, at) => {
      const folder = order[at % order.length];
      return folder ? [[key, folder.id] as const] : [];
    }),
  );
}

/** `plan` with the folder of each patient in `isNew`, by `choice`. */
export function placed(
  plan: readonly PlanPatient[],
  isNew: (patient: PlanPatient) => boolean,
  choice: Exclude<FolderChoice, { kind: "new" }>,
  folders: readonly Folder[],
): PlanPatient[] {
  const keys = plan.filter(isNew).map(({ key }) => key);
  const places =
    choice.kind === "share"
      ? shareOut(
          shuffled(keys),
          folders.filter(({ readers }) => readers.length > 0),
        )
      : new Map(choice.kind === "folder" ? keys.map((key) => [key, choice.id] as const) : []);
  return plan.map((patient) => {
    const folderId = places.get(patient.key);
    return folderId ? { ...patient, folderId } : patient;
  });
}

/** `plan` without folders deleted since: their patients are in none, like those they held. */
export function withoutDeleted(
  plan: readonly PlanPatient[],
  folders: readonly Pick<Folder, "id">[],
): PlanPatient[] {
  const ids = new Set(folders.map(({ id }) => id));
  return plan.map((patient) => {
    if (!patient.folderId || ids.has(patient.folderId)) return patient;
    const { folderId, ...rest } = patient;
    return rest;
  });
}

// --- "Use my folders" ------------------------------------------------------------------------

/** The directories all of `paths` share. */
function commonFolder(paths: readonly (readonly string[])[]): readonly string[] {
  const [first = [], ...rest] = paths;
  let length = first.length;
  for (const path of rest) {
    let same = 0;
    while (same < length && path[same] === first[same]) same++;
    length = same;
  }
  return first.slice(0, length);
}

/**
 * The top folder each patient's files are in, by plan key, when the picked files are arranged as
 * top folders of patient folders: every patient has a folder of its own under one top folder, and
 * some top folder holds several patients. Empty otherwise.
 */
export function topFolders(
  plan: readonly PlanPatient[],
  files: readonly { readonly path: string }[],
): Map<string, string> {
  const own = plan.flatMap(({ key, studies }) => {
    const folders = studies.flatMap(({ series }) =>
      series.flatMap(({ scanned }) =>
        scanned.assets.flat().map((at) => (files[at]?.path ?? "").split("/").slice(0, -1)),
      ),
    );
    return folders.length > 0 ? [{ key, folder: commonFolder(folders) }] : [];
  });
  const above = commonFolder(own.map(({ folder }) => folder)).length;
  const tops = new Map<string, string>();
  for (const { key, folder } of own) {
    const top = folder[above];
    if (!top || folder.length < above + 2) return new Map();
    tops.set(key, top);
  }
  return new Set(tops.values()).size < tops.size ? tops : new Map();
}
