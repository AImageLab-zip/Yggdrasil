/**
 * The worklist's model (spec §12): the decrypted index as a patient → study → series tree.
 * Site scoping is the server's: the index holds only the rows the member may read.
 */
import type { ManifestModality } from "@yggdrasil/specs";
import type {
  PatientEntry,
  PatientQuery,
  ProjectIndex,
  SeriesEntry,
  StudyEntry,
} from "../data/projectIndex.ts";
import { type Folder, type FolderKind, kindOf } from "../folders/model.ts";
import { inSequenceOrder } from "./order.ts";

export type WorklistNode =
  | {
      /** A folder of patients: no item of its own, pressing it opens and closes it. */
      readonly kind: "folder";
      readonly id: string;
      readonly folder: Folder;
      readonly children: WorklistNode[];
    }
  | {
      readonly kind: "patient";
      readonly id: string;
      readonly entry: PatientEntry;
      readonly children: WorklistNode[];
    }
  | {
      readonly kind: "study";
      readonly id: string;
      readonly entry: StudyEntry;
      readonly children: WorklistNode[];
    }
  | {
      /**
       * A folder of one modality entry's series in a patient (or a study): no item of its own,
       * pressing it opens its study laid out by that entry (`study`).
       */
      readonly kind: "group";
      readonly id: string;
      readonly modality: string;
      readonly study: string;
      readonly children: WorklistNode[];
    }
  | { readonly kind: "series"; readonly id: string; readonly entry: SeriesEntry };

/** The ID of the folder of `modality`'s series in `container` (a patient or a study). */
export function groupId(container: string, modality: string): string {
  return `group:${container}:${modality}`;
}

/** Whether a tree key is a modality folder's, which no item has. */
export function isGroupKey(key: unknown): key is string {
  return typeof key === "string" && key.startsWith("group:");
}

/** The tree key of folder `id`. */
export function folderKey(id: string): string {
  return `folder:${id}`;
}

/** Whether a tree key is a folder of patients'. */
export function isFolderKey(key: unknown): key is string {
  return typeof key === "string" && key.startsWith("folder:");
}

/** Rows under one heading of the worklist: folders of one kind, or the patients in none. */
export interface WorklistSection {
  /** `all`: for a member no folder names, every folder alike. */
  readonly key: FolderKind | "all" | "none";
  readonly nodes: WorklistNode[];
}

/**
 * The patients of `tree` in their folders, for member `userId`: their own folders, those open to
 * every reader, the others', then the patients in none; each in the project's order. A member no
 * folder names has them all together. With `matching` (a search or a filter), folders without a
 * match are left out. Headings without rows too.
 */
export function folderSections(
  tree: readonly WorklistNode[],
  folders: readonly Folder[],
  userId: string,
  matching: boolean,
): WorklistSection[] {
  const inside = new Map<string, WorklistNode[]>(folders.map(({ id }) => [id, []]));
  const loose: WorklistNode[] = [];
  for (const node of tree) {
    const folderId = node.kind === "patient" ? node.entry.folderId : undefined;
    (inside.get(folderId ?? "") ?? loose).push(node);
  }
  const named = folders.some((folder) => kindOf(folder, userId) === "own");
  const sections = new Map<WorklistSection["key"], WorklistNode[]>(
    (["own", "open", "others", "all"] as const).map((key) => [key, []]),
  );
  for (const folder of folders) {
    const children = inside.get(folder.id) ?? [];
    if (matching && children.length === 0) continue;
    sections
      .get(named ? kindOf(folder, userId) : "all")
      ?.push({ kind: "folder", id: folderKey(folder.id), folder, children });
  }
  sections.set("none", loose);
  return [...sections]
    .filter(([, nodes]) => nodes.length > 0)
    .map(([key, nodes]) => ({ key, nodes }));
}

/**
 * Series by modality entry, in `order` (the manifest's) then first seen: a folder for an entry
 * with several series, the series itself for an entry with one.
 */
function byModality(
  container: string,
  study: string,
  series: readonly SeriesEntry[],
  order: readonly string[],
  entries: ReadonlyMap<string, ManifestModality> | undefined,
): WorklistNode[] {
  const groups = new Map<string, SeriesEntry[]>();
  // Within an entry, its sequence order (T1, T1c, T2, FLAIR), then the others as they came.
  for (const entry of entries ? inSequenceOrder(series, entries) : series) {
    const list = groups.get(entry.modality) ?? [];
    list.push(entry);
    groups.set(entry.modality, list);
  }
  const rank = (modality: string) => {
    const at = order.indexOf(modality);
    return at === -1 ? order.length : at;
  };
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([modality, list]): WorklistNode => {
      const nodes = list.map((entry): WorklistNode => ({ kind: "series", id: entry.id, entry }));
      const [only] = nodes;
      return only && nodes.length === 1
        ? only
        : { kind: "group", id: groupId(container, modality), modality, study, children: nodes };
    });
}

/**
 * The tree of the patients matching `query`, by pseudonym: a patient with one study lists its
 * series straight away, one with several lists its studies; either way series are in folders by
 * modality entry (`order`: the manifest's), a folder only where an entry has several. With `keep`
 * (the status filter), a row stays when it matches or a row below it does, and a matching row
 * keeps only the rows below it that match.
 */
export function worklistTree(
  index: ProjectIndex,
  query: PatientQuery,
  keep?: (id: string) => boolean,
  order: readonly string[] = [],
  entries?: ReadonlyMap<string, ManifestModality>,
): WorklistNode[] {
  const tree: WorklistNode[] = index.searchPatients(query).map((patient) => {
    const studies = index.studiesOf(patient.id);
    const [single] = studies;
    return {
      kind: "patient",
      id: patient.id,
      entry: patient,
      children:
        single && studies.length === 1
          ? byModality(patient.id, single.id, index.seriesOf(single.id), order, entries)
          : studies.map((study) => ({
              kind: "study",
              id: study.id,
              entry: study,
              children: byModality(study.id, study.id, index.seriesOf(study.id), order, entries),
            })),
    };
  });
  if (!keep) return tree;
  const prune = (nodes: WorklistNode[]): WorklistNode[] =>
    nodes.flatMap((node): WorklistNode[] => {
      if (node.kind === "series") return keep(node.id) ? [node] : [];
      const children = prune(node.children);
      return children.length > 0 || keep(node.id) ? [{ ...node, children }] : [];
    });
  return prune(tree);
}

/** The worklist's items in its order (patient, its studies, their series): the IDs `keep` takes. */
export function itemsInOrder(index: ProjectIndex, keep: (id: string) => boolean): string[] {
  const order: string[] = [];
  const walk = (nodes: WorklistNode[]) => {
    for (const node of nodes) {
      if (keep(node.id)) order.push(node.id);
      if (node.kind !== "series") walk(node.children);
    }
  };
  walk(worklistTree(index, {}));
  return order;
}

/**
 * The series to show for a patient- or study-level item ("Next item"): the first series of the
 * study, or of the patient's first study with one; none when there is no series.
 */
export function firstSeriesOf(
  index: ProjectIndex,
  { patientId, studyId }: { patientId: string; studyId?: string | null | undefined },
): string | undefined {
  const studies = studyId ? [studyId] : index.studiesOf(patientId).map((study) => study.id);
  for (const study of studies) {
    const [series] = index.seriesOf(study);
    if (series) return series.id;
  }
  return undefined;
}

/** An item of the index and its ancestors. */
export interface Located {
  readonly patient?: PatientEntry;
  readonly study?: StudyEntry;
  readonly series?: SeriesEntry;
}

/** Finds a patient, study or series by ID, with its ancestors; empty when the index lacks it. */
export function locate(index: ProjectIndex, id: string | undefined): Located {
  if (id === undefined) return {};
  const series = index.series.get(id);
  const study = index.studies.get(series?.studyId ?? id);
  const patient = index.patients.get(study?.patientId ?? id);
  if (series) return { patient, study, series };
  if (study) return { patient, study };
  return patient ? { patient } : {};
}

/** The IDs to expand so that `located`'s item is visible (with `index`, its modality folder). */
export function ancestorKeys(located: Located, index?: ProjectIndex): string[] {
  const keys: string[] = [];
  const { patient, study, series } = located;
  if (patient && (study || series)) keys.push(patient.id);
  if (!patient || !series) return keys;
  const several = index ? index.studiesOf(patient.id).length > 1 : true;
  if (study && several) keys.push(study.id);
  if (index && study) {
    const container = several ? study.id : patient.id;
    const siblings = index.seriesOf(study.id).filter((s) => s.modality === series.modality);
    if (siblings.length > 1) keys.push(groupId(container, series.modality));
  }
  return keys;
}

/**
 * The worklist row that stands for study `study` laid out by modality entry `entry` (absent: the
 * first in `order` with series in it, as the workspace lays it out): that entry's folder, when it
 * has one (several series); undefined otherwise.
 */
export function studyRowKey(
  index: ProjectIndex,
  study: string,
  entry: string | undefined,
  order: readonly string[],
): string | undefined {
  const found = index.studies.get(study);
  if (!found) return undefined;
  const counts = new Map<string, number>();
  for (const series of index.seriesOf(study)) {
    counts.set(series.modality, (counts.get(series.modality) ?? 0) + 1);
  }
  const rank = (modality: string) => {
    const at = order.indexOf(modality);
    return at === -1 ? order.length : at;
  };
  const shown =
    entry !== undefined && counts.has(entry)
      ? entry
      : [...counts.keys()].sort((a, b) => rank(a) - rank(b))[0];
  if (shown === undefined || (counts.get(shown) ?? 0) < 2) return undefined;
  const container = index.studiesOf(found.patientId).length > 1 ? found.id : found.patientId;
  return groupId(container, shown);
}

/**
 * The study "Open in the workspace" opens for a patient: the first (in the index's order) with
 * work left for the member (to do or a draft), else the first with series, else the first; none
 * without studies. `work` gives each row's status (`work.ts`).
 */
export function studyToOpen(
  index: ProjectIndex,
  patientId: string,
  work?: (id: string) => { readonly status: "todo" | "draft" | "done" | undefined } | undefined,
): string | undefined {
  const studies = index.studiesOf(patientId);
  const open = studies.find((study) => {
    const status = work?.(study.id)?.status;
    return status === "todo" || status === "draft";
  });
  return (open ?? studies.find((study) => index.seriesOf(study.id).length > 0) ?? studies[0])?.id;
}
