/**
 * What a job reads, as the triggering client works it out to grant exactly those keys
 * (architecture §12; the server's definition is `ygg_api.processors.inputs.collect`, which
 * refuses grants that miss an input or add another object). For each target at the descriptor's
 * level: the target, its live studies and series (series of the descriptor's modalities only),
 * those series' complete source assets, and the annotations the descriptor asks for (its
 * statuses, `accepted` by default; of the task the manifest entry binds the input to, contracts
 * 1.34.0, or any task of the type when unbound) at their current revision with the derived
 * assets they reference.
 *
 * Verified scope (review finding M3): the listings come from the server, whose parent
 * columns are plaintext it could rewrite, so nothing is granted on its word. Each candidate is
 * opened in the worker against the parent it was found under (`enc_meta` is bound to its parent,
 * YGG1 1.1 §4.1), so the chain from every granted object up to the job's target is the one its
 * writers sealed; an annotation's payload is opened against its target (and, for a processor's,
 * its signature checked) and the target's chain verified the same way; a derived asset is granted
 * only when the verified payload that references it names it. IDs are the reader's, never the
 * server's (review finding G2-M1, `data/verify.ts`): a single-row answer for another ID than the
 * one asked is refused, and a member's derived asset opens against its series, which must lie
 * inside the target. Candidates that fail are left out and reported (`JobScope.leftOut`); the
 * server then refuses the job if it wanted them.
 *
 * The descriptor is the one the admin signed (`verifiedDescriptor`), never the server's copy, and
 * a target must be at its level, a series of its modalities (review finding R1-M4:
 * `target-refused` otherwise). A processor's derived asset (`sealed`) is granted only once its
 * output signature verifies (R1-L7, `checkOutputs`; the crypto worker refuses to grant any other).
 * An annotation's `type` column must be the type the verified manifest gives its task (R1-L8);
 * its status, a series' modality and an asset's role and state are the server's word within the
 * target (threat-model limit 19).
 */
import type { ManifestProcessor, ProcessorDescriptor } from "@yggdrasil/specs";
import { encryptedPayload, taskIdOf } from "../annotate/api.ts";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { fromBase64, keyWorker } from "../crypto/keys.ts";
import type { KeyService, ObjectKeyRef, RowKind } from "../crypto/service.ts";
import { checkOutputs, type HeaderOf } from "../data/assets.ts";
import { writtenByOf } from "../data/derived.ts";
import {
  fetchRow,
  PARENT_KIND,
  parentColumn,
  type RowsOf,
  SubstitutedRow,
} from "../data/verify.ts";
import type { TaskTypes } from "../projects/published.ts";
import {
  type AnnotationInput,
  annotationInputs,
  inputStatuses,
  inputTasks,
  ProcessorTrustError,
} from "./descriptor.ts";

export type TargetKind = "patient" | "study" | "series";

export interface JobTarget {
  readonly kind: TargetKind;
  readonly id: string;
}

/** The kinds of objects a job reads. */
export type InputKind = RowKind | "annotation";

/** A candidate that was not granted, and why: a YGG1 or worker error code, or `outside-target`. */
export interface LeftOut {
  readonly kind: InputKind;
  readonly id: string;
  readonly reason: string;
}

/** What a job will receive: the keys to grant, counted by kind, and what was left out. */
export interface JobScope {
  readonly inputs: readonly ObjectKeyRef[];
  readonly counts: Readonly<Record<InputKind, number>>;
  readonly leftOut: readonly LeftOut[];
}

/** The worker operations the scope needs (the crypto worker, or a test's). */
export type ScopeWorker = Pick<KeyService, "openRows" | "openAnnotations" | "verifyOutputs">;

/** What a scope is checked against besides the rows. */
export interface ScopeOptions {
  /** Task types from the verified manifest (`verifiedTaskTypes`). */
  readonly types: TaskTypes;
  readonly worker?: ScopeWorker;
  /** Reads a container's header (the asset loader by default). */
  readonly headerOf?: HeaderOf;
  /** The processor's entry in the verified manifest, whose input bindings choose the tasks. */
  readonly entry?: Pick<ManifestProcessor, "inputs"> | undefined;
}

type Stored = { epoch: number; keyMode: "derived" | "sealed"; sealedKey?: string | null };

function refOf(id: string, stored: Stored): ObjectKeyRef {
  return {
    id,
    epoch: stored.epoch,
    keyMode: stored.keyMode,
    ...(stored.sealedKey && { sealedKey: fromBase64(stored.sealedKey) }),
  };
}

/** A required annotation the targets lack (the server's `missing-annotation`). */
export class MissingAnnotation extends Error {
  readonly type: string;
  /** The task the input is bound to (contracts 1.34.0), if any. */
  readonly task: string | undefined;
  /** The statuses that count (`submitted` by default). */
  readonly statuses: readonly string[];
  /** The targets that lack it. */
  readonly targets: readonly JobTarget[];
  constructor(
    type: string,
    task?: string,
    statuses: readonly string[] = ["submitted"],
    targets: readonly JobTarget[] = [],
  ) {
    super(
      `a target has no ${type} annotation${task ? ` of task ${task}` : ""} the processor needs`,
    );
    this.type = type;
    this.task = task;
    this.statuses = statuses;
    this.targets = targets;
  }
}

/** Whether annotation `row` meets `requirement`, of `task` when the input is bound to one. */
export function meets(
  row: { readonly type: string; readonly status: string; readonly task: string },
  requirement: AnnotationInput,
  task: string | undefined,
): boolean {
  const statuses = inputStatuses(requirement);
  return (
    row.type === requirement.type &&
    statuses.includes(row.status) &&
    (task === undefined || taskIdOf(row.task) === task)
  );
}

const PAGE = 1000;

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

type Row = {
  id: string;
  encMeta: Stored & { enc: string; revision: number };
  deletedAt?: string | null;
};

/** Row `id` of `kind` (the one asked for: `fetchRow`) and the parent its column names. */
async function rowOf(projectId: string, kind: RowKind, id: string) {
  const row = await fetchRow(projectId, kind, id);
  return { row: row as Row, parentId: parentColumn(kind, row) };
}

async function studiesOf(projectId: string, patientId: string) {
  return live(
    await pages((cursor) =>
      api
        .GET("/v1/projects/{project_id}/studies", {
          params: { path: { project_id: projectId }, query: { patientId, cursor, limit: PAGE } },
        })
        .then(unwrap),
    ),
  );
}

async function seriesOf(projectId: string, studyId: string) {
  return live(
    await pages((cursor) =>
      api
        .GET("/v1/projects/{project_id}/series", {
          params: { path: { project_id: projectId }, query: { studyId, cursor, limit: PAGE } },
        })
        .then(unwrap),
    ),
  );
}

async function assetsOf(projectId: string, seriesId: string) {
  return live(
    await pages((cursor) =>
      api
        .GET("/v1/projects/{project_id}/assets", {
          params: { path: { project_id: projectId }, query: { seriesId, cursor, limit: PAGE } },
        })
        .then(unwrap),
    ),
  ).filter((asset) => asset.state === "complete" && asset.role === "source");
}

async function annotationsIn(projectId: string, target: JobTarget, patientId: string) {
  const query =
    target.kind === "series"
      ? { seriesId: target.id }
      : { patientId: target.kind === "patient" ? target.id : patientId };
  return live(
    await pages((cursor) =>
      api
        .GET("/v1/projects/{project_id}/annotations", {
          params: { path: { project_id: projectId }, query: { ...query, cursor, limit: PAGE } },
        })
        .then(unwrap),
    ),
  );
}

/** Whether `value` holds the string `id` anywhere (a payload naming an asset it references). */
function names(value: unknown, id: string): boolean {
  if (value === id) return true;
  if (Array.isArray(value)) return value.some((item) => names(item, id));
  if (value && typeof value === "object") return Object.values(value).some((v) => names(v, id));
  return false;
}

/**
 * The scope of a job of `descriptor` on `targets`: every object it reads, each verified to lie
 * inside its target, with what was left out.
 */
export async function jobInputs(
  projectId: string,
  descriptor: ProcessorDescriptor,
  targets: readonly JobTarget[],
  { types, worker = keyWorker(), headerOf, entry }: ScopeOptions,
): Promise<JobScope> {
  const modalities = new Set(descriptor.inputs.modalities);
  for (const job of targets) {
    if (job.kind !== descriptor.inputs.level) {
      throw new ProcessorTrustError(
        "target-refused",
        `the processor takes ${descriptor.inputs.level} targets, not a ${job.kind}`,
      );
    }
  }
  if (descriptor.interaction?.mode === "transcribe") {
    // A transcription session hears the reader's voice and reads nothing of the project:
    // no keys are granted, as the server requires.
    return {
      inputs: [],
      counts: { patient: 0, study: 0, series: 0, asset: 0, annotation: 0 },
      leftOut: [],
    };
  }
  const wantedInputs = annotationInputs(descriptor);
  const bound = inputTasks(descriptor, entry);
  const refs = new Map<string, { kind: InputKind; ref: ObjectKeyRef }>();
  const leftOut: LeftOut[] = [];
  /** Targets without an annotation they must have, by the first such input. */
  const lacking = new Map<number, JobTarget[]>();
  const add = (kind: InputKind, id: string, stored: Stored) =>
    refs.set(id, { kind, ref: refOf(id, stored) });

  /** Opens `rows` of `kind` bound to `parentId`; returns those that verify. */
  async function verified<T extends Row>(
    kind: RowKind,
    parentId: string | null,
    rows: readonly T[],
  ): Promise<T[]> {
    if (rows.length === 0) return [];
    const opened = await worker.openRows(
      projectId,
      kind,
      rows.map((row) => ({
        id: row.id,
        parentId,
        encMeta: row.encMeta,
        writtenBy: writtenByOf(row),
      })),
    );
    return rows.filter((row, i) => {
      const result = opened[i];
      if (result && "meta" in result) return true;
      leftOut.push({ kind, id: row.id, reason: result && "error" in result ? result.error : "?" });
      return false;
    });
  }

  /**
   * Adds derived asset `assetId`, which a verified payload names (review finding G2-M1): the row
   * asked for, never the one the server answers with, and a member's only when its `enc_meta`
   * opens against its series and that series lies inside the target. A processor's (sealed, no
   * metadata) is bound by the signed payload that names it. Returns why it was left out, or null.
   */
  async function derivedAsset(
    assetId: string,
    inside: (kind: RowKind, id: string) => Promise<boolean>,
    writer?: string,
  ): Promise<string | null> {
    let asset: RowsOf["asset"];
    try {
      asset = await fetchRow(projectId, "asset", assetId);
    } catch (error) {
      if (error instanceof SubstitutedRow) return error.code;
      throw error;
    }
    if (asset.state !== "complete" || asset.deletedAt) return null;
    if (asset.encMeta.keyMode === "derived") {
      // `verified` reports a row that does not open.
      // Filed under its series, or (an attachment) its study or patient.
      const parent = parentColumn("asset", asset);
      if (parent === null) return null;
      const parentKind = asset.seriesId !== null ? "series" : asset.studyId ? "study" : "patient";
      if ((await verified("asset", parent, [asset])).length === 0) return null;
      if (!(await inside(parentKind, parent))) return "outside-target";
    } else {
      // A processor's: its output signature over this sealed key and its header (R1-L7).
      const refused = await checkOutputs(projectId, [asset], worker, headerOf, writer);
      const reason = refused.get(assetId);
      if (reason) return reason;
    }
    add("asset", assetId, asset.encMeta);
    return null;
  }

  for (const job of targets) {
    let looked: Awaited<ReturnType<typeof rowOf>>;
    try {
      looked = await rowOf(projectId, job.kind, job.id);
    } catch (error) {
      if (!(error instanceof SubstitutedRow)) throw error;
      leftOut.push({ kind: job.kind, id: job.id, reason: error.code });
      continue;
    }
    // Opened against its own ID and the parent its column names: a row that opens there was
    // sealed there, so the parent (used below to list the patient's annotations) is verified.
    const { row, parentId } = looked;
    // A series target of another modality than the signed descriptor's (R1-M4); the modality is
    // the server's column, as in the listings below.
    const plugin = (row as { plugin?: string }).plugin;
    if (job.kind === "series" && (plugin === undefined || !modalities.has(plugin))) {
      throw new ProcessorTrustError(
        "target-refused",
        `the processor does not take series of ${plugin ?? "no"} modality`,
      );
    }
    const [target] = await verified(job.kind, parentId, [row]);
    if (!target) continue;
    add(job.kind, target.id, target.encMeta);
    /** The verified objects of this target, and the chain each verified one walks up. */
    const inside = new Map<string, boolean>([[job.id, true]]);
    let series: Row[] = [];
    if (job.kind === "series") series = [target];
    else {
      const studies =
        job.kind === "study"
          ? [target]
          : await verified("study", job.id, await studiesOf(projectId, job.id));
      for (const study of studies) {
        inside.set(study.id, true);
        if (job.kind === "patient") add("study", study.id, study.encMeta);
        const listed = (await seriesOf(projectId, study.id)).filter((s) =>
          modalities.has(s.plugin),
        );
        series.push(...(await verified("series", study.id, listed)));
      }
    }
    for (const one of series) {
      inside.set(one.id, true);
      if (job.kind !== "series") add("series", one.id, one.encMeta);
      for (const asset of await verified("asset", one.id, await assetsOf(projectId, one.id))) {
        inside.set(asset.id, true);
        add("asset", asset.id, asset.encMeta);
      }
    }
    if (wantedInputs.length === 0) continue;

    /** Whether an annotation's target lies in this job's target: its chain up, verified. */
    const within = async (kind: RowKind, id: string): Promise<boolean> => {
      const known = inside.get(id);
      if (known !== undefined) return known;
      let result = false;
      const parentKind = PARENT_KIND[kind];
      if (parentKind) {
        try {
          const { row: listed, parentId: parent } = await rowOf(projectId, kind, id);
          const [ok] = parent ? await verified(kind, parent, [listed]) : [];
          result = ok !== undefined && parent !== null && (await within(parentKind, parent));
        } catch {
          result = false;
        }
      }
      inside.set(id, result);
      return result;
    };

    const patientId =
      job.kind === "study" ? (parentId ?? job.id) : job.kind === "patient" ? job.id : job.id;
    const listed = await annotationsIn(projectId, job, patientId);
    const candidates = listed.filter((a) => {
      const wanted = wantedInputs.some((r, i) => meets(a, r, bound[i]));
      // The type column must be the one the verified manifest gives the task its payload is
      // bound to (R1-L8): the server cannot pass another task's annotations off as this type.
      if (wanted && types.get(taskIdOf(a.task)) !== a.type) {
        leftOut.push({ kind: "annotation", id: a.id, reason: "type-mismatch" });
        return false;
      }
      return wanted;
    });
    const opened =
      candidates.length > 0
        ? await worker.openAnnotations(projectId, candidates.map(encryptedPayload))
        : [];
    const accepted: { row: Schemas["AnnotationOut"]; payload: unknown; signer?: string }[] = [];
    for (const [i, annotation] of candidates.entries()) {
      const result = opened[i];
      if (!result || "error" in result) {
        const reason = result && "error" in result ? result.error : "?";
        leftOut.push({ kind: "annotation", id: annotation.id, reason });
      } else if (result.authorship && !result.authorship.verified) {
        // A member's revision its writer did not sign (YGG1 1.7 §6.5): not
        // granted, as exports leave it out, and the processor would refuse it.
        leftOut.push({ kind: "annotation", id: annotation.id, reason: "author-unverified" });
      } else if (
        annotation.target.kind !== "annotation" &&
        (await within(annotation.target.kind, annotation.target.id))
      ) {
        accepted.push({
          row: annotation,
          payload: result.payload,
          ...(result.signer !== undefined && { signer: result.signer }),
        });
      } else {
        leftOut.push({ kind: "annotation", id: annotation.id, reason: "outside-target" });
      }
    }
    const lacks = wantedInputs.findIndex(
      (r, i) => !r.optional && !accepted.some(({ row }) => meets(row, r, bound[i])),
    );
    if (lacks >= 0) {
      lacking.set(lacks, [...(lacking.get(lacks) ?? []), job]);
      continue;
    }
    for (const [i, requirement] of wantedInputs.entries()) {
      const found = accepted.filter(({ row }) => meets(row, requirement, bound[i]));
      for (const { row: annotation, payload, signer } of found) {
        add("annotation", annotation.id, annotation.payload);
        for (const assetId of annotation.assets) {
          // Only an asset the verified payload itself names: the list is a plaintext column.
          if (!names(payload, assetId)) {
            leftOut.push({ kind: "asset", id: assetId, reason: "outside-target" });
            continue;
          }
          const reason = await derivedAsset(assetId, within, signer);
          if (reason) leftOut.push({ kind: "asset", id: assetId, reason });
        }
      }
    }
  }
  const [first] = lacking;
  if (first) {
    const [i, without] = first;
    const input = wantedInputs[i] as AnnotationInput;
    throw new MissingAnnotation(input.type, bound[i], inputStatuses(input), without);
  }
  const counts: Record<InputKind, number> = {
    patient: 0,
    study: 0,
    series: 0,
    asset: 0,
    annotation: 0,
  };
  for (const { kind } of refs.values()) counts[kind]++;
  return { inputs: [...refs.values()].map(({ ref }) => ref), counts, leftOut };
}
