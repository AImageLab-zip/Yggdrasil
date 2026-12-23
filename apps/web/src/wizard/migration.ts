/**
 * Annotation migration on manifest edits (spec §6, §11; specs/README.md manifest rule 6).
 *
 * A draft may remove or redefine a task, option, level, label or clinical form field that
 * annotations or patients' answers use. Before publishing, the admin's app surveys every use
 * (decrypting the bodies in the crypto worker, as the manifest edit check does) and groups them by what
 * the draft takes away; the admin decides per group: **map** to an ID the draft still defines,
 * or **archive**. The app then writes the migration in this browser and sends it with the
 * manifest, which the server applies in the same transaction (`PublishManifest.migration`):
 *
 * - a mapped annotation gets a new revision whose body has the IDs renamed (the type's
 *   `references.rename`), sealed for the new task ref; one whose new body the type rejects (two
 *   segments of a mask on one label), a processor's output (only its processor signs those) and
 *   every annotation of a removed or redefined task, an unreadable type or an unreadable payload
 *   are archived: kept, readable and exportable, no longer live;
 * - a patient's answer is mapped the same way, or moved to its metadata's `archivedForm`.
 *
 * Patients whose metadata cannot be read still block removing a form field: their answers can
 * be neither read nor rewritten.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type { AnnotationTypePlugin, PluginRegistry } from "@yggdrasil/plugin-api";
import type { AnnotationPayload, EntityMeta, PatientMeta } from "@yggdrasil/specs";
import { type Annotation, encryptedPayload, sealPayload, taskIdOf } from "../annotate/api.ts";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { KEYED, keyWorker } from "../crypto/keys.ts";
import type { PatientEntry } from "../data/projectIndex.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { projectKeysQuery } from "../projects/data.ts";
import { sealMeta } from "../upload/sealing.ts";
import { parseManifest } from "./manifest.ts";
import { type Removal, removedReferences } from "./orphans.ts";
import { publish } from "./setup.ts";

type Holder = Record<string, unknown>;

/** Why a group's uses must go: an ID the draft removes, or the whole task or field. */
export type GroupReason = "item" | "removed" | "redefined" | "unknown-type" | "unreadable";

/** Uses of one thing the draft takes away, which the admin maps or archives together. */
export interface Group {
  /** `holder:holderId:id`; `*` for the whole task or field, `?` for unreadable uses. */
  readonly key: string;
  readonly holder: "task" | "field";
  /** The task's or field's ID. */
  readonly holderId: string;
  /** The published type. */
  readonly type: string;
  readonly reason: GroupReason;
  /** The option, level or label removed (`item` groups). */
  readonly id?: string;
  /** Annotations, or patients' answers, that use it. */
  readonly count: number;
  /** The IDs of the draft's config it may map to; empty: it can only be archived. */
  readonly targets: readonly string[];
}

interface AnnotationUse {
  readonly row: Annotation;
  readonly payload?: AnnotationPayload;
  readonly groups: readonly string[];
}

interface PatientUse {
  readonly entry: PatientEntry;
  /** Group keys by form field ID. */
  readonly fields: ReadonlyMap<string, readonly string[]>;
}

/** Every use of what the draft takes away. */
export interface Survey {
  readonly groups: readonly Group[];
  readonly annotations: readonly AnnotationUse[];
  readonly patients: readonly PatientUse[];
  /** Patients' metadata that could not be read while the draft removes or changes form fields. */
  readonly unreadablePatients: number;
  /**
   * What was surveyed, for the server to check under its lock when the version is published:
   * an annotation of these tasks written or revised since makes it refuse
   * (`survey-stale`), so the admin surveys again. Null when no task was surveyed.
   */
  readonly surveyed: Schemas["Surveyed"] | null;
}

/** `Surveyed.digest`: SHA-256 of `"<id>:<revision>\n"` per live annotation, in ID order. */
export async function surveyedDigest(
  rows: readonly { readonly id: string; readonly revision: number }[],
): Promise<string> {
  const lines = [...rows]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((row) => `${row.id}:${row.revision}\n`)
    .join("");
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(lines)),
  );
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The admin's choice per group key: the ID to map to, or null to archive. */
export type Decisions = ReadonlyMap<string, string | null>;

export type Migration = Required<Schemas["Migration"]>;

/** What a migration does, for the dialog's summary. */
export interface MigrationCounts {
  readonly migrated: number;
  readonly archived: number;
  readonly patients: number;
}

const IDENTITY = ["type", "level", "modality", "regionOf"] as const;

const holders = (value: unknown): Holder[] =>
  Array.isArray(value)
    ? value.filter((item): item is Holder => typeof item === "object" && item !== null)
    : [];

const tasksOf = (text: string): Map<string, Holder> =>
  new Map(holders(parseManifest(text)?.tasks).map((task) => [String(task.id), task]));

function fieldsOf(text: string): Map<string, Holder> {
  const structure = parseManifest(text)?.structure as Holder | undefined;
  return new Map(holders(structure?.clinicalForm).map((field) => [String(field.id), field]));
}

/** The IDs `config` defines for bodies, when the type can say. */
function definedIds(plugin: AnnotationTypePlugin | undefined, config: unknown): string[] {
  const checked = plugin?.config.validate(config ?? {});
  return checked?.ok ? [...(plugin?.references?.defined(checked.value) ?? [])] : [];
}

const keyOf = (holder: Group["holder"], holderId: string, id: string) =>
  `${holder}:${holderId}:${id}`;

/** Tasks of the published version the draft removes, or keeps with another identity. */
function wholeTasks(published: string, draft: string): Map<string, GroupReason> {
  const after = tasksOf(draft);
  const whole = new Map<string, GroupReason>();
  for (const [id, task] of tasksOf(published)) {
    const next = after.get(id);
    if (!next) whole.set(id, "removed");
    else if (IDENTITY.some((key) => task[key] !== next[key])) whole.set(id, "redefined");
  }
  return whole;
}

/** What a draft takes from the published version that annotations or answers may use. */
export interface TakenAway {
  /** The groups a survey may find, by key (`Group.key`): what a decision may be about. */
  readonly keys: ReadonlySet<string>;
  /** The same draft for a survey: one that takes the same away and leaves the same to map to. */
  readonly signature: string;
}

/**
 * What `draft` takes from `published`, read from the two texts alone: nothing when no annotation
 * or answer can be concerned, so nothing needs counting.
 */
export function takenAway(published: string, draft: string, registry: PluginRegistry): TakenAway {
  const keys = new Set<string>();
  const parts: unknown[] = [];
  const after = { task: tasksOf(draft), field: fieldsOf(draft) };
  for (const [id, reason] of wholeTasks(published, draft)) {
    keys.add(keyOf("task", id, "*"));
    parts.push([id, reason]);
  }
  for (const removal of removedReferences(published, draft, registry)) {
    const { holder, id, kind, ids, type } = removal;
    for (const item of kind === "items" ? [...ids, "?"] : ["*"]) keys.add(keyOf(holder, id, item));
    parts.push([
      holder,
      id,
      kind,
      ids,
      definedIds(registry.annotationType(type), after[holder].get(id)?.config),
    ]);
  }
  return { keys, signature: JSON.stringify(parts) };
}

/**
 * The survey of `draft` over the published `version` (`published`), kept a minute for drafts that
 * take the same away: the conversation, its panel and its review read one count. Publishing always
 * counts again.
 */
export const surveyQuery = (
  projectId: string,
  version: number,
  published: string,
  draft: string,
  registry: PluginRegistry,
) =>
  queryOptions({
    // Under `KEYED`: opened payloads leave the page's memory when the keys lock.
    queryKey: [
      ...KEYED,
      projectId,
      "existing",
      version,
      takenAway(published, draft, registry).signature,
    ],
    queryFn: ({ client }) => surveyUses(client, projectId, published, draft, registry),
    staleTime: 60_000,
    retry: false,
  });

const PAGE = 1000;

async function taskAnnotations(projectId: string, task: string): Promise<Annotation[]> {
  const rows: Annotation[] = [];
  let cursor: string | null = null;
  do {
    const page: Schemas["AnnotationPage"] = unwrap(
      await api.GET("/v1/projects/{project_id}/annotations", {
        params: {
          path: { project_id: projectId },
          query: { task, limit: PAGE, ...(cursor && { cursor }) },
        },
      }),
    );
    rows.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return rows;
}

class Groups {
  readonly byKey = new Map<string, Group>();

  add(group: Omit<Group, "count" | "key">, id: string): string {
    const key = keyOf(group.holder, group.holderId, id);
    const found = this.byKey.get(key);
    this.byKey.set(key, { ...group, key, count: (found?.count ?? 0) + 1 });
    return key;
  }
}

/** The task's removals' uses in its live annotations, decrypted in the worker. */
async function surveyTask(
  projectId: string,
  registry: PluginRegistry,
  groups: Groups,
  taskId: string,
  type: string,
  whole: GroupReason | undefined,
  removal: Removal | undefined,
  targets: readonly string[],
  listed: { id: string; revision: number }[],
): Promise<AnnotationUse[]> {
  const rows = await taskAnnotations(projectId, taskId);
  listed.push(...rows.map(({ id, revision }) => ({ id, revision })));
  if (rows.length === 0) return [];
  const base = { holder: "task" as const, holderId: taskId, type };
  if (whole || removal?.kind === "unknown") {
    const reason = whole ?? "unknown-type";
    return rows.map((row) => ({
      row,
      groups: [groups.add({ ...base, reason, targets: [] }, "*")],
    }));
  }
  const plugin = registry.annotationType(type);
  const removed = new Set(removal?.ids ?? []);
  const uses: AnnotationUse[] = [];
  const opened = await keyWorker().openAnnotations(projectId, rows.map(encryptedPayload));
  rows.forEach((row, i) => {
    const result = opened[i];
    const body =
      result && "payload" in result ? plugin?.body.validate(result.payload.body) : undefined;
    if (!result || !("payload" in result) || !body?.ok || !plugin?.references) {
      uses.push({ row, groups: [groups.add({ ...base, reason: "unreadable", targets: [] }, "?")] });
      return;
    }
    const used = plugin.references.used(body.value).filter((id) => removed.has(id));
    if (used.length === 0) return;
    uses.push({
      row,
      payload: result.payload,
      groups: [...new Set(used)].map((id) =>
        groups.add({ ...base, reason: "item", id, targets }, id),
      ),
    });
  });
  return uses;
}

/**
 * Surveys every use of what `draft` takes from `published`: the live annotations of each task it
 * removes, redefines or takes options, levels or labels from (decrypted page by page), and the
 * patients' answers to each form field it removes, retypes or takes options or levels from.
 */
export async function surveyUses(
  queryClient: QueryClient,
  projectId: string,
  published: string,
  draft: string,
  registry: PluginRegistry,
): Promise<Survey> {
  // The worker needs the project's epoch keys, older epochs included.
  await queryClient.fetchQuery({ ...projectKeysQuery(projectId), staleTime: 0 });
  const groups = new Groups();
  const removals = removedReferences(published, draft, registry);
  const whole = wholeTasks(published, draft);
  const before = tasksOf(published);
  const after = tasksOf(draft);

  const annotations: AnnotationUse[] = [];
  const listed: { id: string; revision: number }[] = [];
  const taskIds = new Set([
    ...whole.keys(),
    ...removals.filter((r) => r.holder === "task").map((r) => r.id),
  ]);
  for (const taskId of taskIds) {
    const type = String(before.get(taskId)?.type ?? "");
    const removal = removals.find((r) => r.holder === "task" && r.id === taskId);
    const targets = definedIds(registry.annotationType(type), after.get(taskId)?.config);
    annotations.push(
      ...(await surveyTask(
        projectId,
        registry,
        groups,
        taskId,
        type,
        whole.get(taskId),
        removal,
        targets,
        listed,
      )),
    );
  }

  const fieldRemovals = removals.filter((r) => r.holder === "field");
  const patients: PatientUse[] = [];
  let unreadablePatients = 0;
  if (fieldRemovals.length > 0) {
    const index = await queryClient.fetchQuery({ ...projectIndexQuery(projectId), staleTime: 0 });
    unreadablePatients = [...index.unreadable.values()].filter((r) => r.kind === "patient").length;
    const draftFields = fieldsOf(draft);
    for (const entry of index.patients.values()) {
      const fields = new Map<string, string[]>();
      for (const removal of fieldRemovals) {
        const value = entry.meta.form?.[removal.id];
        if (value === undefined) continue;
        const base = { holder: "field" as const, holderId: removal.id, type: removal.type };
        const plugin = registry.annotationType(removal.type);
        if (removal.kind !== "items") {
          const reason = removal.index < 0 ? "removed" : "redefined";
          fields.set(removal.id, [groups.add({ ...base, reason, targets: [] }, "*")]);
          continue;
        }
        const body = plugin?.body.validate(value);
        if (!body?.ok || !plugin?.references) {
          fields.set(removal.id, [groups.add({ ...base, reason: "unreadable", targets: [] }, "?")]);
          continue;
        }
        const removed = new Set(removal.ids);
        const used = [...new Set(plugin.references.used(body.value))].filter((id) =>
          removed.has(id),
        );
        if (used.length === 0) continue;
        const targets = definedIds(plugin, draftFields.get(removal.id)?.config);
        fields.set(
          removal.id,
          used.map((id) => groups.add({ ...base, reason: "item", id, targets }, id)),
        );
      }
      if (fields.size > 0) patients.push({ entry, fields });
    }
  }
  const surveyed =
    taskIds.size > 0 ? { tasks: [...taskIds], digest: await surveyedDigest(listed) } : null;
  return {
    groups: [...groups.byKey.values()],
    annotations,
    patients,
    unreadablePatients,
    surveyed,
  };
}

/** Whether `body` is valid for `plugin` under `config` (schema and the type's own checks). */
function validFor(plugin: AnnotationTypePlugin, body: unknown, config: unknown): boolean {
  const checkedConfig = plugin.config.validate(config ?? {});
  const checkedBody = plugin.body.validate(body);
  if (!checkedConfig.ok || !checkedBody.ok) return false;
  return (plugin.validate?.(checkedBody.value, checkedConfig.value) ?? []).length === 0;
}

/** `body` with its groups' IDs mapped, if every group maps and the new body is valid. */
function mapped(
  plugin: AnnotationTypePlugin | undefined,
  body: unknown,
  keys: readonly string[],
  survey: ReadonlyMap<string, Group>,
  decisions: Decisions,
  config: unknown,
): unknown {
  if (!plugin?.references) return undefined;
  const map = new Map<string, string>();
  for (const key of keys) {
    const group = survey.get(key);
    const to = decisions.get(key);
    if (group?.reason !== "item" || group.id === undefined || !to) return undefined;
    if (!group.targets.includes(to)) return undefined;
    map.set(group.id, to);
  }
  const checked = plugin.body.validate(body);
  if (!checked.ok) return undefined;
  const next = plugin.references.rename(checked.value, map);
  return validFor(plugin, next, config) ? next : undefined;
}

/**
 * The migration `decisions` give for `survey`, sealed in the worker for manifest `version`
 * (`draft`): new revisions of the annotations that map, the archive of the rest, and the
 * patients' metadata with their answers mapped or archived.
 */
export async function buildMigration(
  projectId: string,
  survey: Survey,
  decisions: Decisions,
  draft: string,
  version: number,
  registry: PluginRegistry,
): Promise<{ migration: Migration; counts: MigrationCounts }> {
  const groups = new Map(survey.groups.map((group) => [group.key, group]));
  const tasks = tasksOf(draft);
  const fields = fieldsOf(draft);

  const archive = new Set<string>();
  const maps: { use: AnnotationUse; body: unknown }[] = [];
  for (const use of survey.annotations) {
    const plugin = registry.annotationType(use.row.type);
    const body =
      use.payload && use.row.provenance.actor.kind === "user"
        ? mapped(
            plugin,
            use.payload.body,
            use.groups,
            groups,
            decisions,
            tasks.get(taskIdOf(use.row.task))?.config,
          )
        : undefined;
    if (body === undefined) archive.add(use.row.id);
    else maps.push({ use, body });
  }
  const revisions: Migration["revisions"] = [];
  for (const { use, body } of maps) {
    // The server archives the region-level annotations on an archived annotation.
    if (use.row.target.kind === "annotation" && archive.has(use.row.target.id)) continue;
    const task = `${taskIdOf(use.row.task)}@${version}`;
    const revision = use.row.revision + 1;
    const payload = await sealPayload(
      projectId,
      {
        id: use.row.id,
        task,
        target: use.row.target,
        payload: { ...(use.payload as AnnotationPayload), body: body as AnnotationPayload["body"] },
        // Signed as the migrating admin, over the previous revision's rule and inputs (§6.5).
        ...(use.row.consensus && { consensus: use.row.consensus }),
        derivedFrom: use.row.provenance.derivedFrom ?? [],
        author: use.row.provenance.actor.id,
      },
      revision,
    );
    revisions.push({ id: use.row.id, revision, payload, assets: [...use.row.assets] });
  }

  const patients: Migration["patients"] = [];
  for (const { entry, fields: used } of survey.patients) {
    const meta: PatientMeta = structuredClone(entry.meta);
    const form = { ...(meta.form ?? {}) };
    const archived = [...(meta.archivedForm ?? [])];
    for (const [fieldId, keys] of used) {
      const value = form[fieldId];
      if (value === undefined) continue;
      const group = groups.get(keys[0] ?? "");
      const plugin = group && registry.annotationType(group.type);
      const next = mapped(plugin, value, keys, groups, decisions, fields.get(fieldId)?.config);
      if (next !== undefined) form[fieldId] = next as Record<string, unknown>;
      else {
        archived.push({ field: fieldId, value, manifestVersion: version });
        delete form[fieldId];
      }
    }
    const { form: _form, archivedForm: _archived, ...rest } = meta;
    const rewritten: EntityMeta = {
      ...rest,
      ...(Object.keys(form).length > 0 && { form }),
      ...(archived.length > 0 && { archivedForm: archived }),
    };
    patients.push({
      id: entry.id,
      encMeta: await sealMeta(projectId, entry.id, rewritten, null, entry.revision + 1),
    });
  }
  return {
    migration: {
      archive: [...archive],
      revisions,
      patients,
      surveyed: survey.surveyed,
    },
    counts: { migrated: revisions.length, archived: archive.size, patients: patients.length },
  };
}

/**
 * The groups nobody decided on yet: a decision counts while what it maps to is still defined, or
 * when it archives.
 */
export const undecidedGroups = (groups: readonly Group[], decisions: Decisions): readonly Group[] =>
  groups.filter((group) => {
    const to = decisions.get(group.key);
    return to === undefined || (to !== null && !group.targets.includes(to));
  });

/** Whether the survey found nothing to migrate. */
export const nothingToMigrate = (survey: Survey) =>
  survey.groups.length === 0 && survey.unreadablePatients === 0;

/** Whether the survey blocks publishing whatever the admin decides. */
export const blocked = (survey: Survey) => survey.unreadablePatients > 0;

/**
 * Publishes `draft` as `version` with what `survey` found migrated or archived as `decisions` say
 * (a group without one is archived, as the dialog shows it before a choice).
 */
export async function publishNext(
  queryClient: QueryClient,
  project: { readonly id: string },
  draft: { readonly text: string; readonly encryptText: boolean; readonly note?: string },
  version: number,
  survey: Survey,
  decisions: Decisions,
  registry: PluginRegistry,
): Promise<string[]> {
  const migration = nothingToMigrate(survey)
    ? // Nothing to migrate: the server still checks that nothing was written since.
      survey.surveyed
      ? { surveyed: survey.surveyed }
      : undefined
    : (await buildMigration(project.id, survey, decisions, draft.text, version, registry))
        .migration;
  return publish(
    queryClient,
    project.id,
    draft.text,
    version,
    draft.encryptText,
    migration,
    draft.note,
  );
}
