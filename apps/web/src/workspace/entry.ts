/**
 * What the workspace opens when its address names no item (spec §12): the viewer is never empty
 * while the project has images. A reader starts on the first patient of their own folders with work
 * left for them, else on their queue's next item (the server's); whoever has nothing left to
 * annotate, or only looks, starts on the first patient of the worklist.
 */
import type { PatientEntry, ProjectIndex } from "../data/projectIndex.ts";
import { type Folder, kindOf } from "../folders/model.ts";
import type { RowWork } from "./work.ts";
import {
  firstSeriesOf,
  folderSections,
  itemsInOrder,
  locate,
  studyToOpen,
  worklistTree,
} from "./worklist.ts";

interface Shown {
  readonly index: ProjectIndex;
  readonly folders: readonly Folder[];
  readonly userId: string;
}

/** The patients as the worklist lists them: in their folders, the member's own first. */
function patientsInOrder({ index, folders, userId }: Shown): PatientEntry[] {
  return folderSections(worklistTree(index, {}), folders, userId, false)
    .flatMap(({ nodes }) => nodes)
    .flatMap((node) => (node.kind === "folder" ? node.children : [node]))
    .flatMap((node) => (node.kind === "patient" ? [node.entry] : []));
}

/** The first item with work left for the member in the folders that name them. */
export function firstOwnItem(
  shown: Shown,
  work: ReadonlyMap<string, RowWork>,
): { readonly patientId: string; readonly item: string } | undefined {
  const { index, folders, userId } = shown;
  const own = new Set(folders.filter((f) => kindOf(f, userId) === "own").map(({ id }) => id));
  if (own.size === 0) return undefined;
  const open = new Map<string, string>();
  for (const id of itemsInOrder(index, (row) => {
    const status = work.get(row)?.own;
    return status === "todo" || status === "draft";
  })) {
    const patient = locate(index, id).patient?.id;
    if (patient && !open.has(patient)) open.set(patient, id);
  }
  for (const { id: patientId, folderId } of patientsInOrder(shown)) {
    const id = folderId !== undefined && own.has(folderId) ? open.get(patientId) : undefined;
    if (id === undefined) continue;
    // A question about the patient or the study is answered over an image, as "Next item" does.
    const { study, series } = locate(index, id);
    const item = series?.id ?? firstSeriesOf(index, { patientId, studyId: study?.id }) ?? id;
    return { patientId, item };
  }
  return undefined;
}

/**
 * What to open of the first patient with images, as the worklist lists them: their study (the one
 * with work left for the member first), laid out in its grid, or its series when that is all it
 * holds; undefined when no patient has any.
 */
export function firstToSee(shown: Shown, work: ReadonlyMap<string, RowWork>): string | undefined {
  const { index } = shown;
  const patient = patientsInOrder(shown).find(
    ({ id }) => firstSeriesOf(index, { patientId: id }) !== undefined,
  );
  const study = patient && studyToOpen(index, patient.id, (id) => work.get(id));
  if (study === undefined) return undefined;
  const [only, ...others] = index.seriesOf(study);
  return only && others.length === 0 ? only.id : study;
}
