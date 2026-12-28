/**
 * The upload orchestrator of the command line (spec §7 step 7), the web app's
 * (`apps/web/src/upload/run.ts`) without its review screen: it writes each plan patient, then
 * de-identifies, encrypts and uploads its series, two at a time.
 *
 * Every row gets its client UUIDv7 once (`UploadRun`), so creating it again after an
 * interruption returns the same row. Assets go in batches; a batch keeps its sealed sources in
 * memory until it is complete. Assets are known by their identity: a DICOM instance's
 * remapped SOP Instance UID, else the SHA-256 of its de-identified bytes. The run's state without
 * plaintext (`snapshot`) is kept on disk (`state.ts`) before each batch is sent, and after the
 * upload finishes, so running the command again maps the same files to the rows and assets already
 * written and uploads only the others; rows deleted since are written again. Without the kept
 * state, DICOM series go into the patient's stored series that hold their instances.
 * Plaintext never outlives its batch and never touches the disk.
 */
import {
  CHUNK_SIZE,
  chunkSpan,
  containerDigest,
  encryptChunk,
  newAssetHeader,
  TAG_BYTES,
  uuidv7,
} from "@yggdrasil/crypto";
import { importUidKey, patientDateShift } from "@yggdrasil/deid";
import { encodePng, thumbnailOf } from "@yggdrasil/ingest/thumbnail";
import type { IngestContext } from "@yggdrasil/plugin-api";
import type {
  AssetMeta,
  ManifestModality,
  PatientMeta,
  SeriesMeta,
  Structure,
  StudyMeta,
} from "@yggdrasil/specs";
import { containerReader } from "@yggdrasil/upload/container";
import {
  assetIdentity,
  fileGeometry,
  firstOfIdentity,
  type SealedMeta,
  seriesLayout,
} from "@yggdrasil/upload/layout";
import { namedAfterFile } from "@yggdrasil/upload/naming";
import { isAbort, withRetry } from "@yggdrasil/upload/retry";
import { completionFlags, type StudyShape } from "@yggdrasil/upload/structure";
import { type TransferApi, transferAssets, type UploadSource } from "@yggdrasil/upload/transfer";
import { ApiError, type Schemas, unwrap } from "./api.ts";
import { sha256Hex, toBase64 } from "./bytes.ts";
import type { FileRecord } from "./check.ts";
import type { IngestHost } from "./ingest.ts";
import type { PlanPatient, PlanSeries, PlanStudy } from "./plan.ts";
import type { Project, ProjectIndex } from "./project.ts";
import type { RunSnapshot } from "./state.ts";

export type { SealedMeta } from "@yggdrasil/upload/layout";

/** Series uploaded at once. */
const SERIES_AT_ONCE = 2;
/** A batch of assets: at most this many by default, and stops growing past this many bytes. */
export const BATCH_ASSETS = 32;
const BATCH_BYTES = 64 * 1024 * 1024;

type Source = UploadSource<Schemas["AssetIn"]>;

/** The rows a finished series lies in. */
export interface UploadedSeriesRows {
  readonly patientId: string;
  readonly studyId: string;
  readonly seriesId: string;
}

/** A batch in flight: its asset indices, their keys (`<series key>#<identity>`) and sources. */
interface Batch {
  readonly indices: readonly number[];
  readonly keys: readonly string[];
  readonly sources: readonly Source[];
}

/** What an upload has written so far; keep it to resume. */
export class UploadRun {
  private readonly ids = new Map<string, string>();
  /** Plan keys of rows written. */
  readonly written = new Set<string>();
  /** Complete assets, as `<series key>#<identity>`. */
  readonly complete = new Set<string>();
  readonly batches = new Map<string, Batch>();
  /** Multipart parts stored, by asset ID. */
  readonly parts = new Map<string, Set<number>>();
  /** Series whose assets are all complete. */
  readonly finished = new Set<string>();
  /** Completion flags written, by patient row ID. */
  readonly completion = new Map<string, Record<string, boolean>>();
  /** The ID and metadata of each asset sealed, as `<series key>#<identity>`. */
  readonly assetMetas = new Map<string, SealedMeta>();
  /** The ID of each asset sealed, as `<series key>#<identity>`. */
  readonly assetIds = new Map<string, string>();
  /** Assets sealed in batches that were not complete when the run stopped, by key. */
  readonly pending = new Map<string, string>();
  readonly uploaded = new Map<string, UploadedSeriesRows>();
  /** The identity of asset `<series key>@<index>` in this run's files; never kept. */
  readonly identities = new Map<string, string>();
  readonly identified = new Set<string>();
  /**
   * Plan series that go into a series the server already held (a re-upload without this run's
   * kept state), by plan key: their row is that series', not one this run created.
   */
  readonly adopted = new Set<string>();

  id(key: string): string {
    let id = this.ids.get(key);
    if (!id) {
      id = uuidv7();
      this.ids.set(key, id);
    }
    return id;
  }

  /** Whether `id` is a row ID this run assigned (to write it, or adopted). */
  owns(id: string): boolean {
    return [...this.ids.values()].includes(id);
  }

  /** Plan series `key` goes into the existing series row `id`, which this run did not write. */
  adopt(key: string, id: string): void {
    this.ids.set(`series:${key}`, id);
    this.written.add(`series:${key}`);
    this.adopted.add(key);
  }

  /**
   * Forgets the rows an earlier run wrote that the server no longer holds (deleted since; `index`
   * holds the project's live rows), with everything stored under them, so that their plan
   * patients, studies and series are written again under new IDs.
   */
  forgetMissing(index: ProjectIndex): void {
    const live = (key: string, id: string | undefined) => {
      if (id === undefined) return false;
      if (key.startsWith("patient:")) return index.patients.has(id);
      if (key.startsWith("study:")) return index.studies.has(id);
      return index.series.has(id);
    };
    for (const key of [...this.written]) {
      if (!/^(?:patient|study|series):/.test(key)) continue;
      // A patient that existed before the run has no ID here: it is found by pseudonym again.
      if (live(key, this.ids.get(key))) continue;
      this.written.delete(key);
      this.ids.delete(key);
      if (!key.startsWith("series:")) continue;
      const series = key.slice("series:".length);
      const prefix = `${series}#`;
      for (const asset of [...this.complete]) {
        if (asset.startsWith(prefix)) this.complete.delete(asset);
      }
      for (const map of [this.assetMetas, this.assetIds, this.pending]) {
        for (const asset of [...map.keys()]) if (asset.startsWith(prefix)) map.delete(asset);
      }
      this.written.delete(`geometry:${series}`);
      this.written.delete(`thumbnail:${series}`);
      this.finished.delete(series);
      this.uploaded.delete(series);
      this.adopted.delete(series);
      this.batches.delete(series);
      this.identified.delete(series);
    }
  }

  /** The run as JSON to keep: batches in flight count as pending. */
  snapshot(): RunSnapshot {
    const pending = new Map(this.pending);
    for (const batch of this.batches.values()) {
      batch.sources.forEach((source, i) => {
        const key = batch.keys[i];
        if (key !== undefined && !this.complete.has(key)) pending.set(key, source.slot.id);
      });
    }
    return {
      v: 1,
      ids: [...this.ids],
      written: [...this.written],
      complete: [...this.complete],
      finished: [...this.finished],
      completion: [...this.completion],
      assetMetas: [...this.assetMetas].filter(
        ([key]) => this.complete.has(key) || pending.has(key),
      ),
      assetIds: [...this.assetIds],
      pending: [...pending],
      uploaded: [...this.uploaded],
      adopted: [...this.adopted],
    };
  }

  static restore(snapshot: RunSnapshot): UploadRun {
    const run = new UploadRun();
    for (const [key, id] of snapshot.ids) run.ids.set(key, id);
    for (const key of snapshot.written) run.written.add(key);
    for (const key of snapshot.complete) run.complete.add(key);
    for (const key of snapshot.finished) run.finished.add(key);
    for (const [id, flags] of snapshot.completion) run.completion.set(id, flags);
    for (const [key, meta] of snapshot.assetMetas) run.assetMetas.set(key, meta);
    for (const [key, id] of snapshot.assetIds) run.assetIds.set(key, id);
    for (const [key, id] of snapshot.pending) run.pending.set(key, id);
    for (const [key, rows] of snapshot.uploaded) run.uploaded.set(key, rows);
    for (const key of snapshot.adopted ?? []) run.adopted.add(key);
    return run;
  }
}

export interface RunEvents {
  /**
   * A series' state: `done` with its asset count; `stored` when the server already held all its
   * files (an earlier run's, or a series this run adopted whole) and none was sent; `failed` with
   * the error.
   */
  readonly series?: (
    series: PlanSeries,
    state: "done" | "stored" | "failed",
    detail?: unknown,
  ) => void;
  /** A batch of a series' assets is stored: `complete` of `total`. */
  readonly progress?: (series: PlanSeries, complete: number, total: number) => void;
  readonly patientFailed?: (patient: PlanPatient, error: unknown) => void;
  /** A file is stored: the SHA-256 of its de-identified bytes, before their encryption. */
  readonly stored?: (record: FileRecord) => void;
}

export interface RunDeps {
  readonly project: Project;
  readonly siteId: string;
  /** The folder of the patients it makes. */
  readonly folderId?: string;
  readonly entries: ReadonlyMap<string, ManifestModality>;
  readonly structure?: Structure;
  readonly index: ProjectIndex;
  readonly host: IngestHost;
  /** The project's `deid-uid` secret. */
  readonly uidSecret: Uint8Array;
  /** Keeps the run's snapshot; awaited before each batch is sent. */
  readonly save: () => Promise<void>;
  /** Assets per batch (`BATCH_ASSETS` by default). */
  readonly batchAssets?: number;
  /**
   * The complete assets of a series on the server, with their decrypted metadata: a re-upload
   * without this run's kept state finds the DICOM instances already stored by them.
   * Without it, such a re-upload makes new series.
   */
  readonly storedAssets?: (seriesId: string) => Promise<readonly SealedMeta[]>;
  /**
   * Keep each non-DICOM file's name, without its extension, as its series' description (inside
   * the sealed metadata; `--name-series`): what tells a patient's series apart afterwards, for
   * example to an importer of the dataset's annotations. DICOM series keep their own.
   */
  readonly nameSeries?: boolean;
}

export { seriesName } from "@yggdrasil/upload/naming";

function isSlug(error: unknown, ...slugs: string[]): error is ApiError {
  return error instanceof ApiError && slugs.includes(error.slug);
}

/** Drops members whose value is `undefined`, which `entity-meta-v1` documents may not hold. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** The row ID a plan patient has or will have: the existing patient's, or one assigned once. */
function patientIdOf(patient: PlanPatient, run: UploadRun, index: ProjectIndex): string {
  return index.byPseudonym(patient.pseudonym)?.id ?? run.id(`patient:${patient.key}`);
}

/**
 * Seals a new asset under the current epoch, for `transferAssets`: its header, size and SHA-256
 * now, its container's ranges on demand from `plaintext`, which the source alone holds.
 */
export async function sealSource(
  project: Project,
  parent: { readonly seriesId: string },
  plaintext: Uint8Array,
  meta: AssetMeta,
  role?: Schemas["AssetIn"]["role"],
): Promise<Source> {
  const id = uuidv7();
  const key = project.objectKey(id);
  const header = await newAssetHeader("derived", project.epoch, plaintext.length);
  const sha256 = containerDigest(key, id, header, plaintext);
  const encMeta = project.sealMeta(id, meta, parent.seriesId);
  return {
    slot: {
      id,
      ...parent,
      ...(role ? { role } : {}),
      size: header.containerLength,
      sha256: toBase64(sha256),
      chunkSize: CHUNK_SIZE,
      encMeta,
    },
    read: containerReader(header, plaintext, async (first, chunks) => {
      const out = new Uint8Array(
        chunks.length + Math.ceil(chunks.length / header.chunkSize) * TAG_BYTES,
      );
      let offset = 0;
      let length = 0;
      for (let index = first; offset < chunks.length; index++) {
        const span = chunkSpan(header, index);
        const size = span.end - span.start - TAG_BYTES;
        const sealed = encryptChunk(key, id, header, index, chunks.subarray(offset, offset + size));
        out.set(sealed, length);
        length += sealed.length;
        offset += size;
      }
      return out.subarray(0, length);
    }),
  };
}

/**
 * Runs the plan. Resolves when every patient and series is done; a series or patient that fails
 * is reported and the others go on. Rejects only on abort.
 */
export async function runUpload(
  plan: readonly PlanPatient[],
  run: UploadRun,
  deps: RunDeps,
  events: RunEvents,
  signal: AbortSignal,
): Promise<{ failed: number }> {
  const { project, siteId, index, host } = deps;
  const { api } = project.session;
  const projectId = project.id;
  const batchAssets = deps.batchAssets ?? BATCH_ASSETS;
  const uidKey = await importUidKey(deps.uidSecret);
  const path = { params: { path: { project_id: projectId } }, signal };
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

  /** Runs a write; after `stale-epoch`, re-reads the keys and runs it again (it re-seals). */
  async function write(operation: () => Promise<unknown>): Promise<void> {
    try {
      await withRetry(operation, { signal });
    } catch (error) {
      if (!isSlug(error, "stale-epoch")) throw error;
      await project.refreshKeys();
      await withRetry(operation, { signal });
    }
  }

  /** Rewrites a series' metadata at `revision`; after `stale-revision`, on top of the stored one. */
  async function rewriteSeries(id: string, studyId: string, meta: SeriesMeta, revision: number) {
    const params = { params: { path: { project_id: projectId, series_id: id } }, signal };
    const patch = async (next: number) =>
      unwrap(
        await api.PATCH("/v1/projects/{project_id}/series/{series_id}", {
          ...params,
          body: { encMeta: project.sealMeta(id, defined(meta), studyId, next) },
        }),
      );
    await write(async () => {
      try {
        return await patch(revision);
      } catch (error) {
        if (!isSlug(error, "stale-revision")) throw error;
        const stored = unwrap(
          await api.GET("/v1/projects/{project_id}/series/{series_id}", params),
        );
        return patch(stored.encMeta.revision + 1);
      }
    });
  }

  // --- Patients and studies -----------------------------------------------------------------

  const patientWrites = new Map<string, Promise<{ id: string; dateShift: number }>>();

  function patientOnce(patient: PlanPatient) {
    let promise = patientWrites.get(patient.key);
    if (!promise) {
      promise = (async () => {
        const key = `patient:${patient.key}`;
        const id = patientIdOf(patient, run, index);
        if (!run.written.has(key) && !index.byPseudonym(patient.pseudonym)) {
          await write(async () => {
            const meta: PatientMeta = { kind: "patient", pseudonym: patient.pseudonym, form: {} };
            return unwrap(
              await api.POST("/v1/projects/{project_id}/patients", {
                ...path,
                body: {
                  id,
                  siteId,
                  encMeta: project.sealMeta(id, meta, null),
                  ...(deps.folderId && { folderId: deps.folderId }),
                },
              }),
            );
          });
        }
        run.written.add(key);
        return { id, dateShift: await patientDateShift(uidKey, id) };
      })();
      promise.catch(() => patientWrites.delete(patient.key));
      patientWrites.set(patient.key, promise);
    }
    return promise;
  }

  const studyWrites = new Map<string, Promise<string>>();

  /** Ordinals continue after the patient's existing studies, in plan order. */
  function ordinalOf(patient: PlanPatient, study: PlanStudy, patientId: string): number {
    let last = 0;
    for (const known of index.studiesOf(patientId)) last = Math.max(last, known.ordinal);
    return last + 1 + patient.studies.indexOf(study);
  }

  function studyOnce(
    patient: PlanPatient,
    study: PlanStudy,
    patientId: string,
    meta: () => Promise<StudyMeta>,
  ): Promise<string> {
    const key = `study:${patient.key}/${study.key}`;
    let promise = studyWrites.get(key);
    if (!promise) {
      promise = (async () => {
        const id = run.id(key);
        if (run.written.has(key)) return id;
        const studyMeta = defined(await meta());
        await write(async () =>
          unwrap(
            await api.POST("/v1/projects/{project_id}/studies", {
              ...path,
              body: {
                id,
                patientId,
                ordinal: ordinalOf(patient, study, patientId),
                encMeta: project.sealMeta(id, studyMeta, patientId),
              },
            }),
          ),
        );
        run.written.add(key);
        return id;
      })();
      promise.catch(() => studyWrites.delete(key));
      studyWrites.set(key, promise);
    }
    return promise;
  }

  // --- Series -------------------------------------------------------------------------------

  async function uploadSeries(patient: PlanPatient, study: PlanStudy, series: PlanSeries) {
    const { scanned } = series;
    const total = scanned.assets.length;
    const keyOf = (i: number) => {
      const identity = run.identities.get(`${series.key}@${i}`);
      return identity === undefined ? undefined : `${series.key}#${identity}`;
    };
    const isComplete = (i: number) => {
      const key = keyOf(i);
      return key !== undefined && run.complete.has(key);
    };
    const completeCount = () => scanned.assets.filter((_, i) => isComplete(i)).length;
    const prefix = `${series.key}#`;
    if (run.finished.has(series.key)) {
      // Finished by an earlier run: stored, unless the folder now holds files it did not store.
      const stored = [...run.complete].filter((key) => key.startsWith(prefix)).length;
      if (stored >= total) {
        events.series?.(series, "stored", total);
        return;
      }
      run.finished.delete(series.key);
      run.written.delete(`geometry:${series.key}`);
    }
    const entry = deps.entries.get(series.modality);
    if (!entry) throw new Error(`no modality entry ${series.modality}`);
    const owner = await patientOnce(patient);
    const context: IngestContext = {
      entry,
      uidKey: deps.uidSecret,
      dateShiftDays: owner.dateShift,
      pseudonym: patient.pseudonym,
    };
    // Assets an earlier run uploaded: DICOM instances are known by their remapped UIDs without
    // de-identifying them again; other files once prepared, by their bytes' hash.
    if (
      !run.identified.has(series.key) &&
      [...run.complete, ...run.assetIds.keys()].some((key) => key.startsWith(prefix))
    ) {
      const uids = await host.identify(series, context);
      uids.forEach((uid, i) => {
        if (uid) run.identities.set(`${series.key}@${i}`, `uid:${uid}`);
      });
      run.identified.add(series.key);
    }
    const seriesKey = `series:${series.key}`;
    if (!run.written.has(seriesKey)) await adoptStored(series, owner.id, context);
    const described = namedAfterFile(
      await host.describe(series, context),
      series.scanned.label,
      deps.nameSeries === true,
    );
    const seriesId = run.id(seriesKey);
    const adopted = run.adopted.has(series.key);
    const studyId =
      (adopted && index.series.get(seriesId)?.studyId) ||
      (await studyOnce(patient, study, owner.id, async () => ({
        kind: "study",
        ...described.study,
        timepoint: study.timepoint,
      })));
    if (!run.written.has(seriesKey)) {
      const meta: SeriesMeta = defined({ ...described.meta, sequence: series.sequence });
      await write(async () =>
        unwrap(
          await api.POST("/v1/projects/{project_id}/series", {
            ...path,
            body: {
              id: seriesId,
              studyId,
              modality: series.modality,
              plugin: series.plugin,
              encMeta: project.sealMeta(seriesId, meta, studyId),
              deidReceipt: { ...described.receipt },
              ...(scanned.assets.length > 0 && { expectedAssets: scanned.assets.length }),
            },
          }),
        ),
      );
      run.written.add(seriesKey);
    }

    /** The SHA-256 of what each asset sealed here holds, while someone wants to know. */
    const digests = new Map<string, string>();
    const recordOf = (asset: string, sha256: string): FileRecord => ({
      patient: patient.pseudonym,
      ...(described.meta.description !== undefined && { series: described.meta.description }),
      ...(series.sequence !== undefined && { sequence: series.sequence }),
      file: scanned.label,
      sha256,
      asset,
    });
    const next = () => scanned.assets.findIndex((_, i) => !isComplete(i));
    let resealed = 0;
    let sentAny = false;
    while (next() !== -1) {
      let batch = run.batches.get(series.key);
      if (!batch) {
        const indices: number[] = [];
        const keys: string[] = [];
        const sources: Source[] = [];
        let bytes = 0;
        for (let i = next(); i < total && indices.length < batchAssets; i++) {
          if (isComplete(i)) continue;
          if (bytes >= BATCH_BYTES) break;
          const prepared = await host.prepare(series, i, context);
          signal.throwIfAborted();
          const identity = await assetIdentity(prepared.bytes, prepared.meta);
          run.identities.set(`${series.key}@${i}`, identity);
          const key = `${series.key}#${identity}`;
          // Stored by an earlier run, or a byte-identical file of this series (in this batch or
          // an earlier one): stored once, and the series expects one fewer (below).
          if (run.complete.has(key) || keys.includes(key)) continue;
          bytes += prepared.bytes.byteLength;
          const plaintext = new Uint8Array(prepared.bytes);
          const layout = await fileGeometry(prepared.bytes, prepared.meta);
          const source = await sealSource(project, { seriesId }, plaintext, prepared.meta);
          if (events.stored) digests.set(source.slot.id, await sha256Hex(plaintext));
          run.assetMetas.set(key, { id: source.slot.id, meta: prepared.meta, ...layout });
          run.assetIds.set(key, source.slot.id);
          sources.push(source);
          indices.push(i);
          keys.push(key);
        }
        batch = { indices, keys, sources };
        run.batches.set(series.key, batch);
      }
      if (batch.sources.length > 0) {
        // The kept state knows the batch's IDs before the server does.
        await deps.save();
        const keyById = new Map(
          batch.sources.map((source, i) => [source.slot.id, batch.keys[i] ?? ""]),
        );
        try {
          await transferAssets(transferApi, batch.sources, {
            signal,
            parts: run.parts,
            onComplete: (id) => {
              const key = keyById.get(id);
              if (key) run.complete.add(key);
              const sha256 = digests.get(id);
              if (sha256) events.stored?.(recordOf(id, sha256));
            },
          });
        } catch (error) {
          if (!isSlug(error, "stale-epoch") || ++resealed > 2) throw error;
          // Sealed under an epoch that rotated: drop the batch and seal it again, new IDs and all.
          await project.refreshKeys();
          await Promise.all(batch.sources.map((source) => dropPending(source.slot.id)));
          for (const key of batch.keys) {
            run.assetIds.delete(key);
            run.assetMetas.delete(key);
          }
          run.batches.delete(series.key);
          continue;
        }
        for (const key of batch.keys) run.complete.add(key);
        sentAny = true;
      }
      run.batches.delete(series.key);
      await deps.save();
      events.progress?.(series, completeCount(), total);
    }

    // The series' canonical geometry, from every asset's metadata (specs/geometry/volume-v1.md).
    const geometryKey = `geometry:${series.key}`;
    if (!run.written.has(geometryKey)) {
      // Metadata an earlier run did not keep: the files are read again; their bytes are stored.
      for (let i = 0; i < total; i++) {
        const key = keyOf(i);
        const id = key === undefined ? undefined : run.assetIds.get(key);
        if (key === undefined || !id || run.assetMetas.has(key)) continue;
        const prepared = await host.prepare(series, i, context);
        signal.throwIfAborted();
        const layout = await fileGeometry(prepared.bytes, prepared.meta);
        run.assetMetas.set(key, { id, meta: prepared.meta, ...layout });
      }
      // Byte-identical files are one asset: its metadata once.
      const firsts = firstOfIdentity(scanned.assets.map((_, i) => keyOf(i)));
      const metas = scanned.assets.flatMap((_, i) => {
        const key = keyOf(i);
        const meta = key === undefined || !firsts[i] ? undefined : run.assetMetas.get(key);
        return meta ? [meta] : [];
      });
      if (adopted) await writeAdoptedLayout(seriesId, metas);
      else {
        const layout = seriesLayout(metas);
        if (layout.geometry || layout.volumes) {
          const meta: SeriesMeta = defined({
            ...described.meta,
            sequence: series.sequence,
            ...layout,
          });
          // The series was created at revision 0 (by this run, or by its earlier attempt); one
          // that gained files since an earlier run finished is rewritten over the stored one.
          await rewriteSeries(seriesId, studyId, meta, 1);
        }
      }
      run.written.add(geometryKey);
    }
    // Byte-identical files were stored once: the series this run created expects as many
    // assets as it holds distinct files, or it would stay marked incomplete.
    const expectedKey = `expected:${series.key}`;
    const distinct = firstOfIdentity(scanned.assets.map((_, i) => keyOf(i))).filter(Boolean).length;
    if (!adopted && distinct < total && !run.written.has(expectedKey)) {
      await write(async () =>
        unwrap(
          await api.PATCH("/v1/projects/{project_id}/series/{series_id}", {
            params: { path: { project_id: projectId, series_id: seriesId } },
            body: { expectedAssets: distinct },
            signal,
          }),
        ),
      );
      run.written.add(expectedKey);
    }
    const thumbnailKey = `thumbnail:${series.key}`;
    if (!run.written.has(thumbnailKey)) {
      await uploadThumbnail(series, seriesId);
      run.written.add(thumbnailKey);
    }
    run.finished.add(series.key);
    run.uploaded.set(series.key, { patientId: owner.id, studyId, seriesId });
    await deps.save();
    // A series adopted whole gained nothing.
    events.series?.(series, adopted && !sentAny ? "stored" : "done", total);
  }

  /**
   * A re-upload without this run's kept state (from another machine, after `--restart`, or by an
   * older version of this command): when an existing series of the patient, of the same
   * modality entry and plugin, holds some of the DICOM instances of `series` (by remapped SOP
   * Instance UID, read from its assets' decrypted metadata), `series` goes into it: its instances
   * already stored count as uploaded, and only the others are sent. Other formats have no
   * identity in their metadata, so they make new series.
   */
  async function adoptStored(
    series: PlanSeries,
    patientId: string,
    context: IngestContext,
  ): Promise<void> {
    const { scanned } = series;
    if (!deps.storedAssets || scanned.format !== "dicom") return;
    const candidates = index
      .studiesOf(patientId)
      .flatMap((study) => index.seriesOf(study.id))
      .filter(
        (row) =>
          row.modality === series.modality &&
          row.plugin === series.plugin &&
          row.assetCount > 0 &&
          !run.owns(row.id),
      );
    if (candidates.length === 0) return;
    if (!run.identified.has(series.key)) {
      const uids = await host.identify(series, context);
      uids.forEach((uid, i) => {
        if (uid) run.identities.set(`${series.key}@${i}`, `uid:${uid}`);
      });
      run.identified.add(series.key);
    }
    const wanted = new Set(
      scanned.assets.flatMap((_, i) => run.identities.get(`${series.key}@${i}`) ?? []),
    );
    if (wanted.size === 0) return;
    for (const candidate of candidates) {
      const stored = await deps.storedAssets(candidate.id);
      signal.throwIfAborted();
      const held = stored.flatMap((asset) => {
        const uid = asset.meta.dicom?.sopInstanceUid;
        return uid && wanted.has(`uid:${uid}`) ? [{ key: `${series.key}#uid:${uid}`, asset }] : [];
      });
      if (held.length === 0) continue;
      run.adopt(series.key, candidate.id);
      // The series keeps its thumbnail.
      run.written.add(`thumbnail:${series.key}`);
      for (const { key, asset } of held) {
        run.complete.add(key);
        run.assetIds.set(key, asset.id);
        run.assetMetas.set(key, asset);
      }
      await deps.save();
      return;
    }
  }

  /**
   * The geometry and volumes of a series this run adopted, from all its DICOM instances (those
   * it held before and those uploaded now), written over its metadata when they changed.
   */
  async function writeAdoptedLayout(
    seriesId: string,
    uploaded: readonly SealedMeta[],
  ): Promise<void> {
    const existing = index.series.get(seriesId);
    if (!existing || !deps.storedAssets) return;
    const all = new Map<string, SealedMeta>();
    for (const asset of await deps.storedAssets(seriesId)) {
      if (asset.meta.format === "dicom") all.set(asset.id, asset);
    }
    for (const asset of uploaded) all.set(asset.id, asset);
    const layout = seriesLayout([...all.values()]);
    const before = { geometry: existing.meta.geometry, volumes: existing.meta.volumes };
    if (JSON.stringify(before) === JSON.stringify({ ...before, ...layout })) return;
    const meta: SeriesMeta = defined({ ...existing.meta, ...layout });
    await rewriteSeries(seriesId, existing.studyId, meta, existing.revision + 1);
  }

  /**
   * The series' thumbnail where the ingest previews its pixels without a browser
   * (uncompressed DICOM; pictures need the browser's decoders and get none here). A thumbnail
   * that fails is left out, never failing the upload.
   */
  async function uploadThumbnail(series: PlanSeries, seriesId: string): Promise<void> {
    const total = series.scanned.assets.length;
    if (!series.scanned.pixels || total === 0) return;
    let source: Source;
    try {
      const preview = await host.preview(series, Math.floor(total / 2));
      const thumbnail = thumbnailOf(preview);
      const png = await encodePng(thumbnail);
      source = await sealSource(
        project,
        { seriesId },
        png,
        {
          kind: "asset",
          format: "thumbnail",
          mediaType: "image/png",
          image: { width: thumbnail.width, height: thumbnail.height },
        },
        "thumbnail",
      );
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw error;
      return;
    }
    try {
      await transferAssets(transferApi, [source], { signal });
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw error;
    }
  }

  async function storedComplete(id: string): Promise<boolean> {
    try {
      const asset = await withRetry(
        async () =>
          unwrap(
            await api.GET("/v1/projects/{project_id}/assets/{asset_id}", {
              params: { path: { project_id: projectId, asset_id: id } },
              signal,
            }),
          ),
        { signal },
      );
      return asset.state === "complete" && !asset.deletedAt;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return false;
      throw error;
    }
  }

  async function dropPending(id: string): Promise<void> {
    try {
      await withRetry(
        async () =>
          unwrap(
            await api.DELETE("/v1/projects/{project_id}/assets/{asset_id}", {
              params: { path: { project_id: projectId, asset_id: id } },
              signal,
            }),
          ),
        { signal },
      );
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
  }

  // Rows an earlier run wrote and someone deleted since are written again.
  run.forgetMissing(index);

  // Assets of batches that were in flight when an earlier run stopped: complete on the server,
  // they count as uploaded; otherwise they are tombstoned and go again under new IDs.
  for (const [key, id] of [...run.pending]) {
    if (await storedComplete(id)) run.complete.add(key);
    else {
      await dropPending(id);
      run.assetIds.delete(key);
      run.assetMetas.delete(key);
    }
    run.pending.delete(key);
  }

  // Every row's ID is kept before the first one is written, so a later run finds them again.
  for (const patient of plan) {
    patientIdOf(patient, run, index);
    for (const study of patient.studies) {
      run.id(`study:${patient.key}/${study.key}`);
      for (const series of study.series) run.id(`series:${series.key}`);
    }
  }
  await deps.save();

  const tasks: (() => Promise<void>)[] = [];
  for (const patient of plan) {
    for (const study of patient.studies) {
      for (const series of study.series) {
        tasks.push(async () => {
          try {
            await uploadSeries(patient, study, series);
          } catch (error) {
            if (isAbort(error) || signal.aborted) throw error;
            failed++;
            events.series?.(series, "failed", error);
          }
        });
      }
    }
  }
  let nextTask = 0;
  await Promise.all(
    Array.from({ length: SERIES_AT_ONCE }, async () => {
      while (nextTask < tasks.length) {
        const task = tasks[nextTask++];
        await task?.();
      }
    }),
  );

  // --- Completion flags (spec §4, §11) ------------------------------------------------------

  for (const patient of plan) {
    const all = patient.studies.flatMap((study) => study.series);
    if (all.length === 0 || !all.every(({ key }) => run.finished.has(key))) continue;
    try {
      const id = patientIdOf(patient, run, index);
      const shapes: StudyShape[] = [
        ...index.studiesOf(id).map((study) => ({
          timepoint: study.meta.timepoint,
          series: index
            .seriesOf(study.id)
            .map(({ modality, meta }) => ({ modality, sequence: meta.sequence })),
        })),
        ...patient.studies.map((study) => ({ timepoint: study.timepoint, series: study.series })),
      ];
      const current = run.completion.get(id) ?? index.patients.get(id)?.completion ?? {};
      const flags = completionFlags(deps.structure, current, shapes);
      if (!flags || JSON.stringify(flags) === JSON.stringify(current)) continue;
      await withRetry(
        async () =>
          unwrap(
            await api.PATCH("/v1/projects/{project_id}/patients/{patient_id}", {
              params: { path: { project_id: projectId, patient_id: id } },
              body: { completion: flags },
              signal,
            }),
          ),
        { signal },
      );
      run.completion.set(id, flags);
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw error;
      failed++;
      events.patientFailed?.(patient, error);
    }
  }
  await deps.save();
  return { failed };
}
