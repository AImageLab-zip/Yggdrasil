/**
 * What a draft changes in the published manifest (spec §11, edits after publishing): modality
 * entries and tasks added, removed or changed, and inside each task the options, levels and labels
 * of its config (any config list of items with an `id`). Other members (settings, structure,
 * processors, guides) are reported as a whole. Both texts are compared as members read them, with
 * encrypted names opened.
 */
import type { Name } from "@yggdrasil/specs";
import { parseManifest, stable } from "./canonical.ts";

export { stable };

export type Change = "added" | "removed" | "changed";

export interface ItemChange {
  readonly id: string;
  /** The item's name: the draft's, or the published one's for a removed item. */
  readonly name: Name | undefined;
  readonly change: Change;
}

export interface TaskChange extends ItemChange {
  /** Options, levels and labels added, removed or changed in the task's config. */
  readonly items: readonly ItemChange[];
}

export interface ManifestDiff {
  readonly modalities: readonly ItemChange[];
  readonly tasks: readonly TaskChange[];
  /** Other top-level members that differ, in schema order. */
  readonly other: readonly string[];
  /** Lists whose kept items changed order. */
  readonly reordered: readonly ("modalities" | "tasks")[];
}

type Holder = Record<string, unknown>;

const OTHER = ["settings", "structure", "processors", "guides"] as const;

const isHolder = (value: unknown): value is Holder =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The items of a list that have a string `id`, by ID (the first of a duplicated ID). */
function byId(list: unknown): Map<string, Holder> {
  const items = new Map<string, Holder>();
  if (!Array.isArray(list)) return items;
  for (const item of list) {
    if (isHolder(item) && typeof item.id === "string" && !items.has(item.id)) {
      items.set(item.id, item);
    }
  }
  return items;
}

/** The items of every config list whose items have IDs: options, ordinal levels, labels. */
export function configItems(config: unknown): Map<string, Holder> {
  const items = new Map<string, Holder>();
  if (!isHolder(config)) return items;
  for (const value of Object.values(config)) {
    for (const [id, item] of byId(value)) if (!items.has(id)) items.set(id, item);
  }
  return items;
}

const nameOf = (item: Holder | undefined): Name | undefined =>
  (item?.name as Name | undefined) ?? undefined;

function compare(
  before: Map<string, Holder>,
  after: Map<string, Holder>,
  changed: (old: Holder, next: Holder) => boolean,
): ItemChange[] {
  const changes: ItemChange[] = [];
  for (const [id, item] of after) {
    const old = before.get(id);
    if (!old) changes.push({ id, name: nameOf(item), change: "added" });
    else if (changed(old, item)) changes.push({ id, name: nameOf(item), change: "changed" });
  }
  for (const [id, item] of before) {
    if (!after.has(id)) changes.push({ id, name: nameOf(item), change: "removed" });
  }
  return changes;
}

/** The changes from the `published` manifest text to the `draft` text. */
export function manifestDiff(published: string, draft: string): ManifestDiff {
  const before = parseManifest(published) ?? {};
  const after = parseManifest(draft) ?? {};
  const differs = (a: unknown, b: unknown) => stable(a) !== stable(b);
  const modalities = compare(byId(before.modalities), byId(after.modalities), differs);
  const oldTasks = byId(before.tasks);
  const tasks = compare(oldTasks, byId(after.tasks), differs).map((change): TaskChange => {
    if (change.change !== "changed") return { ...change, items: [] };
    const old = oldTasks.get(change.id);
    const next = byId(after.tasks).get(change.id);
    return {
      ...change,
      items: compare(configItems(old?.config), configItems(next?.config), differs),
    };
  });
  const other = OTHER.filter((key) => differs(before[key], after[key]));
  const reordered = (["modalities", "tasks"] as const).filter((key) => {
    const old = [...byId(before[key]).keys()];
    const kept = [...byId(after[key]).keys()].filter((id) => old.includes(id));
    return differs(
      old.filter((id) => kept.includes(id)),
      kept,
    );
  });
  return { modalities, tasks, other, reordered };
}

/** One setting the draft changes: its key, and the values before and after (absent: unset). */
export interface SettingChange {
  readonly key: string;
  readonly before: unknown;
  readonly after: unknown;
}

/** The settings (`settings.*`) whose value differs between the two texts, in key order. */
export function settingChanges(published: string, draft: string): SettingChange[] {
  const before = parseManifest(published)?.settings;
  const after = parseManifest(draft)?.settings;
  const old = isHolder(before) ? before : {};
  const next = isHolder(after) ? after : {};
  const keys = [...new Set([...Object.keys(old), ...Object.keys(next)])].sort();
  return keys
    .filter((key) => stable(old[key]) !== stable(next[key]))
    .map((key) => ({ key, before: old[key], after: next[key] }));
}

/** Whether the draft changes anything but its version number. */
export function hasChanges(published: string, draft: string): boolean {
  const before = parseManifest(published) ?? {};
  const after = parseManifest(draft) ?? {};
  const { manifestVersion: _a, ...a } = before;
  const { manifestVersion: _b, ...b } = after;
  return stable(a) !== stable(b);
}
