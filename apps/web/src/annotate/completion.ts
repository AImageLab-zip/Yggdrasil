/**
 * When a drawn task is done (spec §6, "Submission mode"). A mask is complete once each label its
 * task needs holds at least one voxel: the config's `requiredLabels` (`ygg.segmentation.labelmap`
 * 1.51.0), or, absent, every label of the task. Auto submission submits a complete mask and keeps
 * an incomplete one a draft, and the task switcher ticks the task. A geometry task is done once
 * each of its labels has a live shape; its shapes are submitted one by one, each when drawn.
 */
import type { Task } from "@yggdrasil/specs";
import type { LabelmapTask } from "./labelmaps.ts";
import { labelOf, type ShapeTask } from "./shapes.ts";

interface Labelled {
  readonly task: Task;
  readonly labels: readonly { readonly id: string }[];
}

/** The label IDs a task's annotations need for it to be done: `requiredLabels`, else every label. */
export function neededLabels({ task, labels }: Labelled): readonly string[] {
  const listed = (task.config as { requiredLabels?: unknown } | undefined)?.requiredLabels;
  return Array.isArray(listed) && listed.every((id) => typeof id === "string")
    ? listed
    : labels.map(({ id }) => id);
}

/** Whether an empty mask answers the task ("nothing found"): its config needs no label. */
export const emptyAnswers = (entry: Labelled): boolean => neededLabels(entry).length === 0;

/** The labels a mask body holds a voxel of (a segment without a count: an older writer's, does). */
const heldLabels = (entry: LabelmapTask, body: unknown): string[] =>
  body === undefined || body === null
    ? []
    : entry.type.labelmap
        .segments(body as never)
        .filter(({ voxels }) => voxels === undefined || voxels > 0)
        .map(({ label }) => label);

/** Whether a mask body holds anything. */
export const holdsMask = (entry: LabelmapTask, body: unknown): boolean =>
  heldLabels(entry, body).length > 0;

/** Whether a mask body is an answer: one that holds something, or an empty one where that counts. */
export const answersMask = (entry: LabelmapTask, body: unknown): boolean =>
  body !== undefined && body !== null && (holdsMask(entry, body) || emptyAnswers(entry));

/**
 * Whether saved mask bodies (one mask, or a video's frames' masks together) hold every label
 * their task needs. A segment without a voxel count (older writers, processors) counts as painted;
 * one counted empty does not. Nothing saved is never complete, even when no label is needed.
 */
export function masksComplete(entry: LabelmapTask, bodies: readonly unknown[]): boolean {
  const saved = bodies.filter((body) => body !== undefined && body !== null);
  if (saved.length === 0) return false;
  const painted = new Set(saved.flatMap((body) => heldLabels(entry, body)));
  return neededLabels(entry).every((id) => painted.has(id));
}

/** Whether a saved mask body is complete (`masksComplete`). */
export function maskComplete(entry: LabelmapTask, body: unknown): boolean {
  return masksComplete(entry, [body]);
}

/**
 * Whether a geometry task's live shapes (slot values) cover every label it needs: at least one
 * shape, and one per needed label.
 */
export function shapesDone(entry: ShapeTask, values: readonly unknown[]): boolean {
  if (values.length === 0) return false;
  const drawn = new Set(values.map((value) => labelOf(entry, value)));
  return neededLabels(entry).every((id) => drawn.has(id));
}
