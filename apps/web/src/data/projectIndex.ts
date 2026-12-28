/**
 * The decrypted project index (architecture §5): every patient, study and series row the caller
 * may see, with its plaintext columns and decrypted `entity-meta-v1`, normalized for local search
 * and for walking the hierarchy. It lives in page memory only (and, on a trusted device, sealed in
 * the worker's index cache); `sync.ts` fills it from the API.
 *
 * Assets are not indexed: viewers list a series' assets when they open it (`seriesAssetsQuery`).
 *
 * Each row's metadata is bound to its parent and its metadata revision (YGG1 1.1). The index
 * remembers the highest revision it verified per row, kept with the cached index, and the next
 * sync rejects a lower one (`rejected`): the server cannot roll a row's metadata back. Nothing the
 * server says resets that floor (G2-M4): it outlives a tombstone (a deleted row that comes back
 * still needs a revision at least as high) and a `sync-expired` rebuild (`clear`).
 */
import type { PatientMeta, SeriesMeta, StudyMeta } from "@yggdrasil/specs";
import type { Schemas } from "../api/client.ts";
import type { OpenedRow } from "../crypto/service.ts";

export type IndexedKind = "patient" | "study" | "series";

interface Entry {
  readonly id: string;
  readonly siteId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The verified metadata revision. */
  readonly revision: number;
}

export interface PatientEntry extends Entry {
  /** The folder it is in; absent for none. */
  readonly folderId?: string;
  readonly completion: Readonly<Record<string, boolean>>;
  readonly meta: PatientMeta;
}

export interface StudyEntry extends Entry {
  readonly patientId: string;
  readonly ordinal: number;
  readonly meta: StudyMeta;
}

export interface SeriesEntry extends Entry {
  readonly studyId: string;
  readonly modality: string;
  readonly plugin: string;
  readonly assetCount: number;
  /** The source assets its upload stated, when it stated them. */
  readonly expectedAssets?: number;
  readonly totalBytes: number;
  readonly deidReceipt: Schemas["SeriesOut"]["deidReceipt"];
  readonly meta: SeriesMeta;
}

/** Whether a series' upload stopped short: fewer complete images than it stated. */
export function incompleteUpload(
  series: Pick<SeriesEntry, "assetCount" | "expectedAssets">,
): boolean {
  return series.expectedAssets !== undefined && series.assetCount < series.expectedAssets;
}

/**
 * A row whose metadata did not decrypt, verify or validate (`OpenedRow` error codes): above all a
 * row bound to another parent than its column names (`authentication-failed`) or a rolled-back
 * revision (`rejected`).
 */
export interface UnreadableRow {
  readonly kind: IndexedKind;
  readonly id: string;
  readonly updatedAt: string;
  readonly error: string;
}

export type ListedRow = Schemas["PatientOut"] | Schemas["StudyOut"] | Schemas["SeriesOut"];

/** Whether a clinical form value (a body of the field's type, absent when unanswered) matches. */
export type FormFilter = (value: Readonly<Record<string, unknown>> | undefined) => boolean;

export interface PatientQuery {
  /** Case-insensitive substring of the pseudonym. */
  readonly text?: string;
  readonly siteId?: string;
  /** Filters on clinical form fields, by field ID; all must match. */
  readonly form?: Readonly<Record<string, FormFilter>>;
}

/** Margin of re-syncs: a late commit can carry an older `updatedAt` (architecture §5). */
const RESYNC_MARGIN_MS = 60_000;
/** 2 since YGG1 1.1: entries carry their revision, and `revisions` is kept. */
const SNAPSHOT_VERSION = 2;

/** One row as a delta records it: what the index holds for it now (nothing: it was removed). */
interface DeltaRow {
  readonly kind: IndexedKind;
  readonly id: string;
  readonly entry?: PatientEntry | StudyEntry | SeriesEntry;
  readonly unreadable?: UnreadableRow;
  readonly revision?: number;
}

/** What changed since the index was last kept (`takeDelta`), applied on the kept snapshot. */
interface Delta {
  readonly version: number;
  readonly delta: true;
  readonly newest: Partial<Record<IndexedKind, string>>;
  readonly rows: DeltaRow[];
}

interface Snapshot {
  readonly version: number;
  readonly newest: Partial<Record<IndexedKind, string>>;
  readonly revisions: [string, number][];
  readonly patients: PatientEntry[];
  readonly studies: StudyEntry[];
  readonly series: SeriesEntry[];
  readonly unreadable: UnreadableRow[];
}

function childrenOf(map: Map<string, Set<string>>, parent: string): Set<string> {
  let children = map.get(parent);
  if (!children) {
    children = new Set();
    map.set(parent, children);
  }
  return children;
}

/** Pseudonyms in natural order: digit runs compare as numbers, case aside. */
const PSEUDONYM_ORDER = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export class ProjectIndex {
  readonly patients = new Map<string, PatientEntry>();
  readonly studies = new Map<string, StudyEntry>();
  readonly series = new Map<string, SeriesEntry>();
  /** Rows that could not be read, by ID; they stay out of the maps above. */
  readonly unreadable = new Map<string, UnreadableRow>();
  /**
   * The highest metadata revision verified per row ID. Only ever raised: kept while a row is
   * unreadable, after its tombstone and across `clear`, so a rollback stays refused (G2-M4).
   */
  private readonly revisions = new Map<string, number>();
  private readonly studiesByPatient = new Map<string, Set<string>>();
  private readonly seriesByStudy = new Map<string, Set<string>>();
  /** The newest `updatedAt` seen per kind (ISO strings sort by time). */
  private readonly newest: Partial<Record<IndexedKind, string>> = {};
  /** Rows applied since the index was last kept, for `takeDelta`. */
  private readonly touched = new Map<string, IndexedKind>();
  /** Whether what is kept cannot be brought up to date with a delta: keep a whole snapshot. */
  private whole = true;

  /**
   * Forgets every row, so the next sync lists everything again: the server answers
   * `sync-expired` to an `updatedSince` older than the deletions it still keeps. The revision
   * floors stay: the server must not be able to reset them by claiming the sync expired.
   */
  clear(): void {
    for (const map of [
      this.patients,
      this.studies,
      this.series,
      this.unreadable,
      this.studiesByPatient,
      this.seriesByStudy,
    ]) {
      map.clear();
    }
    for (const kind of Object.keys(this.newest) as IndexedKind[]) delete this.newest[kind];
    this.touched.clear();
    this.whole = true;
  }

  /** Where the next sync of `kind` lists from: a minute before the newest row seen. */
  since(kind: IndexedKind): string | undefined {
    const newest = this.newest[kind];
    return newest && new Date(Date.parse(newest) - RESYNC_MARGIN_MS).toISOString();
  }

  /** The highest metadata revision verified for row `id`, if any: a sync's `minRevision`. */
  minRevision(id: string): number | undefined {
    return this.revisions.get(id);
  }

  /** Whether the index already holds this version of the row (rows re-listed by the margin). */
  holds(kind: IndexedKind, row: ListedRow): boolean {
    const known = this.entry(kind, row.id) ?? this.unreadable.get(row.id);
    return known?.updatedAt === row.updatedAt && !row.deletedAt;
  }

  /**
   * Applies listed rows of one kind and their decrypted metadata (same order and IDs as `rows`,
   * tombstones excluded). Tombstones remove their row.
   */
  apply(kind: IndexedKind, rows: readonly ListedRow[], opened: readonly OpenedRow[]): void {
    const metas = new Map(opened.map((row) => [row.id, row]));
    for (const row of rows) {
      this.touched.set(row.id, kind);
      if (!this.newest[kind] || row.updatedAt > (this.newest[kind] ?? "")) {
        this.newest[kind] = row.updatedAt;
      }
      this.remove(kind, row.id);
      // A tombstone keeps the row's floor: the same ID listed again later is checked against it.
      if (row.deletedAt) continue;
      const result = metas.get(row.id);
      if (!result) continue;
      if ("error" in result) {
        this.unreadable.set(row.id, {
          kind,
          id: row.id,
          updatedAt: row.updatedAt,
          error: result.error,
        });
        continue;
      }
      this.raise(row.id, result.revision);
      const base = {
        id: row.id,
        siteId: row.siteId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        revision: result.revision,
      };
      // `openRows` checked that each document's kind is the requested one.
      if (kind === "patient" && "completion" in row && result.meta.kind === "patient") {
        this.patients.set(row.id, {
          ...base,
          ...(row.folderId && { folderId: row.folderId }),
          completion: row.completion,
          meta: result.meta,
        });
      } else if (kind === "study" && "patientId" in row && result.meta.kind === "study") {
        this.studies.set(row.id, {
          ...base,
          patientId: row.patientId,
          ordinal: row.ordinal,
          meta: result.meta,
        });
        childrenOf(this.studiesByPatient, row.patientId).add(row.id);
      } else if (kind === "series" && "studyId" in row && result.meta.kind === "series") {
        this.series.set(row.id, {
          ...base,
          studyId: row.studyId,
          modality: row.modality,
          plugin: row.plugin,
          assetCount: row.assetCount,
          ...(row.expectedAssets != null && { expectedAssets: row.expectedAssets }),
          totalBytes: row.totalBytes,
          deidReceipt: row.deidReceipt,
          meta: result.meta,
        });
        childrenOf(this.seriesByStudy, row.studyId).add(row.id);
      }
    }
  }

  /** Raises row `id`'s revision floor to `revision`; a floor never goes down. */
  private raise(id: string, revision: number): void {
    this.revisions.set(id, Math.max(revision, this.revisions.get(id) ?? 0));
  }

  private entry(kind: IndexedKind, id: string): Entry | undefined {
    if (kind === "patient") return this.patients.get(id);
    if (kind === "study") return this.studies.get(id);
    return this.series.get(id);
  }

  private remove(kind: IndexedKind, id: string): void {
    this.unreadable.delete(id);
    if (kind === "patient") {
      this.patients.delete(id);
    } else if (kind === "study") {
      const study = this.studies.get(id);
      if (study) this.studiesByPatient.get(study.patientId)?.delete(id);
      this.studies.delete(id);
    } else {
      const series = this.series.get(id);
      if (series) this.seriesByStudy.get(series.studyId)?.delete(id);
      this.series.delete(id);
    }
  }

  /** A patient's studies, by ordinal. */
  studiesOf(patientId: string): StudyEntry[] {
    const ids = [...(this.studiesByPatient.get(patientId) ?? [])];
    return ids
      .flatMap((id) => this.studies.get(id) ?? [])
      .sort((a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : 1));
  }

  /** A study's series, oldest first. */
  seriesOf(studyId: string): SeriesEntry[] {
    const ids = [...(this.seriesByStudy.get(studyId) ?? [])].sort();
    return ids.flatMap((id) => this.series.get(id) ?? []);
  }

  /**
   * Patients matching every part of `query`, by pseudonym in natural order: numbers inside a
   * pseudonym compare by value (Patient_2 before Patient_10), as datasets number their patients.
   */
  searchPatients(query: PatientQuery = {}): PatientEntry[] {
    const text = query.text?.trim().toLocaleLowerCase();
    const filters = Object.entries(query.form ?? {});
    const found: PatientEntry[] = [];
    for (const patient of this.patients.values()) {
      if (query.siteId && patient.siteId !== query.siteId) continue;
      if (text && !patient.meta.pseudonym.toLocaleLowerCase().includes(text)) continue;
      if (!filters.every(([field, matches]) => matches(patient.meta.form?.[field]))) continue;
      found.push(patient);
    }
    return found.sort((a, b) => PSEUDONYM_ORDER.compare(a.meta.pseudonym, b.meta.pseudonym));
  }

  /**
   * An independent copy: a sync builds the next index without touching the one on screen. The
   * copy's changes are tracked from here (`takeDelta`), as if this index had just been kept.
   */
  clone(): ProjectIndex {
    const copy = ProjectIndex.fromSnapshot(this.snapshot());
    copy.whole = this.whole;
    return copy;
  }

  /**
   * What changed since the index was last kept, as UTF-8 JSON to apply on the kept snapshot
   * (`applyDelta`), and starts tracking again. Null when only a whole snapshot will do: nothing
   * was kept yet, or the index was cleared.
   */
  takeDelta(): Uint8Array<ArrayBuffer> | null {
    if (this.whole) return null;
    const rows: DeltaRow[] = [];
    for (const [id, kind] of this.touched) {
      const entry = this.entry(kind, id) as DeltaRow["entry"];
      const unreadable = this.unreadable.get(id);
      const revision = this.revisions.get(id);
      rows.push({
        kind,
        id,
        ...(entry ? { entry } : {}),
        ...(unreadable ? { unreadable } : {}),
        ...(revision !== undefined ? { revision } : {}),
      });
    }
    this.touched.clear();
    const delta: Delta = {
      version: SNAPSHOT_VERSION,
      delta: true,
      newest: { ...this.newest },
      rows,
    };
    return new TextEncoder().encode(JSON.stringify(delta));
  }

  /** Records that the whole index was just kept (`serialize` saved): deltas follow from here. */
  markKept(): void {
    this.touched.clear();
    this.whole = false;
  }

  /** Applies a `takeDelta` of this snapshot's version. Returns false on bytes that are not one. */
  applyDelta(bytes: Uint8Array): boolean {
    let delta: Delta;
    try {
      delta = JSON.parse(new TextDecoder().decode(bytes)) as Delta;
    } catch {
      return false;
    }
    if (delta.version !== SNAPSHOT_VERSION || delta.delta !== true) return false;
    Object.assign(this.newest, delta.newest);
    for (const row of delta.rows) {
      this.remove(row.kind, row.id);
      if (row.revision !== undefined) this.raise(row.id, row.revision);
      if (row.unreadable) this.unreadable.set(row.id, row.unreadable);
      if (row.entry) this.put(row.kind, row.entry);
    }
    return true;
  }

  /** The index as UTF-8 JSON, for the index cache. */
  serialize(): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(JSON.stringify(this.snapshot()));
  }

  /** An index from `serialize`; null when the bytes are not a snapshot of this version. */
  static deserialize(bytes: Uint8Array): ProjectIndex | null {
    try {
      const snapshot = JSON.parse(new TextDecoder().decode(bytes)) as Snapshot;
      return snapshot.version === SNAPSHOT_VERSION ? ProjectIndex.fromSnapshot(snapshot) : null;
    } catch {
      return null;
    }
  }

  private snapshot(): Snapshot {
    return {
      version: SNAPSHOT_VERSION,
      newest: { ...this.newest },
      revisions: [...this.revisions],
      patients: [...this.patients.values()],
      studies: [...this.studies.values()],
      series: [...this.series.values()],
      unreadable: [...this.unreadable.values()],
    };
  }

  /** Files an entry of `kind` with its parent's children. */
  private put(kind: IndexedKind, entry: PatientEntry | StudyEntry | SeriesEntry): void {
    if (kind === "patient") this.patients.set(entry.id, entry as PatientEntry);
    else if (kind === "study") {
      const study = entry as StudyEntry;
      this.studies.set(study.id, study);
      childrenOf(this.studiesByPatient, study.patientId).add(study.id);
    } else {
      const series = entry as SeriesEntry;
      this.series.set(series.id, series);
      childrenOf(this.seriesByStudy, series.studyId).add(series.id);
    }
  }

  /**
   * The index the index cache keeps (`loadIndex`: its snapshot and the deltas on it); null when
   * the parts are not of this version.
   */
  static fromKept(snapshot: Uint8Array, deltas: readonly Uint8Array[]): ProjectIndex | null {
    const index = ProjectIndex.deserialize(snapshot);
    return index && deltas.every((delta) => index.applyDelta(delta)) ? index : null;
  }

  /**
   * An index holding only this one's revision floors, no rows: what a device keeps of a project
   * that answered 404 (`forgetProject`), so a return syncs everything again against the floors
   * (G2-M4). Null when there are none.
   */
  floorsOnly(): ProjectIndex | null {
    if (this.revisions.size === 0) return null;
    const index = new ProjectIndex();
    for (const [id, revision] of this.revisions) index.revisions.set(id, revision);
    return index;
  }

  /** Whether the index holds anything besides revision floors (rows, or a sync position). */
  holdsRows(): boolean {
    return (
      this.patients.size + this.studies.size + this.series.size + this.unreadable.size > 0 ||
      Object.keys(this.newest).length > 0
    );
  }

  /** An index read from a kept snapshot: changes are tracked from here (`takeDelta`). */
  private static fromSnapshot(snapshot: Snapshot): ProjectIndex {
    const index = new ProjectIndex();
    index.whole = false;
    Object.assign(index.newest, snapshot.newest);
    for (const [id, revision] of snapshot.revisions) index.raise(id, revision);
    for (const patient of snapshot.patients) index.put("patient", patient);
    for (const study of snapshot.studies) index.put("study", study);
    for (const series of snapshot.series) index.put("series", series);
    for (const row of snapshot.unreadable) index.unreadable.set(row.id, row);
    return index;
  }
}
