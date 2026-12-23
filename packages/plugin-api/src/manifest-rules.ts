/**
 * Manifest rule 3, plugin IDs (specs/README.md, "Rules beyond JSON Schema"), for clients: it
 * needs the plugins, which `@yggdrasil/specs` does not know. `manifestRuleProblems` there checks
 * the other client rules. Problems carry the server's pointers and codes; the shared fixtures
 * `specs/fixtures/manifest-rules/3-*.json` hold for both.
 */
import type { Manifest, ModalityDescriptor } from "@yggdrasil/specs";
import type { PluginRegistry } from "./registry.ts";
import { annotatableLevels, areaLevels } from "./task-levels.ts";

export interface PluginRuleProblem {
  /** JSON pointer into the manifest. */
  readonly pointer: string;
  /**
   * `plugin-id`: an ID the descriptor lacks; `unknown-plugin`: a `ygg` ref with no built-in;
   * `video-mask-level` (since 1.72.0 in clients, the server's check since 1.12.0): a mask task on
   * a video entry at the series level, where masks lie on single frames of the asset;
   * `task-level` (since 1.75.0): any other task at a level nobody can annotate it at
   * (`annotatableLevels`), such as a mask of a series of 2D images, or a box of a patient;
   * `area-unsupported` (since 1.77.0): a task limited to an area (`within`) where no viewer shows
   * one (`areaLevels`): a volume, a video, a whole series of 2D images.
   */
  readonly code:
    | "plugin-id"
    | "unknown-plugin"
    | "video-mask-level"
    | "task-level"
    | "area-unsupported";
  /** English detail for logs; UIs map `code` to their own text. */
  readonly detail: string;
}

/** The reserved namespace of built-in plugins: the registry must know every ref in it. */
const BUILTIN = "ygg.";
/** The coordinate space of videos (and other timed series). */
const TIMED_SPACE = "media-time";

const pointer = (path: readonly (string | number)[]): string =>
  path.map((part) => `/${String(part).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");

/**
 * Rule 3 for a schema-valid `manifest`: a modality entry's formats, de-identification profile and
 * options, layout and hanging protocol come from its descriptor; series-, asset- and region-level
 * tasks use types their modality's descriptor lists, and every task is at a level it can be
 * annotated at (`task-level`; a mask of a video at the series level: `video-mask-level`), as the
 * server checks them. Plugins and types outside the `ygg` namespace are left to their authors.
 *
 * `previous` is the project's latest published version (1.5.0): a task or clinical form field it
 * already had with the same ID and type keeps a built-in type withdrawn since
 * (`keepsWithdrawnType`); a new one is refused (`unknown-plugin`).
 */
export function pluginRuleProblems(
  manifest: Manifest,
  registry: PluginRegistry,
  previous?: Manifest,
): PluginRuleProblem[] {
  const problems: PluginRuleProblem[] = [];
  const add = (path: (string | number)[], code: PluginRuleProblem["code"], detail: string) =>
    problems.push({ pointer: pointer(path), code, detail });

  const byEntry = new Map<string, ModalityDescriptor>();
  for (const [index, entry] of manifest.modalities.entries()) {
    const path = ["modalities", index];
    if (!entry.plugin.startsWith(BUILTIN)) continue;
    const descriptor = registry.modality(entry.plugin)?.descriptor;
    if (!descriptor) {
      add([...path, "plugin"], "unknown-plugin", `No built-in plugin ${entry.plugin}.`);
      continue;
    }
    if (!byEntry.has(entry.id)) byEntry.set(entry.id, descriptor);
    const pick = (where: (string | number)[], value: string, choices: readonly string[]) => {
      if (!choices.includes(value)) {
        add([...path, ...where], "plugin-id", `${entry.plugin} has no ${where[0]} ${value}.`);
      }
    };
    const formats = descriptor.formats.map((format) => format.id);
    for (const [i, format] of (entry.formats ?? []).entries())
      pick(["formats", i], format, formats);
    if (entry.deid) {
      pick(["deid", "profile"], entry.deid.profile, descriptor.deid?.profiles ?? []);
      for (const [i, option] of (entry.deid.options ?? []).entries()) {
        pick(["deid", "options", i], option, descriptor.deid?.options ?? []);
      }
    }
    if (entry.layout !== undefined) pick(["layout"], entry.layout, descriptor.layouts ?? []);
    if (entry.hangingProtocol !== undefined) {
      pick(["hangingProtocol"], entry.hangingProtocol, descriptor.hangingProtocols ?? []);
    }
  }

  const builtin = (path: (string | number)[], type: string, kept: boolean): boolean => {
    if (!type.startsWith(BUILTIN)) return false;
    if (registry.annotationType(type)) return true;
    if (!kept) add(path, "unknown-plugin", `No built-in annotation type ${type}.`);
    return false;
  };
  const tasks = new Map(manifest.tasks.map((task) => [task.id, task]));
  for (const [index, task] of manifest.tasks.entries()) {
    const path = ["tasks", index, "type"];
    if (!builtin(path, task.type, keepsWithdrawnType("tasks", task, previous))) continue;
    // Patient- and study-level tasks fit every modality.
    const entry =
      task.level === "region"
        ? tasks.get(task.regionOf ?? "")?.modality
        : task.level === "series" || task.level === "asset"
          ? task.modality
          : undefined;
    const descriptor = entry === undefined ? undefined : byEntry.get(entry);
    if (descriptor && !descriptor.annotationTypes.includes(task.type)) {
      add(path, "plugin-id", `${descriptor.id} viewers cannot use ${task.type}.`);
      continue;
    }
    if (task.within !== undefined && !areaLevels(descriptor).includes(task.level)) {
      add(
        ["tasks", index, "within"],
        "area-unsupported",
        "Only tasks on 2D images (at the asset level) and slides can be limited to an area.",
      );
    }
    const type = registry.annotationType(task.type);
    const levels = type ? annotatableLevels(type, descriptor) : [];
    if (levels.includes(task.level)) continue;
    const level = ["tasks", index, "level"];
    if (type?.levels.includes(task.level) && descriptor?.coordinateSpaces.includes(TIMED_SPACE)) {
      // Masks of videos lie on one frame of the video asset.
      add(
        level,
        "video-mask-level",
        "Masks of videos are painted on their frames: use the asset level.",
      );
    } else {
      add(
        level,
        "task-level",
        `${task.type} cannot be annotated at the ${task.level} level here: use ${levels.join(" or ")}.`,
      );
    }
  }
  // Form fields fit every modality.
  for (const [index, field] of (manifest.structure?.clinicalForm ?? []).entries()) {
    const kept = keepsWithdrawnType("form", field, previous);
    builtin(["structure", "clinicalForm", index, "type"], field.type, kept);
  }
  return problems;
}

/**
 * Whether the `previous` published version already had `item` (a task, or a clinical form field)
 * with the same ID and type: then the item may keep a built-in type withdrawn since (1.5.0).
 * Such an item is grandfathered: its annotations stay as stored, and no new one is added.
 */
export function keepsWithdrawnType(
  list: "tasks" | "form",
  item: { readonly id: string; readonly type: string },
  previous: Manifest | undefined,
): boolean {
  const items: readonly { id: string; type: string }[] =
    (list === "tasks" ? previous?.tasks : previous?.structure?.clinicalForm) ?? [];
  return items.some((old) => old.id === item.id && old.type === item.type);
}
