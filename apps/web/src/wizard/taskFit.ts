/**
 * Where a task of a given annotation type fits among a manifest's modality entries, as the
 * setup wizard's tasks step and the Processors page (a processor's missing task) both decide it.
 */
import type { TaskLevel } from "@yggdrasil/plugin-api";
import { registry } from "../plugins.ts";
import { fixVideoMaskLevel } from "./normalize.ts";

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

/**
 * Masks of videos lie on single frames of the video asset: a labelmap task on a video
 * entry is asset-level (the server refuses the series level, `video-mask-level`).
 */
export function videoMaskLevel(
  entries: readonly EntryRef[],
  task: { level: TaskLevel; readonly type: string; readonly modality?: string | undefined },
): void {
  fixVideoMaskLevel(registry, entries, task);
}
