/**
 * The exact objects an export takes, as the admin's client works them out to grant exactly those
 * keys (spec §14, architecture §18). The browser is the only source of the selection: the server
 * never derives inputs.
 *
 * Verified scope (as for jobs): the chosen patients, studies and series come from the
 * verified index, and each row listed by the server is opened in the worker against the parent the
 * index holds (`enc_meta` is bound to its parent, YGG1 1.1 §4.1) before its key is granted, so a
 * server that rewrote a parent column or added IDs cannot widen an export. A chosen series takes
 * its complete source assets, each opened against the series. Annotations are taken by task,
 * status and label: their payloads are opened in the worker (bound to their target, a
 * processor's signature checked), labels read from the opened body, and an annotation is taken
 * only when its target is one of the verified objects; the derived assets it references only when
 * its verified payload names them, under the ID asked for (review finding G2-M2, `data/verify.ts`)
 * and, for a member's, with its `enc_meta` opened against a verified series of the export; a
 * processor's (`sealed`) only once its output signature verifies (review finding R1-L7,
 * `checkOutputs`; the crypto worker grants no other). An annotation's `type` column must be the
 * type the verified manifest gives its task (R1-L8). What fails is left out and reported. Within
 * the selection, an annotation's status and an asset's role and state are the server's word
 * (threat-model limit 19).
 */
import type { AnnotationPayload } from "@yggdrasil/specs";
import {
  type Annotation,
  type AnnotationStatus,
  encryptedPayload,
  taskIdOf,
} from "../annotate/api.ts";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import { fromBase64, keyWorker } from "../crypto/keys.ts";
import type { KeyService, ObjectKeyRef, RowKind } from "../crypto/service.ts";
import { checkOutputs, type HeaderOf } from "../data/assets.ts";
import { writtenByOf } from "../data/derived.ts";
import { fetchRow, parentColumn, type RowsOf, SubstitutedRow } from "../data/verify.ts";
import type { TaskTypes } from "../projects/published.ts";
import type { Resolved } from "./selection.ts";

/** The kinds of data an export packages; the process log's batches are added on their own. */
export type InputKind = Exclude<Schemas["ExportInputKind"], "annotation-log" | "cover">;

/** A task taken, with the labels taken (`null`: every label, or a task without labels). */
export interface TaskChoice {
  readonly task: string;
  readonly labels: readonly string[] | null;
}

export interface AnnotationChoice {
  readonly tasks: readonly TaskChoice[];
  /** The statuses taken; `null` for every status. */
  readonly statuses: readonly AnnotationStatus[] | null;
  /** Whether archived annotations of the tasks are taken too. */
  readonly archived?: boolean;
  /**
   * Apply the consensus (a snapshot's): where a task and target (and video frame) has a
   * consensus among the annotations taken, the readers' annotations there are left out.
   */
  readonly consensus?: boolean;
}

/** The task, target and frame an annotation answers, as a consensus replaces opinions. */
function placeOf(row: Annotation): string {
  return `${taskIdOf(row.task)}|${row.target.kind}:${row.target.id}|${row.frame ?? ""}`;
}

/**
 * `rows` with the final values applied (spec §6): on each place a consensus among them covers,
 * only the consensus (or, for shapes, the consensus shapes) stays; on a place without one that a
 * correction covers, only its latest correction.
 */
export function applyConsensus(rows: readonly Annotation[]): Annotation[] {
  const decided = new Set(rows.filter((row) => row.consensus).map(placeOf));
  const latest = new Map<string, Annotation>();
  for (const row of rows) {
    if (!row.correction || decided.has(placeOf(row))) continue;
    const held = latest.get(placeOf(row));
    if (!held || held.modified < row.modified) latest.set(placeOf(row), row);
  }
  return rows.filter((row) => {
    const place = placeOf(row);
    if (decided.has(place)) return row.consensus != null;
    const correction = latest.get(place);
    return correction === undefined || correction === row;
  });
}

/** An object to grant: its key reference, kind and, for annotations, the revision. */
export interface ExportInput {
  readonly kind: InputKind;
  readonly ref: ObjectKeyRef;
  readonly revision?: number;
}

export interface LeftOut {
  readonly kind: InputKind;
  readonly id: string;
  /** A YGG1 or worker error code, or `outside-selection`. */
  readonly reason: string;
}

export interface ExportScope {
  readonly inputs: readonly ExportInput[];
  readonly counts: Readonly<Record<InputKind, number>>;
  /** Ciphertext bytes of the assets taken. */
  readonly bytes: number;
  readonly leftOut: readonly LeftOut[];
}

/** The worker operations the scope needs (the crypto worker, or a test's). */
export type ScopeWorker = Pick<KeyService, "openRows" | "openAnnotations" | "verifyOutputs">;

type Stored = { epoch: number; keyMode: "derived" | "sealed"; sealedKey?: string | null };

function refOf(id: string, stored: Stored): ObjectKeyRef {
  return {
    id,
    epoch: stored.epoch,
    keyMode: stored.keyMode,
    ...(stored.sealedKey && { sealedKey: fromBase64(stored.sealedKey) }),
  };
}

const PAGE = 1000;
const OPEN_BATCH = 200;
/** Up to this many chosen rows of a kind are read by ID rather than from the whole listing. */
const BY_ID = 300;
const BY_ID_PARALLEL = 6;

async function pages<T>(
  list: (cursor: string | undefined) => Promise<{ items: T[]; next?: string | null }>,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await list(cursor);
    items.push(...page.items);
    cursor = page.next ?? undefined;
  } while (cursor);
  return items;
}

const live = <T extends { deletedAt?: string | null }>(rows: T[]) =>
  rows.filter((row) => !row.deletedAt);

/** Every string a payload holds under a key named `label`: the labels it uses. */
export function labelsIn(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) for (const item of value) labelsIn(item, into);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "label" && typeof item === "string") into.add(item);
      else labelsIn(item, into);
    }
  }
  return into;
}

/** Whether `value` holds the string `id` anywhere (a payload naming an asset it references). */
function names(value: unknown, id: string): boolean {
  if (value === id) return true;
  if (Array.isArray(value)) return value.some((item) => names(item, id));
  if (value && typeof value === "object") return Object.values(value).some((v) => names(v, id));
  return false;
}

export { taskIdOf };

/**
 * The live annotations of one task, every page, and with `archived` its archived ones:
 * kept, readable and exportable after a manifest edit took what they used.
 */
export async function taskAnnotations(
  projectId: string,
  task: string,
  archived = false,
): Promise<Annotation[]> {
  const list = (query: { task: string; archived?: boolean }) =>
    pages((cursor) =>
      api
        .GET("/v1/projects/{project_id}/annotations", {
          params: { path: { project_id: projectId }, query: { ...query, cursor, limit: 500 } },
        })
        .then(unwrap),
    );
  const rows = live(await list({ task }));
  if (!archived) return rows;
  const kept = (await list({ task, archived: true })).filter((row) => row.archived);
  return [...rows, ...kept];
}

/** An annotation taken, with its opened payload. */
export interface Matched {
  readonly row: Annotation;
  readonly payload: AnnotationPayload;
  /** The processor registration that signed the payload, for a processor's. */
  readonly signer?: string;
}

/**
 * The annotations of the chosen tasks and statuses whose target lies in the chosen patients,
 * studies and series (by the rows' columns; `collectInputs` checks the targets again against
 * verified objects), opened in the worker and filtered by label. Those that do not open, and
 * those whose `type` column is not the one `types` (the verified manifest's) gives their task,
 * are left out.
 */
export async function matchAnnotations(
  projectId: string,
  resolved: Resolved,
  choice: AnnotationChoice,
  types: TaskTypes,
  listed: (task: string) => Promise<Annotation[]>,
  worker: Pick<ScopeWorker, "openAnnotations"> = keyWorker(),
): Promise<{ matched: Matched[]; leftOut: LeftOut[] }> {
  const patients = new Set(resolved.patients.map((p) => p.id));
  const studies = new Set(resolved.studies.map((s) => s.id));
  const series = new Set(resolved.series.map((s) => s.id));
  const statuses = choice.statuses && new Set<string>(choice.statuses);
  const matched: Matched[] = [];
  const leftOut: LeftOut[] = [];
  for (const { task, labels } of choice.tasks) {
    const filtered = (await listed(task)).filter((row) => {
      if (taskIdOf(row.task) !== task) return false;
      if (statuses && !statuses.has(row.status)) return false;
      if (!patients.has(row.patientId)) return false;
      // The payload binds the task ref, not the type column (R1-L8).
      if (types.get(task) !== row.type) {
        leftOut.push({ kind: "annotation", id: row.id, reason: "type-mismatch" });
        return false;
      }
      const { kind, id } = row.target;
      if (kind === "patient") return patients.has(id);
      if (kind === "study") return studies.has(id);
      if (kind === "series") return series.has(id);
      if (kind === "asset") return row.seriesId !== null && series.has(row.seriesId);
      return false;
    });
    const rows = choice.consensus ? applyConsensus(filtered) : filtered;
    const wanted = labels && new Set(labels);
    for (let at = 0; at < rows.length; at += OPEN_BATCH) {
      const batch = rows.slice(at, at + OPEN_BATCH);
      const opened = await worker.openAnnotations(projectId, batch.map(encryptedPayload));
      batch.forEach((row, i) => {
        const result = opened[i];
        if (!result || "error" in result) {
          const reason = result && "error" in result ? result.error : "?";
          leftOut.push({ kind: "annotation", id: row.id, reason });
          return;
        }
        // A member's revision not signed by its writer (YGG1 1.7 §6.5) is not exported.
        if (result.authorship && !result.authorship.verified) {
          leftOut.push({ kind: "annotation", id: row.id, reason: "author-unverified" });
          return;
        }
        if (wanted) {
          const used = labelsIn(result.payload.body);
          if (![...used].some((label) => wanted.has(label))) return;
        }
        matched.push({
          row,
          payload: result.payload,
          ...(result.signer !== undefined && { signer: result.signer }),
        });
      });
    }
  }
  return { matched, leftOut };
}

type Row = {
  id: string;
  encMeta: Stored & { enc: string; revision: number };
  deletedAt?: string | null;
};

/**
 * Every object of the export, each verified, with what was left out. `progress` hears how many
 * rows were looked at, for the page's status line.
 */
export async function collectInputs(
  projectId: string,
  resolved: Resolved,
  choice: AnnotationChoice,
  options: {
    /** Task types from the verified manifest (`verifiedTaskTypes`). */
    readonly types: TaskTypes;
    readonly listed?: (task: string) => Promise<Annotation[]>;
    readonly worker?: ScopeWorker;
    /** Reads a container's header (the asset loader by default). */
    readonly headerOf?: HeaderOf;
    readonly progress?: (done: number) => void;
    /** Only these assets (a snapshot's): source assets and derived ones alike. */
    readonly onlyAssets?: ReadonlySet<string>;
    /** The annotations taken, opened, instead of those `choice` matches (a snapshot's). */
    readonly matched?: () => Promise<{ matched: Matched[]; leftOut: LeftOut[] }>;
  },
): Promise<ExportScope> {
  const worker = options.worker ?? keyWorker();
  const listed =
    options.listed ?? ((task: string) => taskAnnotations(projectId, task, choice.archived));
  const inputs = new Map<string, ExportInput>();
  const leftOut: LeftOut[] = [];
  let bytes = 0;
  let looked = 0;
  const report = (n: number) => {
    looked += n;
    options.progress?.(looked);
  };
  const project_id = projectId;

  /** Opens `rows` of `kind`, each against the parent `parentOf` names; returns those that verify. */
  async function verified<T extends Row>(
    kind: RowKind,
    rows: readonly T[],
    parentOf: (row: T) => string | null,
  ): Promise<T[]> {
    const kept: T[] = [];
    for (let at = 0; at < rows.length; at += OPEN_BATCH) {
      const batch = rows.slice(at, at + OPEN_BATCH);
      const opened = await worker.openRows(
        projectId,
        kind,
        batch.map((row) => ({
          id: row.id,
          parentId: parentOf(row),
          encMeta: row.encMeta,
          writtenBy: writtenByOf(row),
        })),
      );
      batch.forEach((row, i) => {
        const result = opened[i];
        if (result && "meta" in result) kept.push(row);
        else
          leftOut.push({
            kind,
            id: row.id,
            reason: result && "error" in result ? result.error : "?",
          });
      });
      report(batch.length);
    }
    return kept;
  }

  // Patients, studies and series: the rows the server lists for the chosen IDs, each opened
  // against the parent the verified index holds for it.
  const patientIds = new Set(resolved.patients.map((p) => p.id));
  const studyParents = new Map(resolved.studies.map((s) => [s.id, s.patientId]));
  const seriesParents = new Map(resolved.series.map((s) => [s.id, s.studyId]));
  const listAll = async <T extends Row>(
    list: (cursor: string | undefined) => Promise<{ items: T[]; next: string | null }>,
  ) => live(await pages(list));
  /**
   * The chosen rows of `kind`: read one by one when few are chosen (a small selection
   * of a very large project no longer pages through every row), else from the whole listing.
   * A row answered for another ID is left out (`substituted-row`), a missing one skipped.
   */
  const chosen = async <K extends "patient" | "study" | "series">(
    kind: K,
    ids: ReadonlySet<string>,
    all: () => Promise<RowsOf[K][]>,
  ): Promise<RowsOf[K][]> => {
    if (ids.size > BY_ID) return (await all()).filter((row) => ids.has(row.id));
    const rows: RowsOf[K][] = [];
    const queue = [...ids];
    const next = async (): Promise<void> => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        try {
          rows.push(await fetchRow(projectId, kind, id));
        } catch (error) {
          if (error instanceof SubstitutedRow) leftOut.push({ kind, id, reason: error.code });
          else if (!(error instanceof ApiError && error.status === 404)) throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: BY_ID_PARALLEL }, next));
    return live(rows).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  };
  const patients = await chosen("patient", patientIds, () =>
    listAll((cursor) =>
      api
        .GET("/v1/projects/{project_id}/patients", {
          params: { path: { project_id }, query: { cursor, limit: PAGE } },
        })
        .then(unwrap),
    ),
  );
  for (const row of await verified("patient", patients, () => null)) {
    inputs.set(row.id, { kind: "patient", ref: refOf(row.id, row.encMeta) });
  }
  const studies = await chosen("study", new Set(studyParents.keys()), () =>
    listAll((cursor) =>
      api
        .GET("/v1/projects/{project_id}/studies", {
          params: { path: { project_id }, query: { cursor, limit: PAGE } },
        })
        .then(unwrap),
    ),
  );
  for (const row of await verified("study", studies, (r) => studyParents.get(r.id) ?? null)) {
    inputs.set(row.id, { kind: "study", ref: refOf(row.id, row.encMeta) });
  }
  const seriesRows = await chosen("series", new Set(seriesParents.keys()), () =>
    listAll((cursor) =>
      api
        .GET("/v1/projects/{project_id}/series", {
          params: { path: { project_id }, query: { cursor, limit: PAGE } },
        })
        .then(unwrap),
    ),
  );
  const keptSeries = await verified("series", seriesRows, (r) => seriesParents.get(r.id) ?? null);
  const keptSeriesIds = new Set(keptSeries.map((row) => row.id));
  for (const row of keptSeries) {
    inputs.set(row.id, { kind: "series", ref: refOf(row.id, row.encMeta) });
  }

  // Each verified series' complete source assets, opened against it.
  const assetsBySeries = new Set<string>();
  for (const one of keptSeries) {
    const assets = live(
      await pages((cursor) =>
        api
          .GET("/v1/projects/{project_id}/assets", {
            params: { path: { project_id }, query: { seriesId: one.id, cursor, limit: PAGE } },
          })
          .then(unwrap),
      ),
    ).filter(
      (asset) =>
        asset.state === "complete" &&
        asset.role === "source" &&
        (!options.onlyAssets || options.onlyAssets.has(asset.id)),
    );
    for (const asset of await verified("asset", assets, () => one.id)) {
      inputs.set(asset.id, { kind: "asset", ref: refOf(asset.id, asset.encMeta) });
      assetsBySeries.add(asset.id);
      bytes += asset.size ?? 0;
    }
  }

  // Annotations: chosen by task, status and label; targets among the verified objects.
  if (options.matched || choice.tasks.length > 0) {
    const { matched, leftOut: unopened } = options.matched
      ? await options.matched()
      : await matchAnnotations(projectId, resolved, choice, options.types, listed, worker);
    leftOut.push(...unopened);
    for (const { row, payload, signer } of matched) {
      const target = row.target;
      const inside =
        target.kind === "asset" ? assetsBySeries.has(target.id) : inputs.has(target.id);
      if (!inside) {
        leftOut.push({ kind: "annotation", id: row.id, reason: "outside-selection" });
        continue;
      }
      inputs.set(row.id, {
        kind: "annotation",
        ref: refOf(row.id, row.payload),
        revision: row.revision,
      });
      for (const assetId of row.assets) {
        if (inputs.has(assetId)) continue;
        // Only an asset the verified payload itself names: the list is a plaintext column.
        if (!names(payload, assetId) || (options.onlyAssets && !options.onlyAssets.has(assetId))) {
          leftOut.push({ kind: "asset", id: assetId, reason: "outside-selection" });
          continue;
        }
        let asset: RowsOf["asset"];
        try {
          asset = await fetchRow(projectId, "asset", assetId);
        } catch (error) {
          if (!(error instanceof SubstitutedRow)) throw error;
          leftOut.push({ kind: "asset", id: assetId, reason: error.code });
          continue;
        }
        if (asset.state !== "complete" || asset.deletedAt) continue;
        if (asset.encMeta.keyMode === "derived") {
          // A member's: opened against its series, which must be one of the export's, or (an
          // attachment) the study or patient it is filed under, which must be.
          const parent = parentColumn("asset", asset);
          const inside =
            asset.seriesId !== null
              ? keptSeriesIds.has(asset.seriesId)
              : asset.studyId !== null
                ? inputs.get(asset.studyId)?.kind === "study"
                : asset.patientId !== null && inputs.get(asset.patientId)?.kind === "patient";
          if (parent === null || !inside) {
            leftOut.push({ kind: "asset", id: assetId, reason: "outside-selection" });
            continue;
          }
          if ((await verified("asset", [asset], () => parent)).length === 0) continue;
        } else {
          // A processor's (no metadata): named by the verified payload, and its own output
          // signature over this sealed key and its header must verify (R1-L7). A member's
          // relabelled `sealed` has no such signature.
          const reason = (
            await checkOutputs(projectId, [asset], worker, options.headerOf, signer)
          ).get(assetId);
          if (reason) {
            leftOut.push({ kind: "asset", id: assetId, reason });
            continue;
          }
        }
        inputs.set(assetId, { kind: "asset", ref: refOf(assetId, asset.encMeta) });
        bytes += asset.size ?? 0;
      }
      report(1);
    }
  }

  const counts: Record<InputKind, number> = {
    patient: 0,
    study: 0,
    series: 0,
    asset: 0,
    annotation: 0,
  };
  for (const { kind } of inputs.values()) counts[kind]++;
  return { inputs: [...inputs.values()], counts, bytes, leftOut };
}

/** A batch of the process log to grant (contracts 1.37.0): its key is derived from its ID. */
export interface LogInput {
  readonly kind: "annotation-log";
  readonly ref: ObjectKeyRef;
}

/** Every batch of the project's process log, for an export that includes it (spec §12, §14). */
export async function collectProcessLog(projectId: string): Promise<LogInput[]> {
  const found: LogInput[] = [];
  let after: string | undefined;
  for (;;) {
    const page = unwrap(
      await api.GET("/v1/projects/{project_id}/annotation-log", {
        params: { path: { project_id: projectId }, query: { ...(after && { after }) } },
      }),
    );
    for (const batch of page.batches) {
      found.push({
        kind: "annotation-log",
        ref: { id: batch.id, epoch: batch.epoch, keyMode: "derived" },
      });
    }
    if (!page.next) return found;
    after = page.next;
  }
}
