/**
 * Region-level answers (spec §6): tasks whose `regionOf` names a geometry or labelmap task
 * annotate the reader's shapes and masks. Their slots target the parent annotation
 * (`{kind: "annotation", id}`); a parent's required region tasks count toward its section's
 * completion, and a shape still missing one is marked in the shape list and the viewer.
 */
import type { AnswerLookup, ConditionValue, PluginRegistry } from "@yggdrasil/plugin-api";
import type { Manifest, Task } from "@yggdrasil/specs";
import {
  type FieldContext,
  isInvalid,
  type ResolvedField,
  resolveFields,
} from "../fields/check.ts";
import { type SlotState, slotKey } from "./session.ts";
import type { RegionParent } from "./tasks.ts";

/**
 * The reader's shapes and saved masks among `slots` that region tasks could annotate: shapes once
 * drawn (their annotation ID is fixed when they are), masks once on the server (a mask's ID is only
 * settled by its first save).
 */
export function regionParents(
  slots: ReadonlyMap<string, SlotState>,
  isMask: (taskId: string) => boolean = () => false,
): RegionParent[] {
  const parents: RegionParent[] = [];
  for (const [key, state] of slots) {
    const { info } = state;
    if (info.target.kind === "annotation" || state.value === undefined) continue;
    const shape = info.shape !== undefined;
    const mask = !shape && isMask(info.taskId) && state.server?.id === state.id;
    if (shape || mask) {
      parents.push({
        key,
        taskId: info.taskId,
        id: state.id,
        targetId: info.target.id,
        targetKind: info.target.kind,
        ...(info.reading === 2 && { reading: 2 as const }),
      });
    }
  }
  return parents;
}

/**
 * Whether the panel renders a region task as a field: drawing a shape or a mask on a shape is not
 * offered (a region-level geometry or labelmap task is left out).
 */
export function isRegionField(task: Task, registry: PluginRegistry): boolean {
  const type = registry.annotationType(task.type);
  return type !== undefined && !type.shape && !holdsFiles(type);
}

/**
 * Whether a type's answer is a file (a mask, attached files) rather than a value a form control
 * holds. Not every type that references assets: a free-text answer may list its dictation
 * recordings and is still typed in a field.
 */
export function holdsFiles(type: { readonly id: string; readonly labelmap?: unknown }): boolean {
  return type.labelmap !== undefined || type.id.startsWith("ygg.attachment.");
}

/** The reader's current answers in `slots`, for show-if conditions on any target. */
export function slotAnswers(
  manifest: Manifest | undefined,
  registry: PluginRegistry,
  slots: ReadonlyMap<string, SlotState>,
): AnswerLookup {
  const types = new Map(
    (manifest?.tasks ?? []).map((task) => [task.id, registry.annotationType(task.type)]),
  );
  return (id, target): ConditionValue | undefined => {
    const type = types.get(id);
    const value = slots.get(slotKey(id, target.id))?.value;
    if (!type?.conditionValue || value === undefined) return undefined;
    const body = type.body.validate(value);
    return body.ok ? type.conditionValue(body.value) : undefined;
  };
}

/** What region answers' show-if needs of their parent: its ID and the target it lies on. */
export type RegionOf = Pick<RegionParent, "id" | "targetId" | "targetKind">;

/**
 * The region answers' context: the open item's path, down to the parent annotation. A parent on
 * an image puts that image in the path, so an asset-level condition reads the shape's own image,
 * not the one the panel shows.
 */
export const regionContext = (context: FieldContext, parent: RegionOf): FieldContext => ({
  ...context,
  path: {
    ...context.path,
    ...(parent.targetKind === "asset" && { asset: parent.targetId }),
    annotation: parent.id,
  },
});

/** The region tasks of `parent`, resolved against its answers (shown, required, problems). */
export function regionFields(
  tasks: readonly Task[],
  slots: ReadonlyMap<string, SlotState>,
  parent: RegionOf,
  registry: PluginRegistry,
  context: FieldContext,
): ResolvedField[] {
  const values = Object.fromEntries(
    tasks.map((task) => [task.id, slots.get(slotKey(task.id, parent.id))?.value]),
  );
  return resolveFields(tasks, values, registry, regionContext(context, parent));
}

/** A shown region task a parent still needs before its section can be submitted. */
export interface MissingRegion {
  readonly parent: RegionParent;
  readonly task: Task;
  /** It is answered, but not validly (required or not); else it is required and unanswered. */
  readonly invalid: boolean;
}

/**
 * The region tasks, shown, of each of `parents` that are required and unanswered or answered
 * invalidly; `tasksOf` gives the region tasks (rendered as fields) of a geometry or labelmap task.
 */
export function missingRegions(
  tasksOf: (taskId: string) => readonly Task[],
  registry: PluginRegistry,
  slots: ReadonlyMap<string, SlotState>,
  parents: readonly RegionParent[],
  context: FieldContext,
): MissingRegion[] {
  return parents.flatMap((parent) => {
    const tasks = tasksOf(parent.taskId);
    if (tasks.length === 0) return [];
    return regionFields(tasks, slots, parent, registry, context).flatMap(({ field, problem }) =>
      problem && problem.code !== "config"
        ? [{ parent, task: field as Task, invalid: isInvalid(problem) }]
        : [],
    );
  });
}
