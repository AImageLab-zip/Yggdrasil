/**
 * Research options of a task (manifest 1.38.0, spec §6), as the workspace applies them:
 *
 * - **Randomised AI help** (`randomAssist`): on a seeded share of a task's items its interactive
 *   tools (smart segment) are offered, and withheld on the others unless the task keeps them
 *   (`tools` `kept`, `withholdsTools`); the server hides processors' annotations of the task on
 *   those (`ygg_api.annotations.research`, the same hash).
 * - **Known answers** (`knownAnswers`): an admin's annotation of the task, unless the admin is one
 *   of its assignees, is a known answer (`row.reference`), which annotators never see.
 * - **Self-rated confidence** (`confidenceOf`): a task of its own, an ordinal scale shown with the
 *   task it rates; statistics leave it out of the agreement between annotators.
 * - **Hidden repeat items** (`repeat`): the server's queue brings a seeded share of a task's items
 *   back to each reader who submitted their reading of it, as a second, independent reading
 *   (`row.reading` 2, `ygg_api.annotations.research`). The workspace then shows that target's
 *   repeated tasks alone, with the confidence tasks rating them (`withRatings`), and none of the
 *   first readings (`inReading`); everywhere else second
 *   readings stay off screen, and statistics compare them with the readers' first readings.
 */
import type { Manifest, Task } from "@yggdrasil/specs";
import type { OpenedAnnotation, Target } from "./api.ts";
import type { RepeatReading } from "./tasks.ts";

const SPAN = 1n << 64n;
const NO_AREAS: ReadonlySet<string> = new Set();

/**
 * Whether AI help with `task` is offered on `targetId` (always, unless it is randomised): the
 * first 8 bytes of SHA-256(`assist|{project}|{task}|{seed}|{target}`), as a big-endian integer,
 * are below `percent` per cent of 2^64.
 */
export async function assistOffered(
  projectId: string,
  task: Pick<Task, "id" | "randomAssist">,
  targetId: string,
): Promise<boolean> {
  const options = task.randomAssist;
  if (!options) return true;
  const text = `assist|${projectId}|${task.id}|${options.seed ?? 0}|${targetId}`;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  let head = 0n;
  for (const byte of digest.subarray(0, 8)) head = (head << 8n) | BigInt(byte);
  return head < (BigInt(options.percent) * SPAN) / 100n;
}

/**
 * Whether a randomised task withholds its interactive tools on the items without AI help (the
 * default); with `tools` `kept` (manifest 1.53.0) only processors' annotations are withheld there,
 * which the server does.
 */
export const withholdsTools = (task: Pick<Task, "randomAssist">): boolean =>
  task.randomAssist !== undefined && task.randomAssist.tools !== "kept";

/** The tasks of `manifest` whose AI help is randomised. */
export function randomisedTasks(manifest: Manifest | undefined): Task[] {
  return (manifest?.tasks ?? []).filter((task) => task.randomAssist !== undefined);
}

/** Whether `task` asks the readers' confidence in another task's answer. */
export const isConfidenceTask = (task: Pick<Task, "confidenceOf">): boolean =>
  task.confidenceOf !== undefined;

/** Whether `row` is a reader's second reading of a hidden repeat item. */
export const isSecondReading = (row: { readonly reading?: number }): boolean => row.reading === 2;

/**
 * A second reading with the confidence tasks rating its tasks (`confidenceOf`): the rating is
 * asked again with the answer, as a second reading of its own.
 */
export function withRatings(
  manifest: Pick<Manifest, "tasks"> | undefined,
  repeat: RepeatReading,
): RepeatReading {
  const ratings = (manifest?.tasks ?? []).filter(
    (task) =>
      task.confidenceOf !== undefined &&
      repeat.tasks.includes(task.confidenceOf) &&
      !repeat.tasks.includes(task.id),
  );
  return ratings.length === 0
    ? repeat
    : { ...repeat, tasks: [...repeat.tasks, ...ratings.map((task) => task.id)] };
}

/**
 * Whether the session slot `info` belongs on screen: outside a second reading, the first
 * readings' slots; in one (`repeat`), its own slots alone, those of its tasks and target and the
 * region answers on its shapes and masks. A page keeps the slots of every item it opened, so
 * the viewers' shapes and masks are filtered as the task panel's sections are.
 */
export function slotInReading(
  info: { readonly taskId: string; readonly target: Target; readonly reading?: 2 },
  repeat: RepeatReading | undefined,
): boolean {
  if (!repeat) return info.reading !== 2;
  return (
    info.reading === 2 &&
    (info.target.kind === "annotation" ||
      (info.target.id === repeat.target && repeat.tasks.includes(info.taskId)))
  );
}

/**
 * The annotations the workspace shows: outside a second reading, every one but the second
 * readings; in one (`repeat`), the reader's own second readings of its tasks and target, and
 * processors' annotations, so that neither their first reading nor the others' show. The area to
 * annotate (the shapes of `areas`' tasks) is no reading: it shows in both.
 */
export function inReading(
  rows: readonly OpenedAnnotation[],
  repeat: RepeatReading | undefined,
  userId: string,
  areas: ReadonlySet<string> = NO_AREAS,
): OpenedAnnotation[] {
  if (!repeat) return rows.filter(({ row }) => !isSecondReading(row));
  return rows.filter(({ row }) => {
    const actor = row.provenance.actor;
    if (actor.kind !== "user") return true;
    if (areas.has(row.task.split("@")[0] ?? "")) return !isSecondReading(row);
    return (
      isSecondReading(row) &&
      actor.id === userId &&
      // Region answers on its shapes and masks are second readings too.
      (row.target.kind === "annotation" ||
        (row.target.id === repeat.target && repeat.tasks.includes(row.task.split("@")[0] ?? "")))
    );
  });
}
