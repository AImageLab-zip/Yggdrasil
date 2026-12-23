/**
 * The area to annotate in a manifest draft (manifest `within`, contracts 1.77.0): which tasks can
 * be limited to a part of the image, which can draw that part, and the task a new area is drawn
 * in. Pure, for the settings editor and the draft operations.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import { areaLevels } from "@yggdrasil/plugin-api/task-levels";
import { nextLabelColor } from "@yggdrasil/ui/palette";
import { freshId, slugOf } from "./ids.ts";
import type { Draft, DraftTask } from "./model.ts";

export const AREA_TYPES = ["ygg.geometry.polygon@1", "ygg.geometry.box@1"] as const;

/** Whether `task` is drawn on the image: only such a task can be limited to an area. */
export const isDrawn = (task: Pick<DraftTask, "type">): boolean =>
  /^ygg\.(geometry|segmentation)\./.test(task.type);

/** Whether the viewers of `task`'s images can show an area (2D images and slides). */
export function takesArea(draft: Draft, task: DraftTask, registry: PluginRegistry): boolean {
  const entry = draft.modalities.find(({ id }) => id === task.modality);
  return (
    isDrawn(task) &&
    areaLevels(entry && registry.modality(entry.plugin)?.descriptor).includes(task.level)
  );
}

/** The tasks of `draft` that `task` limits to the area it draws. */
export const limitedBy = (draft: Draft, task: Pick<DraftTask, "id">): DraftTask[] =>
  draft.tasks.filter(({ within }) => within === task.id);

/** The box and outline tasks that can draw the area of `task` (manifest rule 2). */
export const areaChoices = (draft: Draft, task: DraftTask): DraftTask[] =>
  draft.tasks.filter(
    (other) =>
      other !== task &&
      (AREA_TYPES as readonly string[]).includes(other.type) &&
      other.within === undefined &&
      other.knownAnswers !== true &&
      other.level === task.level &&
      other.modality === task.modality,
  );

/**
 * Adds, before `task`, the task its area is drawn in: required, so that the queue brings each image
 * to who draws it, and for assigned people only (the project's admins, until someone is
 * assigned). Returns it; `task` is limited to it.
 */
export function addAreaTask(
  draft: Draft,
  task: DraftTask,
  { name, label, type = AREA_TYPES[0] }: { name: string; label: string; type?: string },
): DraftTask {
  const labels = task.config?.labels;
  // Another colour than the limited task's own labels.
  const used = Array.isArray(labels)
    ? labels.flatMap(({ color }: { color?: unknown }) => (typeof color === "string" ? [color] : []))
    : [];
  const area: DraftTask = {
    id: freshId(
      slugOf(name) || "area",
      draft.tasks.map(({ id }) => id),
    ),
    name,
    type,
    level: task.level,
    ...(task.modality !== undefined && { modality: task.modality }),
    required: true,
    assignment: "assigned",
    config: { labels: [{ id: slugOf(label) || "area", name: label, color: nextLabelColor(used) }] },
  };
  draft.tasks.splice(draft.tasks.indexOf(task), 0, area);
  task.within = area.id;
  return area;
}
