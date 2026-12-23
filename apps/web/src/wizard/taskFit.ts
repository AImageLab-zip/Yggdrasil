/**
 * Where a task of a given annotation type fits among a manifest's modality entries, as the
 * setup wizard's tasks step and the Processors page (a processor's missing task) both decide it.
 */
import type { TaskLevel } from "@yggdrasil/plugin-api";
import { annotatableLevels } from "@yggdrasil/plugin-api/task-levels";
import { registry } from "../plugins.ts";
import { fixTaskLevel } from "./normalize.ts";

/** A manifest modality entry, as far as task bindings care. */
export interface EntryRef {
  readonly id: string;
  readonly plugin: string;
}

/**
 * Modality entries whose plugin lists the task type, or that a third-party type names
 * (`modalities`); entries of unknown plugins take any type.
 */
export function entriesFor<Entry extends EntryRef>(
  entries: readonly Entry[],
  type: string,
): Entry[] {
  const named = registry.annotationType(type)?.modalities ?? [];
  return entries.filter((entry) => {
    const plugin = registry.modality(entry.plugin);
    return (
      !plugin || plugin.descriptor.annotationTypes.includes(type) || named.includes(entry.plugin)
    );
  });
}

/** Whether a modality entry holds videos (its plugin's selectors include media time). */
export function isVideoEntry(entries: readonly EntryRef[], id: string | undefined): boolean {
  const entry = entries.find((candidate) => candidate.id === id);
  const plugin = entry && registry.modality(entry.plugin);
  return plugin?.descriptor.coordinateSpaces.includes("media-time") ?? false;
}

/** The levels a task of a type can be annotated at on the entry it names, if any. */
export function levelsFor(
  entries: readonly EntryRef[],
  task: { readonly type: string; readonly modality?: string | undefined },
): readonly TaskLevel[] | undefined {
  const type = registry.annotationType(task.type);
  const entry = entries.find((candidate) => candidate.id === task.modality);
  return type && annotatableLevels(type, entry && registry.modality(entry.plugin)?.descriptor);
}

/** Moves a task from the series to the image, or back, where only that can be annotated. */
export function fitLevel(
  entries: readonly EntryRef[],
  task: { level: TaskLevel; readonly type: string; readonly modality?: string | undefined },
): void {
  fixTaskLevel(registry, entries, task);
}
