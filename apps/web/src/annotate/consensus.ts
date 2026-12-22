/**
 * Several readers per item (spec §6): each reader's annotation is their own opinion; a
 * consensus is a derived annotation of its own that names the opinions it combines
 * (`provenance.derivedFrom`) and its rule, never a replacement for them. It is computed here, in
 * the browser, from the decrypted opinions: by the type's `consensus` for answers, by STAPLE or a
 * voxel-wise vote for masks, or picked by an admin (`adjudicator`). Corrections (the task's
 * second stage) are no opinions: they correct them.
 */
import type { QueryClient } from "@tanstack/react-query";
import { writeLabelmap } from "@yggdrasil/cornerstone/labelmap";
import { uuidv7 } from "@yggdrasil/crypto";
import {
  type AnnotationTypePlugin,
  type ConsensusRule,
  isConsensusRule,
  type LabelmapSegmentRef,
  majorityMask,
  stapleMask,
} from "@yggdrasil/plugin-api";
import type { Selector, Task, VolumeGeometry } from "@yggdrasil/specs";
import { LABEL_PALETTE } from "@yggdrasil/ui";
import { Labelmap } from "@yggdrasil/viewer-shell";
import {
  type Annotation,
  createAnnotation,
  isImported,
  type OpenedAnnotation,
  reviseAnnotation,
  taskIdOf,
} from "./api.ts";
import { consensusCurrent } from "./consensusCurrent.ts";
import type { LabelmapIo, LabelmapTask } from "./labelmaps.ts";

/** Statuses of the annotations a consensus combines: a reader's work they are done with. */
const OPINION = new Set<Annotation["status"]>(["submitted", "proposal"]);

/** Who wrote an annotation: a user's ID, or `processor:` and the processor's manifest ID. */
export function readerKey(row: Annotation): string {
  const actor = row.provenance.actor;
  return actor.kind === "user" ? actor.id : `processor:${actor.id}`;
}

/** Whether `row` is a consensus rather than a reader's annotation. */
export function isConsensus(row: Annotation): boolean {
  return row.consensus != null;
}

/**
 * A colour per reader, in the order the annotations first name them (the label palette, from its
 * start), so that the opinions list and the viewers' overlays agree. Consensus annotations are no
 * reader's and get none.
 */
export function readerColours(
  annotations: readonly OpenedAnnotation[],
): ReadonlyMap<string, string> {
  const colours = new Map<string, string>();
  for (const { row } of annotations) {
    if (isConsensus(row)) continue;
    const key = readerKey(row);
    if (!colours.has(key)) {
      colours.set(key, LABEL_PALETTE[colours.size % LABEL_PALETTE.length] as string);
    }
  }
  return colours;
}

/** The rule a task's consensus follows: the manifest's, else the type's, else an admin's pick. */
export function ruleOf(task: Task, type: AnnotationTypePlugin | undefined): ConsensusRule {
  if (task.consensus) return task.consensus;
  return isConsensusRule(type?.aggregation) ? type.aggregation : "adjudicator";
}

/** The opinions on `targetId` of task `taskId` a consensus may combine, oldest first. */
export function opinionsOf(
  annotations: readonly OpenedAnnotation[],
  taskId: string,
  targetId: string,
  /** A video frame, for masks of video frames: opinions of that frame only. */
  frame?: number,
): OpenedAnnotation[] {
  return annotations.filter(
    ({ row, body }) =>
      row.deletedAt === null &&
      (row.frame ?? undefined) === frame &&
      !isConsensus(row) &&
      !row.correction &&
      !row.reference &&
      // A dataset's imported answer is no reader's opinion.
      !isImported(row) &&
      // A second reading of a hidden repeat item is no opinion.
      row.reading !== 2 &&
      row.target.id === targetId &&
      taskIdOf(row.task) === taskId &&
      OPINION.has(row.status) &&
      body !== undefined,
  );
}

/** How far readers' answers to one task agree: the most common answer's share. */
export interface Agreement {
  /** Readers who gave the most common answer (one, when no answer is shared). */
  readonly agree: number;
  readonly total: number;
  /** The annotations whose answer is not the one most readers gave (all of them on a tie). */
  readonly odd: ReadonlySet<string>;
}

/**
 * The agreement of answers (no masks or shapes: their bodies are no equal-or-not values), by
 * equal bodies; undefined for fewer than two.
 */
export function agreementOf(
  opinions: readonly { readonly row: { readonly id: string }; readonly body?: unknown }[],
): Agreement | undefined {
  const answered = opinions.filter(({ body }) => body !== undefined);
  if (answered.length < 2) return undefined;
  const groups = new Map<string, string[]>();
  for (const { row, body } of answered) {
    const key = JSON.stringify(body);
    groups.set(key, [...(groups.get(key) ?? []), row.id]);
  }
  const sizes = [...groups.values()].map((ids) => ids.length);
  const agree = Math.max(...sizes);
  const top = [...groups.values()].filter((ids) => ids.length === agree);
  const kept = top.length === 1 ? new Set(top[0]) : new Set<string>();
  const odd = new Set(answered.map(({ row }) => row.id).filter((id) => !kept.has(id)));
  return { agree: top.length === 1 ? agree : 1, total: answered.length, odd };
}

/** The live consensus of task `taskId` on `targetId`, if any. */
export function consensusOf(
  annotations: readonly OpenedAnnotation[],
  taskId: string,
  targetId: string,
  frame?: number,
): OpenedAnnotation | undefined {
  return annotations.find(
    ({ row }) =>
      row.deletedAt === null &&
      (row.frame ?? undefined) === frame &&
      isConsensus(row) &&
      row.target.id === targetId &&
      taskIdOf(row.task) === taskId,
  );
}

/** The opinions a consensus names, in order. */
export function inputsOf(consensus: OpenedAnnotation): readonly string[] {
  return consensus.row.provenance.derivedFrom ?? [];
}

/** Whether `consensus` still holds for `opinions` as they are now (`consensusCurrent`). */
export function upToDate(
  consensus: OpenedAnnotation,
  opinions: readonly OpenedAnnotation[],
): boolean {
  return consensusCurrent(
    consensus.row,
    opinions.map(({ row }) => row),
  );
}

/** The consensus of answers by `rule`, through the type's `consensus`; undefined when none. */
export function answerConsensus(
  type: AnnotationTypePlugin | undefined,
  task: Task,
  rule: ConsensusRule,
  opinions: readonly OpenedAnnotation[],
): object | undefined {
  if (!type?.consensus || opinions.length === 0) return undefined;
  const config = type.config.validate(task.config ?? {});
  if (!config.ok) return undefined;
  const result = type.consensus(
    opinions.map(({ body }) => body as never),
    rule,
    config.value as never,
  );
  return result === undefined ? undefined : (result as object);
}

/**
 * The consensus of masks by `rule` (`staple`, else a voxel-wise majority vote), on the target's
 * geometry: each opinion's segments are first mapped to the task's label values, so readers who
 * numbered their labels differently still agree. Returns the NIfTI plaintext and the segments it
 * holds.
 */
export async function maskConsensus(
  io: Pick<LabelmapIo, "read" | "parse">,
  entry: LabelmapTask,
  geometry: VolumeGeometry,
  rule: ConsensusRule,
  opinions: readonly OpenedAnnotation[],
): Promise<{ plaintext: Uint8Array<ArrayBuffer>; segments: LabelmapSegmentRef[] }> {
  const tool = entry.type.labelmap;
  const masks: Labelmap["voxels"][] = [];
  for (const opinion of opinions) {
    const body = opinion.body as never;
    const data = await io.parse(await io.read(tool.mask(body)), geometry);
    const values = new Map<number, number>();
    for (const { value, label } of tool.segments(body)) {
      const index = entry.labels.findIndex(({ id }) => id === label);
      if (index >= 0) values.set(value, index + 1);
    }
    masks.push(new Labelmap(geometry, data.voxels).mapped(values, entry.labels.length).voxels);
  }
  const labels = entry.labels.map((_, index) => index + 1);
  const combined = rule === "staple" ? stapleMask(masks, labels) : majorityMask(masks);
  const voxels =
    entry.labels.length <= 0xff ? Uint8Array.from(combined) : new Uint16Array(combined);
  const labelmap = new Labelmap(geometry, voxels);
  const segments = [...labelmap.counts()].flatMap(([value, voxels]) => {
    const label = entry.labels[value - 1];
    return label ? [{ value, label: label.id, voxels }] : [];
  });
  return { plaintext: await writeLabelmap(labelmap), segments };
}

export interface RecordConsensus {
  readonly projectId: string;
  /** `task@manifestVersion` of the current manifest. */
  readonly task: string;
  readonly type: string;
  readonly target: Annotation["target"];
  readonly rule: ConsensusRule;
  readonly body: object;
  readonly selector?: Selector;
  readonly inputs: readonly string[];
  /** Derived assets the body references (a mask). */
  readonly assets?: readonly string[];
  /** The consensus there already, which gets a new revision. */
  readonly existing?: OpenedAnnotation;
  /** The video frame of a consensus of a frame's masks. */
  readonly frame?: number;
}

/**
 * Writes a consensus, submitted: a new annotation, or a new revision of the one there. A pick
 * (`adjudicator`) is the admin's own act; a rule's result is computed.
 */
export async function recordConsensus(
  queryClient: QueryClient,
  input: RecordConsensus,
): Promise<OpenedAnnotation> {
  const payload = {
    body: input.body as Record<string, unknown>,
    ...(input.selector && { selector: input.selector }),
  };
  const common = {
    task: input.task,
    target: input.target,
    payload,
    status: "submitted" as const,
    assets: input.assets,
    derivedFrom: input.inputs,
    method: input.rule === "adjudicator" ? ("manual" as const) : ("automatic" as const),
  };
  if (input.existing) {
    return reviseAnnotation(queryClient, input.projectId, {
      ...common,
      id: input.existing.row.id,
      revision: input.existing.row.revision + 1,
      ...(input.existing.row.consensus && { consensus: input.existing.row.consensus }),
      author: input.existing.row.provenance.actor.id,
    });
  }
  return createAnnotation(queryClient, input.projectId, {
    ...common,
    id: uuidv7(),
    type: input.type,
    consensus: input.rule,
    ...(input.frame !== undefined && { frame: input.frame }),
  });
}
