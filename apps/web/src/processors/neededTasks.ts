/**
 * What a catalog processor lacks before the Processors page can add it (spec §10): the tasks its
 * annotation outputs write into and its required annotations read, and the modality entries
 * these bind to. The page adds them itself when it can, in one flow the admin confirms: it
 * publishes the next manifest version with only those tasks (taken from the settings draft
 * when it already has a fitting one, else made from the descriptor), and puts them into the
 * settings draft too, so that publishing the draft later neither drops them nor reuses the
 * version (architecture, "Pipelines").
 */
import type { QueryClient } from "@tanstack/react-query";
import type { TaskLevel } from "@yggdrasil/plugin-api";
import type { Manifest, ProcessorDescriptor } from "@yggdrasil/specs";
import { LABEL_PALETTE } from "@yggdrasil/ui";
import { registry } from "../plugins.ts";
import type { Project } from "../projects/data.ts";
import { manifestQuery } from "../projects/published.ts";
import { draftQuery, saveDraft } from "../wizard/draft.ts";
import { initialConfig } from "../wizard/items.tsx";
import {
  blocksPublishing,
  checkManifest,
  editManifest,
  parseManifest,
} from "../wizard/manifest.ts";
import { type DraftModality, type DraftTask, freshId, slugOf } from "../wizard/model.ts";
import { publishManifest } from "../wizard/setup.ts";
import { entriesFor, fitLevel } from "../wizard/taskFit.ts";
import { openedManifestQuery } from "../wizard/text.ts";
import { isSeriesOutput, requiredInputs } from "./descriptor.ts";
import { type LabelRef, readable, records } from "./fitting.ts";

export { readable };

/** A task the processor needs, as it would be published. */
export interface NeededTask {
  /** Whether the processor writes its results into it or reads it. */
  readonly role: "output" | "input";
  /** The descriptor's output or input ID (empty for an input without one). */
  readonly binding: string;
  readonly task: DraftTask;
  /** Taken from the settings draft, rather than made from the descriptor. */
  readonly fromDraft: boolean;
}

/** What a processor lacks before it can be added, and whether the page can add it. */
export type Need =
  /** Tasks the page adds (with the draft's modality entries they bind to, if any). */
  | {
      readonly kind: "tasks";
      readonly tasks: readonly NeededTask[];
      readonly modalities: readonly DraftModality[];
    }
  /** No modality entry of these plugins takes what it writes: one must be added in Settings. */
  | { readonly kind: "modality"; readonly plugins: readonly string[] }
  /** A task of this type, which the page cannot configure on its own: added in Settings. */
  | { readonly kind: "type"; readonly type: string };

/** Loose manifest shape (the settings draft may not validate yet). */
interface Loose {
  readonly modalities?: readonly DraftModality[];
  readonly tasks?: readonly DraftTask[];
  readonly structure?: { readonly clinicalForm?: readonly { readonly id: string }[] };
}

/** Levels a job's results may target, from its own level down (spec §10: its target or inside). */
const DEPTH: readonly TaskLevel[] = ["patient", "study", "series", "asset"];

/** `count` distinct colours: the label palette, then golden-angle hues past its end. */
export function labelColors(count: number): string[] {
  const hex = (n: number) =>
    Math.round(n * 255)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  return Array.from({ length: count }, (_, i) => {
    const fixed = LABEL_PALETTE[i];
    if (fixed) return fixed;
    const h = ((i * 137.508) % 360) / 360;
    const s = 0.65;
    const l = i % 2 === 0 ? 0.5 : 0.62;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const channel = (t: number) => {
      const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
      if (u < 1 / 6) return p + (q - p) * 6 * u;
      if (u < 1 / 2) return q;
      if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6;
      return p;
    };
    return `#${hex(channel(h + 1 / 3))}${hex(channel(h))}${hex(channel(h - 1 / 3))}`;
  });
}

/** The labels a task's config lists, named. */
export function plannedLabels(task: DraftTask): LabelRef[] {
  const labels = (task.config as { labels?: { id?: unknown; name?: unknown }[] } | undefined)
    ?.labels;
  return (labels ?? []).flatMap((label) =>
    typeof label.id === "string"
      ? [{ id: label.id, name: typeof label.name === "string" ? label.name : label.id }]
      : [],
  );
}

/**
 * A new task's config: the type's starting config with `labels` in place of its first label,
 * or none when the type has none. Undefined when the type's config needs choices (options,
 * scales, terms) the descriptor cannot give.
 */
function configFor(
  type: string,
  labels: readonly LabelRef[],
): { config?: Record<string, unknown> } | undefined {
  const start = initialConfig(type);
  if (start === undefined) return {};
  if (!Array.isArray(start.labels)) return undefined;
  const colors = labelColors(labels.length);
  return {
    config: {
      ...start,
      labels: labels.map((label, i) => ({ id: label.id, name: label.name, color: colors[i] })),
    },
  };
}

/** A declared label list, or one label named after the output or input. */
function labelsFor(declared: readonly LabelRef[], fallback: string): LabelRef[] {
  if (declared.length > 0) {
    return declared.map((label) => ({
      id: label.id,
      name: label.name === label.id ? readable(label.id) : label.name,
    }));
  }
  return [{ id: slugOf(fallback) || "label-1", name: readable(fallback) }];
}

const named = (
  labels: readonly string[] | undefined,
  names: Readonly<Record<string, unknown>> | undefined,
): LabelRef[] =>
  (labels ?? []).map((id) => {
    const name = names?.[id];
    return { id, name: typeof name === "string" ? name : id };
  });

/**
 * What `descriptor` lacks in the published manifest, and how to add it, the settings draft
 * (`draft`, its text) considered: null when nothing is missing. An annotation output or a
 * required annotation lacks a task when no published task can hold it (`fitting.ts`'s rule, what
 * `offers` binds) or, for one it reads, has its type;
 * a series output lacks a modality entry of its plugin.
 */
export function needOf(
  descriptor: ProcessorDescriptor,
  published: Partial<Manifest> | undefined,
  draft: string | undefined,
): Need | null {
  const live = (published ?? {}) as Loose;
  const drafted = ((draft !== undefined && parseManifest(draft)) || {}) as Loose;
  const liveEntries = live.modalities ?? [];
  const liveTasks = live.tasks ?? [];
  const liveTaskIds = new Set(liveTasks.map((t) => t.id));
  const liveEntryIds = new Set(liveEntries.map((m) => m.id));
  // Entries only the draft has: the tasks the page adds may bind to them.
  const draftEntries = (drafted.modalities ?? []).filter((m) => !liveEntryIds.has(m.id));
  const draftTasks = (drafted.tasks ?? []).filter(
    (t) => !liveTaskIds.has(t.id) && t.level !== "region",
  );
  const used = new Set([
    ...liveTaskIds,
    ...(drafted.tasks ?? []).map((t) => t.id),
    ...(live.structure?.clinicalForm ?? []).map((f) => f.id),
    ...(drafted.structure?.clinicalForm ?? []).map((f) => f.id),
  ]);
  const tasks: NeededTask[] = [];
  const modalities: DraftModality[] = [];
  const addEntry = (id: string | undefined) => {
    const entry = draftEntries.find((m) => m.id === id);
    if (entry && !modalities.includes(entry)) modalities.push(entry);
  };
  const plugins = descriptor.inputs.modalities;
  const reads = (entries: readonly DraftModality[]) =>
    entries.filter((m) => plugins.includes(m.plugin));

  const plan = (
    role: NeededTask["role"],
    binding: string,
    type: string,
    declared: readonly LabelRef[],
    name: string,
    /** The output it writes, whose rule decides which tasks can hold it. */
    writes?: ProcessorDescriptor["outputs"][number],
  ): Need | null => {
    const entries = { modalities: [...liveEntries, ...draftEntries] } as Partial<Manifest>;
    const has = (task: DraftTask) =>
      writes
        ? records(descriptor, writes, task as unknown as Manifest["tasks"][number], entries)
        : task.type === type;
    if (liveTasks.some(has) || tasks.some((t) => has(t.task))) return null;
    // The settings draft's task of that type, one with every label it writes first.
    const ofType = draftTasks.filter(has);
    const fromDraft =
      ofType.find((task) => {
        const have = new Set(plannedLabels(task).map((l) => l.id));
        return declared.every((label) => have.has(label.id));
      }) ?? ofType[0];
    if (fromDraft) {
      addEntry(fromDraft.modality);
      tasks.push({ role, binding, task: structuredClone(fromDraft), fromDraft: true });
      return null;
    }
    const plugin = registry.annotationType(type);
    const config = plugin && configFor(type, labelsFor(declared, binding || name));
    if (!plugin || !config) return { kind: "type", type };
    const level = DEPTH.slice(DEPTH.indexOf(descriptor.inputs.level)).find((l) =>
      plugin.levels.includes(l),
    );
    if (!level) return { kind: "type", type };
    const id = freshId(slugOf(name) || "task", used);
    used.add(id);
    const task: DraftTask = { id, name, type, level, ...config };
    if (level === "series" || level === "asset") {
      const entry =
        entriesFor(reads(liveEntries), type)[0] ?? entriesFor(reads(draftEntries), type)[0];
      if (!entry) return { kind: "modality", plugins };
      addEntry(entry.id);
      task.modality = entry.id;
      fitLevel([...liveEntries, ...draftEntries], task);
    }
    tasks.push({ role, binding, task, fromDraft: false });
    return null;
  };

  const outputs = descriptor.outputs.filter((o) => !isSeriesOutput(o));
  for (const output of descriptor.outputs) {
    if (isSeriesOutput(output)) {
      const plugin = output.modality ?? "";
      if (liveEntries.some((m) => m.plugin === plugin)) continue;
      const entry = draftEntries.find((m) => m.plugin === plugin);
      if (!entry) return { kind: "modality", plugins: [plugin] };
      addEntry(entry.id);
      continue;
    }
    const declared = named(
      "labels" in output ? output.labels : undefined,
      (output as { labelNames?: Record<string, unknown> }).labelNames,
    );
    const name =
      outputs.length > 1 ? `${descriptor.name}: ${readable(output.id)}` : descriptor.name;
    const problem = plan("output", output.id, output.type ?? "", declared, name, output);
    if (problem) return problem;
  }
  for (const input of requiredInputs(descriptor)) {
    const declared = named(input.labels, input.labelNames);
    const name = readable(input.id ?? input.type.split("@")[0]?.split(".").at(-1) ?? "input");
    const problem = plan("input", input.id ?? "", input.type, declared, name);
    if (problem) return problem;
  }
  return tasks.length > 0 || modalities.length > 0 ? { kind: "tasks", tasks, modalities } : null;
}

/** Whether the project keeps its settings draft on the server too (as the Settings page). */
export const remoteDraft = (project: Pick<Project, "epoch" | "status">) =>
  project.epoch > 0 && project.status !== "archived" && project.status !== "suspended";

/** `entries` and `tasks` added to a manifest text where its IDs lack them. */
function withAdded(
  text: string,
  version: number,
  entries: readonly DraftModality[],
  tasks: readonly DraftTask[],
): string {
  return editManifest(text, (manifest) => {
    manifest.manifestVersion = version;
    const modalities = (manifest.modalities ?? []) as DraftModality[];
    const have = new Set(modalities.map((m) => m.id));
    manifest.modalities = [...modalities, ...entries.filter((m) => !have.has(m.id))];
    const list = (manifest.tasks ?? []) as DraftTask[];
    const ids = new Set(list.map((t) => t.id));
    manifest.tasks = [...list, ...tasks.filter((t) => !ids.has(t.id))];
  });
}

/** Why the page could not publish the tasks: the client's checks of the new version. */
export class NeedRefused extends Error {
  constructor(readonly details: readonly string[]) {
    super(details.join("; "));
    this.name = "NeedRefused";
  }
}

/**
 * Publishes the next manifest version: the published one with `need`'s tasks and entries
 * added, nothing else of the settings draft. The draft, when there is one, gets them too and
 * the version after, so that publishing it later keeps them. Returns the new version's manifest
 * as the editor reads it (`published` with the additions).
 */
export async function addNeededTasks(
  queryClient: QueryClient,
  project: Pick<Project, "id" | "epoch" | "status" | "manifestVersion">,
  published: Manifest,
  need: Extract<Need, { kind: "tasks" }>,
): Promise<Manifest> {
  const version = project.manifestVersion ?? 0;
  const exact = await queryClient.fetchQuery(manifestQuery(project.id, version));
  const opened = await queryClient.fetchQuery(
    openedManifestQuery(project.id, version, exact.manifest ?? ""),
  );
  const tasks = need.tasks.map((t) => t.task);
  const text = withAdded(opened.text, version + 1, need.modalities, tasks);
  const problems = checkManifest(
    text,
    { latestVersion: version, epoch: project.epoch },
    opened.text,
  ).filter(blocksPublishing);
  if (problems.length > 0) {
    throw new NeedRefused(problems.map((p) => `${p.pointer || "/"}: ${p.detail}`));
  }
  const remote = remoteDraft(project);
  const draft = await queryClient.fetchQuery(draftQuery(project.id, remote));
  await publishManifest(queryClient, project.id, text, version + 1, opened.encrypted, {
    afterPublish: async () => {
      if (!draft) return;
      await saveDraft(queryClient, project.id, remote, {
        ...draft,
        manifest: withAdded(draft.manifest, version + 2, need.modalities, tasks),
      });
    },
  });
  return {
    ...published,
    modalities: [...published.modalities, ...(need.modalities as Manifest["modalities"])],
    tasks: [...published.tasks, ...(tasks as unknown as Manifest["tasks"])],
  };
}
