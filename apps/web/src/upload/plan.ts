/**
 * What an upload will write (spec §7 steps 6–7): the scanned series grouped by source patient
 * and study, each patient with the pseudonym the uploader assigned (or the project's pattern
 * generated) and its clinical form. Real patient IDs live here only on the device; rows carry
 * pseudonyms.
 */
import { dicomPseudonym } from "@yggdrasil/deid";
import type { PluginRegistry, ScannedSeries } from "@yggdrasil/plugin-api";
import type { FormField, ManifestModality } from "@yggdrasil/specs";
import { DEFAULT_PSEUDONYM_PATTERN, pseudonymGenerator } from "@yggdrasil/upload/pseudonym";
import type { PatientEntry, ProjectIndex } from "../data/projectIndex.ts";
import { resolveFields } from "../fields/check.ts";
import { regroup } from "./grouping.ts";
import type { Mapping } from "./mapping.ts";

/** A scanned series, with the plugin (`id@major`) whose ingest worker found it. */
export interface PlanSeries {
  /** Unique within the plan (plugins' own keys may collide). */
  readonly key: string;
  readonly plugin: string;
  readonly scanned: ScannedSeries;
  /** The manifest entry it is uploaded as, one of `scanned.entries` (spec §11). */
  readonly modality: string;
  /** Its sequence, one of the entry's. */
  readonly sequence?: string;
  /** Left out of the upload. */
  readonly excluded: boolean;
  /** Made by the uploader merging or splitting series (`grouping.ts`), not by the ingest. */
  readonly regrouped?: boolean;
  /**
   * Several entries fit and nothing in the files or their paths tells which: `modality` is a
   * guess the page asks about (`questions.ts`) before uploading.
   */
  readonly unsure?: boolean;
}

export interface PlanStudy {
  /** The source study key, unique within its patient. */
  readonly key: string;
  readonly series: readonly PlanSeries[];
  /** A manifest timepoint (`structure.timepoints`). */
  readonly timepoint?: string;
  /** The uploader picked the timepoint; otherwise {@link withTimepoints} keeps it up to date. */
  readonly timepointEdited?: boolean;
}

/** What anonymizing tools and scanners write as every patient's ID: it names no one. */
const NO_ID =
  /^(anon(ymous|ymi[sz]ed|ym)?( patient)?|de-?identified|unknown|none|null|n\/?a|no ?name|patient|x+|0+)$/i;

/** A scanned series as the plan first holds it: the plugin's assignment. */
export function planSeries(plugin: string, scanned: ScannedSeries): PlanSeries {
  // Exports anonymized before give all their patients one ID ("ANONYMOUS"): files under it are
  // not known to be of one patient, so they count as naming none, and the page asks.
  const nameless = scanned.format === "dicom" && NO_ID.test(scanned.patient?.trim() ?? "");
  return {
    key: `${plugin} ${scanned.key}`,
    plugin,
    scanned: nameless ? { ...scanned, patient: null } : scanned,
    modality: scanned.modality,
    ...(scanned.sequence ? { sequence: scanned.sequence } : {}),
    ...(scanned.entries.length > 1 && !scanned.matched ? { unsure: true } : {}),
    excluded: false,
  };
}

/** The series of a study that will be uploaded. */
export function included(study: PlanStudy): PlanSeries[] {
  return study.series.filter((series) => !series.excluded);
}

/** Whether a patient has series to upload, rather than a clinical form only. */
export function hasSeries(patient: PlanPatient): boolean {
  return patient.studies.some((study) => included(study).length > 0);
}

export interface PlanPatient {
  /** Unique within the plan: `file:<source ID>` for patients found in files, else `added:<n>`. */
  readonly key: string;
  /** The real patient ID: from the files, or typed by the uploader; may be empty. Never uploaded. */
  readonly sourceId: string;
  readonly pseudonym: string;
  /**
   * Where the pseudonym comes from: `generated` from the project's pattern (it follows the site,
   * the index and the plan until the upload starts), `typed` by the uploader (kept, even empty);
   * absent for one from the mapping file, a kept upload, or none yet.
   */
  readonly pseudonymSource?: "generated" | "typed";
  /** Clinical form values by field ID (bodies of the fields' types). */
  readonly form: Readonly<Record<string, unknown>>;
  /** Whether the uploader edited the form, which then rewrites an existing patient's. */
  readonly formEdited: boolean;
  readonly studies: readonly PlanStudy[];
  /**
   * The uploader answered whose files these are (`questions.ts`): the page does not ask again,
   * and a rescan leaves its series with it, wherever their files would put them.
   */
  readonly settled?: boolean;
  /** The folder a new patient is made in (`folders.ts`), fixed when the upload starts. */
  readonly folderId?: string;
}

export type PlanProblemCode =
  | "empty"
  | "pseudonym-missing"
  | "pseudonym-duplicate"
  | "pseudonym-other-site"
  /** It cannot be written as a DICOM Patient's Name and ID (`dicomPseudonym`). */
  | "pseudonym-dicom"
  | "form";

export interface PlanProblem {
  readonly code: PlanProblemCode;
  /** The patient's plan key; absent for the plan as a whole. */
  readonly patient?: string;
}

export function fileKey(sourceId: string): string {
  return `file:${sourceId}`;
}

export function isAdded(patient: PlanPatient): boolean {
  return patient.key.startsWith("added:");
}

/** A series whose files name no patient (a loose file outside any patient folder). */
export function isLoose(series: Pick<PlanSeries, "scanned">): boolean {
  return !series.scanned.patient;
}

/**
 * The patient key of loose series: those of one batch of picked files share `loose:batch:<n>`,
 * and the parts of a patient the uploader split (`splitPatient`) get `loose:series:<series key>`.
 */
export function looseKey(group: { readonly batch: number } | { readonly series: string }): string {
  return "batch" in group ? `loose:batch:${group.batch}` : `loose:series:${group.series}`;
}

/**
 * A patient's series as the units that surely belong to one patient: a DICOM study's together,
 * every other file on its own.
 */
export function unitsOf(patient: PlanPatient): PlanSeries[][] {
  const units = new Map<string, PlanSeries[]>();
  for (const item of patient.studies.flatMap((study) => study.series)) {
    const key = item.scanned.format === "dicom" ? `study ${item.scanned.study}` : item.key;
    units.set(key, [...(units.get(key) ?? []), item]);
  }
  return [...units.values()];
}

/** A file's name without its extension(s): `P001.nii.gz` → `P001`. */
export const stem = (name: string) => name.replace(/(\.[a-z][a-z0-9]{0,5}){1,2}$/i, "");

/**
 * The patient `key` as one patient per unit (`unitsOf`): the uploader said its files are not of
 * one patient. Each new patient starts without a pseudonym or form, so it gets the next generated
 * pseudonym; a file's name stands for its real ID, so the mapping file tells them apart.
 */
export function splitPatient(patients: readonly PlanPatient[], key: string): PlanPatient[] {
  return patients.flatMap((patient) => {
    if (patient.key !== key) return [patient];
    return unitsOf(patient).map((series): PlanPatient => {
      const [first] = series;
      const study = patient.studies.find(({ series: own }) => first && own.includes(first));
      return {
        key: looseKey({ series: first?.key ?? "" }),
        sourceId: first && first.scanned.format !== "dicom" ? stem(first.scanned.label) : "",
        pseudonym: "",
        form: {},
        formEdited: false,
        settled: true,
        studies: [{ ...study, key: first?.scanned.study ?? "", series }],
      };
    });
  });
}

/**
 * Groups scanned series by source patient, then study. A rescan keeps what the uploader
 * entered for patients, studies and series it finds again, and every patient they added by
 * hand. A new study gets the patient's next timepoint in manifest order.
 *
 * Loose series (`isLoose`) and those the uploader placed (`settled`) stay on the patient the plan
 * already files them under; a new loose one goes where `looseKeyOf` says (`looseKey`), else with the other loose files on one patient.
 */
export function planFromScan(
  series: readonly PlanSeries[],
  previous: readonly PlanPatient[] = [],
  timepoints: readonly string[] = [],
  looseKeyOf?: (series: PlanSeries) => string | undefined,
): PlanPatient[] {
  const placed = new Map(
    previous.flatMap((patient) =>
      patient.studies.flatMap((study) => study.series.map((item) => [item.key, patient] as const)),
    ),
  );
  const byPatient = new Map<string, Map<string, PlanSeries[]>>();
  for (const item of regroup(series, previous)) {
    const sourceId = item.scanned.patient ?? "";
    const old = placed.get(item.key);
    const key =
      old && (isLoose(item) || old.settled)
        ? old.key
        : ((isLoose(item) ? looseKeyOf?.(item) : undefined) ?? fileKey(sourceId));
    const studies = byPatient.get(key) ?? new Map<string, PlanSeries[]>();
    byPatient.set(key, studies);
    const { study } = item.scanned;
    studies.set(study, [...(studies.get(study) ?? []), item]);
  }
  const before = new Map(previous.map((patient) => [patient.key, patient]));
  const found = [...byPatient].map(([key, studies]): PlanPatient => {
    const sourceId = key.startsWith("file:") ? key.slice("file:".length) : "";
    const kept = before.get(key);
    const keptStudies = new Map(kept?.studies.map((study) => [study.key, study]));
    const keptSeries = new Map(
      kept?.studies.flatMap((study) => study.series.map((item) => [item.key, item])),
    );
    return {
      key,
      sourceId: kept?.sourceId ?? sourceId,
      pseudonym: kept?.pseudonym ?? "",
      form: kept?.form ?? {},
      formEdited: kept?.formEdited ?? false,
      ...(kept?.settled ? { settled: true } : {}),
      ...(kept?.folderId ? { folderId: kept.folderId } : {}),
      studies: [...studies].map(([studyKey, items], i): PlanStudy => {
        const keptStudy = keptStudies.get(studyKey);
        const timepoint = keptStudy ? keptStudy.timepoint : timepoints[i];
        return {
          key: studyKey,
          series: items.map((item) => {
            const old = keptSeries.get(item.key);
            return old ? { ...old, scanned: item.scanned } : item;
          }),
          ...(timepoint ? { timepoint } : {}),
        };
      }),
    };
  });
  return [...found, ...previous.filter(isAdded)];
}

/** How the files picked again for a stopped upload compare with its plan. */
export interface ResumeMatch {
  /** Series of the new scan the stopped upload does not have, or whose files differ. */
  readonly foreign: number;
  /** Series of the stopped upload (not left out) the new scan does not have. */
  readonly missing: number;
  /** Series of the stopped upload (not left out). */
  readonly total: number;
}

/**
 * Compares the plan a scan rebuilt (`planFromScan` over the kept plan) with the kept plan of a
 * stopped upload. A resume takes only that upload's own files: a series must have the same key,
 * number of assets and bytes, so other files never inherit its patients or its site.
 */
export function matchResume(
  kept: readonly PlanPatient[],
  rebuilt: readonly PlanPatient[],
): ResumeMatch {
  const seriesOf = (plan: readonly PlanPatient[]) =>
    new Map(
      plan.flatMap((patient) =>
        patient.studies.flatMap((study) => study.series.map((item) => [item.key, item] as const)),
      ),
    );
  const before = seriesOf(kept);
  const after = seriesOf(rebuilt);
  let foreign = 0;
  for (const [key, item] of after) {
    const old = before.get(key);
    if (
      !old ||
      old.scanned.assets.length !== item.scanned.assets.length ||
      old.scanned.bytes !== item.scanned.bytes
    ) {
      foreign++;
    }
  }
  const wanted = [...before.values()].filter((item) => !item.excluded);
  return {
    foreign,
    missing: wanted.filter((item) => !after.has(item.key)).length,
    total: wanted.length,
  };
}

/**
 * Each study's default timepoint, for the studies whose timepoint the uploader did not pick: the
 * manifest's timepoints in order, continuing after the latest one the patient's studies in the
 * index have (a patient with a study at the first timepoint gets the second for a new study),
 * skipping those the uploader picked for its other studies.
 */
export function withTimepoints(
  patients: readonly PlanPatient[],
  index: ProjectIndex,
  timepoints: readonly string[],
): PlanPatient[] {
  if (timepoints.length === 0) return [...patients];
  return patients.map((patient) => {
    const existing = existingPatient(index, patient.pseudonym);
    const before = existing
      ? index.studiesOf(existing.id).map(({ meta }) => timepoints.indexOf(meta.timepoint ?? ""))
      : [];
    let next = Math.max(-1, ...before) + 1;
    const picked = new Set(
      patient.studies.flatMap((study) =>
        study.timepointEdited && study.timepoint ? [study.timepoint] : [],
      ),
    );
    let changed = false;
    const studies = patient.studies.map((study) => {
      if (study.timepointEdited) return study;
      while (next < timepoints.length && picked.has(timepoints[next] ?? "")) next++;
      const timepoint = timepoints[next++];
      if (timepoint === study.timepoint) return study;
      changed = true;
      const { timepoint: _, ...rest } = study;
      return timepoint ? { ...rest, timepoint } : rest;
    });
    return changed ? { ...patient, studies } : patient;
  });
}

/** Whether a manifest entry takes DICOM files, whose pseudonyms must then be DICOM values. */
export function takesDicom(
  entries: readonly ManifestModality[],
  registry: PluginRegistry,
): boolean {
  return entries.some(
    (entry) =>
      (!entry.formats || entry.formats.includes("dicom")) &&
      // DICOM goes only to entries with the DICOM profile (the default).
      (entry.deid?.profile ?? "ps3.15-basic") === "ps3.15-basic" &&
      !!registry.modality(entry.plugin)?.descriptor.formats.some(({ id }) => id === "dicom"),
  );
}

/** A patient without files, for clinical forms only. */
export function addedPatient(previous: readonly PlanPatient[]): PlanPatient {
  const used = new Set(previous.map((patient) => patient.key));
  let n = 1;
  while (used.has(`added:${n}`)) n++;
  return {
    key: `added:${n}`,
    sourceId: "",
    pseudonym: "",
    form: {},
    formEdited: false,
    studies: [],
  };
}

/** Fills in pseudonyms the mapping file knows, for patients that have none or a generated one. */
export function applyMapping(patients: readonly PlanPatient[], mapping: Mapping): PlanPatient[] {
  return patients.map((patient) => {
    const known = patient.sourceId ? mapping.get(patient.sourceId.trim()) : undefined;
    if (!known) return patient;
    if (patient.pseudonym.trim() !== "" && patient.pseudonymSource !== "generated") return patient;
    const { pseudonymSource: _, ...rest } = patient;
    return { ...rest, pseudonym: known };
  });
}

/** Whether the pattern generates this patient's pseudonym: one found in files, not yet named. */
function takesGenerated(patient: PlanPatient): boolean {
  if (isAdded(patient)) return false;
  return (
    patient.pseudonymSource === "generated" ||
    (patient.pseudonymSource === undefined && patient.pseudonym.trim() === "")
  );
}

/**
 * Gives every patient found in files that has no pseudonym yet one from the project's pattern
 * (`settings.pseudonymPattern`, else `{site}-{n:4}`), for the site the upload writes to: the
 * next counters after the project's pseudonyms the index holds, the mapping file's and the
 * plan's others. Generated pseudonyms are worked out again on every change, so they follow the
 * site and the index (another upload that took a code meanwhile) until the upload starts
 * ({@link fixPseudonyms}). Patients added by hand get none: their pseudonym is typed. Without a
 * site, a pattern with `{site}` generates nothing.
 */
export function withGeneratedPseudonyms(
  patients: readonly PlanPatient[],
  index: ProjectIndex,
  mapping: Mapping,
  pattern: string | undefined,
  siteName: string | undefined,
): PlanPatient[] {
  if (!patients.some(takesGenerated)) return [...patients];
  const wanted = pattern ?? DEFAULT_PSEUDONYM_PATTERN;
  const used = [
    ...[...index.patients.values()].map((patient) => patient.meta.pseudonym),
    ...mapping.values(),
    ...patients.filter((patient) => !takesGenerated(patient)).map(({ pseudonym }) => pseudonym),
  ];
  const next =
    siteName !== undefined || !wanted.includes("{site}")
      ? pseudonymGenerator(wanted, siteName ?? "", used)
      : undefined;
  return patients.map((patient) => {
    if (!takesGenerated(patient)) return patient;
    const pseudonym = next?.() ?? "";
    if (!pseudonym) {
      if (patient.pseudonym === "" && patient.pseudonymSource === undefined) return patient;
      const { pseudonymSource: _, ...rest } = patient;
      return { ...rest, pseudonym: "" };
    }
    if (patient.pseudonym === pseudonym && patient.pseudonymSource === "generated") return patient;
    return { ...patient, pseudonym, pseudonymSource: "generated" };
  });
}

/** The plan with its generated pseudonyms fixed, as the upload starts: they change no more. */
export function fixPseudonyms(patients: readonly PlanPatient[]): PlanPatient[] {
  return patients.map((patient) => {
    if (patient.pseudonymSource !== "generated") return patient;
    const { pseudonymSource: _, ...rest } = patient;
    return rest;
  });
}

/** The mapping file after this upload: `previous` plus every patient with a real ID. */
export function mergeMapping(previous: Mapping, patients: readonly PlanPatient[]): Mapping {
  const merged = new Map(previous);
  for (const { sourceId, pseudonym } of patients) {
    if (sourceId.trim() && pseudonym.trim()) merged.set(sourceId.trim(), pseudonym.trim());
  }
  return merged;
}

/** The project's patient with this pseudonym, if the index holds one. */
export function existingPatient(index: ProjectIndex, pseudonym: string): PatientEntry | undefined {
  const wanted = pseudonym.trim();
  if (!wanted) return undefined;
  for (const patient of index.patients.values()) {
    if (patient.meta.pseudonym === wanted) return patient;
  }
  return undefined;
}

/**
 * The form a patient will have: what the uploader entered, or, for a patient the index already
 * holds and whose form they did not edit, its stored values.
 */
export function effectiveForm(
  patient: PlanPatient,
  index: ProjectIndex,
): Readonly<Record<string, unknown>> {
  if (patient.formEdited) return patient.form;
  return existingPatient(index, patient.pseudonym)?.meta.form ?? patient.form;
}

/**
 * Why the plan cannot be uploaded yet; empty when it can. With `dicom` (the project takes DICOM,
 * `takesDicom`), and for any patient with DICOM series, pseudonyms must be DICOM values.
 */
export function planProblems(
  patients: readonly PlanPatient[],
  index: ProjectIndex,
  siteId: string | undefined,
  form: readonly FormField[],
  registry: PluginRegistry,
  dicom = false,
): PlanProblem[] {
  if (patients.length === 0) return [{ code: "empty" }];
  const problems: PlanProblem[] = [];
  const counts = new Map<string, number>();
  for (const { pseudonym } of patients) {
    const key = pseudonym.trim();
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const patient of patients) {
    const pseudonym = patient.pseudonym.trim();
    const hasDicom = patient.studies.some((study) =>
      study.series.some(({ scanned }) => scanned.format === "dicom"),
    );
    if (!pseudonym) problems.push({ code: "pseudonym-missing", patient: patient.key });
    else if ((dicom || hasDicom) && !dicomPseudonym(pseudonym)) {
      problems.push({ code: "pseudonym-dicom", patient: patient.key });
    } else if ((counts.get(pseudonym) ?? 0) > 1) {
      problems.push({ code: "pseudonym-duplicate", patient: patient.key });
    } else {
      const existing = existingPatient(index, pseudonym);
      if (existing && siteId && existing.siteId !== siteId) {
        problems.push({ code: "pseudonym-other-site", patient: patient.key });
      }
    }
    const values = effectiveForm(patient, index);
    if (resolveFields(form, values, registry).some(({ problem }) => problem)) {
      problems.push({ code: "form", patient: patient.key });
    }
  }
  return problems;
}
