/**
 * What the upload page must ask before it uploads (owner, 23 Dec 2026: it uploads at once
 * whenever nothing needs an answer): only what the files leave open and a wrong guess would
 * spoil, above all whose files they are. Everything else is decided by the files, the folders'
 * rules (docs "Preparing data for upload") or the project.
 */
import { entryFromPath, matchSequence } from "@yggdrasil/ingest/match";
import type { ManifestModality } from "@yggdrasil/specs";
import { isLoose, type PlanPatient, type PlanSeries, splitPatient, stem, unitsOf } from "./plan.ts";

export type Question =
  /** Files that name no patient: one patient's, or one patient each? */
  | {
      readonly kind: "loose";
      readonly patient: string;
      readonly count: number;
      /** DICOM exams are counted rather than files. */
      readonly exams: boolean;
      readonly names: readonly string[];
    }
  /** Folders holding several files that may be several patients': is a folder one patient? */
  | {
      readonly kind: "folders";
      readonly patients: readonly string[];
      readonly folders: readonly string[];
      readonly files: number;
      readonly names: readonly string[];
    }
  /**
   * Folders of the same name in different folders (`P001/baseline`, `P002/baseline`): which of
   * the two levels is the patient?
   */
  | {
      readonly kind: "level";
      readonly patients: readonly string[];
      readonly inner: readonly string[];
      readonly outer: readonly string[];
    }
  /** Files several of the project's modalities take, and nothing says which one. */
  | {
      readonly kind: "modality";
      readonly entries: readonly string[];
      readonly series: readonly string[];
      readonly names: readonly string[];
    };

const compact = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const uniq = <T>(items: readonly T[]) => [...new Set(items)];

/** The patient's series that come from a folder: not DICOM, whose files name their patient. */
const foldered = (patient: PlanPatient): PlanSeries[] =>
  patient.key.startsWith("file:")
    ? patient.studies
        .flatMap((study) => study.series)
        .filter((item) => !isLoose(item) && item.scanned.format !== "dicom")
    : [];

/**
 * Whether the names of a folder's files show they are one patient's: a single file, names that
 * all carry the folder's own ID (`P001/P001_t1.nii.gz`), or names that differ only in the
 * sequence or modality they say, each a different one (`t1.nii.gz`, `flair.nii.gz`).
 */
export function oneByName(
  folder: string,
  series: readonly PlanSeries[],
  entries: ReadonlyMap<string, ManifestModality>,
): boolean {
  if (series.length < 2) return true;
  const id = compact(folder);
  if (id.length >= 3 && /\d/.test(id) && series.every((s) => compact(s.scanned.label).includes(id)))
    return true;
  const rests = series.map((item) => {
    const entry = entries.get(item.modality);
    return stem(item.scanned.label)
      .split(/[^\p{L}\p{N}]+/u)
      .filter(
        (word) =>
          word &&
          !matchSequence(word, entry?.sequences) &&
          !(entry && entryFromPath([entry], word)),
      )
      .join(" ")
      .toLowerCase();
  });
  const kinds = new Set(series.map((item) => `${item.modality} ${item.sequence ?? ""}`));
  return new Set(rests).size === 1 && kinds.size === series.length;
}

/** The questions about the plan as it is, in the order the page asks them. */
export function questionsOf(
  patients: readonly PlanPatient[],
  entries: ReadonlyMap<string, ManifestModality>,
  timepoints: readonly { readonly id: string; readonly name: unknown }[] = [],
): Question[] {
  const open = patients.filter((patient) => !patient.settled);
  const visits = new Set(
    timepoints.flatMap(({ id, name }) => [
      compact(id),
      ...(typeof name === "string" ? [compact(name)] : []),
    ]),
  );
  const questions: Question[] = [];

  for (const patient of open) {
    const items = patient.studies.flatMap((study) => study.series);
    const units = unitsOf(patient);
    if (units.length < 2 || !items.every(isLoose)) continue;
    questions.push({
      kind: "loose",
      patient: patient.key,
      count: units.length,
      exams: items.every((item) => item.scanned.format === "dicom"),
      names: units.map(([first]) => first?.scanned.label ?? ""),
    });
  }

  // `baseline/P001`, `follow-up/P001` is the documented layout; the same shape with the levels
  // the other way round would file every patient's baseline under one.
  const nested = open.filter((patient) => {
    const folders = uniq(foldered(patient).map(({ scanned }) => scanned.study)).filter((path) =>
      path.includes("/"),
    );
    if (folders.length === 0) return false;
    if (visits.has(compact(patient.sourceId))) return true;
    return folders.length > 1 && !folders.every((path) => visits.has(compact(base(parent(path)))));
  });
  if (nested.length > 0) {
    const folders = nested.flatMap(foldered).map(({ scanned }) => scanned.study);
    questions.push({
      kind: "level",
      patients: nested.map(({ key }) => key),
      inner: uniq(folders.map(base)),
      outer: uniq(folders.map((path) => base(parent(path)))),
    });
  }

  // Asked once the level is known: what a folder holds depends on it.
  const mixed =
    nested.length > 0
      ? []
      : open.filter((patient) => {
          const items = foldered(patient);
          // DICOM files under the folder's name carry it as their Patient ID.
          if (items.length < patient.studies.flatMap(({ series }) => series).length) return false;
          const folders = uniq(items.map(({ scanned }) => scanned.study));
          return folders.some(
            (path) =>
              !oneByName(
                patient.sourceId,
                items.filter(({ scanned }) => scanned.study === path),
                entries,
              ),
          );
        });
  if (mixed.length > 0) {
    const items = mixed.flatMap(foldered);
    questions.push({
      kind: "folders",
      patients: mixed.map(({ key }) => key),
      folders: mixed.map(({ sourceId }) => sourceId),
      files: items.length,
      names: items.map(({ scanned }) => scanned.label),
    });
  }

  const unsure = new Map<string, PlanSeries[]>();
  for (const item of patients.flatMap(({ studies }) => studies.flatMap(({ series }) => series))) {
    if (!item.unsure || item.excluded) continue;
    const key = item.scanned.entries.join("\n");
    unsure.set(key, [...(unsure.get(key) ?? []), item]);
  }
  for (const items of unsure.values()) {
    questions.push({
      kind: "modality",
      entries: items[0]?.scanned.entries ?? [],
      series: items.map(({ key }) => key),
      names: items.map(({ scanned }) => scanned.label),
    });
  }
  return questions;
}

const settle =
  (keys: readonly string[]) =>
  (patient: PlanPatient): PlanPatient =>
    keys.includes(patient.key) ? { ...patient, settled: true } : patient;

/** The files of each patient named are one patient's. */
export function keepTogether(
  patients: readonly PlanPatient[],
  keys: readonly string[],
): PlanPatient[] {
  return patients.map(settle(keys));
}

/**
 * Real IDs taken from file or folder names, told apart by their folder where two are the same:
 * the mapping file holds one line per ID.
 */
function distinctIds(patients: readonly PlanPatient[]): PlanPatient[] {
  const seen = new Map<string, number>();
  for (const { sourceId } of patients) seen.set(sourceId, (seen.get(sourceId) ?? 0) + 1);
  return patients.map((patient) => {
    if (!patient.sourceId || seen.get(patient.sourceId) === 1) return patient;
    if (!patient.key.startsWith("loose:")) return patient;
    const path = patient.studies[0]?.key ?? "";
    const above = patient.key.startsWith("loose:folder:") ? parent(parent(path)) : path;
    return above ? { ...patient, sourceId: `${above}/${patient.sourceId}` } : patient;
  });
}

/** Each file (or DICOM exam) of the patients named is a patient of its own. */
export function oneEach(patients: readonly PlanPatient[], keys: readonly string[]): PlanPatient[] {
  return distinctIds(
    keys.reduce<PlanPatient[]>((plan, key) => splitPatient(plan, key), [...patients]),
  );
}

/**
 * The outer folder is the patient (`P001/baseline`): the series of the patients named go to one
 * patient per outer folder, a study per inner one. The files a folder holds may still be several
 * patients', so only the level is settled, by the new patients' keys.
 */
export function outerIsPatient(
  patients: readonly PlanPatient[],
  keys: readonly string[],
): PlanPatient[] {
  const moved = new Map<string, PlanPatient>();
  const kept: PlanPatient[] = [];
  for (const patient of patients) {
    if (!keys.includes(patient.key)) {
      kept.push(patient);
      continue;
    }
    for (const study of patient.studies) {
      for (const item of study.series) {
        const outer = parent(item.scanned.study);
        const key = `loose:folder:${outer || item.scanned.study}`;
        const into = moved.get(key) ?? {
          key,
          sourceId: base(outer || item.scanned.study),
          pseudonym: "",
          form: {},
          formEdited: false,
          settled: true,
          studies: [],
        };
        const { timepoint: _, timepointEdited: __, ...plain } = study;
        const own = into.studies.find(({ key: k }) => k === study.key);
        moved.set(key, {
          ...into,
          studies: own
            ? into.studies.map((s) => (s === own ? { ...s, series: [...s.series, item] } : s))
            : [...into.studies, { ...plain, series: [item] }],
        });
      }
    }
  }
  return distinctIds([...kept, ...moved.values()]);
}

/**
 * Studies whose folder is named after a timepoint (`baseline/P001`, `P001/baseline`) take it,
 * rather than the next in order.
 */
export function timepointsByFolder(
  patients: readonly PlanPatient[],
  timepoints: readonly { readonly id: string; readonly name: unknown }[],
): PlanPatient[] {
  const byName = new Map(
    timepoints.flatMap(({ id, name }) => [
      [compact(id), id] as const,
      ...(typeof name === "string" ? [[compact(name), id] as const] : []),
    ]),
  );
  return patients.map((patient) => ({
    ...patient,
    studies: patient.studies.map((study) => {
      if (study.timepointEdited || study.series[0]?.scanned.format === "dicom") return study;
      const named = study.key.split("/").reverse().map(compact);
      const timepoint = named.map((folder) => byName.get(folder)).find(Boolean);
      return timepoint ? { ...study, timepoint, timepointEdited: true } : study;
    }),
  }));
}

/** The series named are of modality `entry`, each with the sequence its name says. */
export function setModality(
  patients: readonly PlanPatient[],
  keys: readonly string[],
  entry: ManifestModality,
): PlanPatient[] {
  const wanted = new Set(keys);
  return patients.map((patient) => ({
    ...patient,
    studies: patient.studies.map((study) => ({
      ...study,
      series: study.series.map((item) => {
        if (!wanted.has(item.key)) return item;
        const { unsure: _, sequence: __, ...rest } = item;
        const sequence = matchSequence(item.scanned.label, entry.sequences);
        return { ...rest, modality: entry.id, ...(sequence ? { sequence } : {}) };
      }),
    })),
  }));
}
