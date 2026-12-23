/**
 * What a draft changes in the published version, one entry per thing a person would name (a task
 * added, a label removed, a reading plan, a guideline), and taking a single one back: the part
 * restored as the published version has it, with its ID, so annotations that use it keep it. Pure.
 *
 * `diff.ts` compares the same texts item by item for the full editor's Review step; this list is
 * finer inside a task, and each of its entries can be undone on its own whatever made it (the
 * conversation, the full editor, another admin).
 */
import { parseManifest, serialize, stable } from "./canonical.ts";
import { newProblems, type OperationContext, type OperationProblem } from "./operations.ts";

type Holder = Record<string, unknown>;

/** Where an item with options, levels or labels lives: a task, or a patient form field. */
export type HolderKind = "task" | "field";

export type DraftChange = {
  /** Stable while the change stands: the log, the panel and Take back name it. */
  readonly key: string;
} & (
  | {
      readonly kind: "modality";
      readonly what: "added" | "removed" | "renamed" | "changed";
      readonly id: string;
      readonly before?: Holder;
      readonly after?: Holder;
    }
  | {
      readonly kind: "holder";
      readonly holder: HolderKind;
      readonly what:
        | "added"
        | "removed"
        | "renamed"
        | "type"
        | "required"
        | "guideline"
        | "plan"
        | "area"
        | "order"
        | "changed";
      readonly id: string;
      readonly before?: Holder;
      readonly after?: Holder;
      /** `guideline`: added, removed or rewritten. */
      readonly text?: "added" | "removed" | "changed";
    }
  | {
      readonly kind: "item";
      readonly holder: HolderKind;
      readonly what: "added" | "removed" | "renamed" | "changed";
      /** The task's or field's ID, and the item's. */
      readonly id: string;
      readonly item: string;
      readonly before?: Holder;
      readonly after?: Holder;
      /** The holder as the draft has it, for its name. */
      readonly of: Holder;
    }
  | {
      readonly kind: "setting";
      readonly id: string;
      readonly before: unknown;
      readonly after: unknown;
    }
  | {
      readonly kind: "part";
      /** A member changed as a whole. */
      readonly what:
        | "timepoints"
        | "requiredSeries"
        | "intro"
        | "processors"
        | "modalityOrder"
        | "taskOrder"
        | "fieldOrder";
      readonly after: unknown;
    }
);

const isHolder = (value: unknown): value is Holder =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const differs = (a: unknown, b: unknown) => stable(a ?? null) !== stable(b ?? null);

const items = (list: unknown): Holder[] =>
  Array.isArray(list)
    ? list.filter((item): item is Holder => isHolder(item) && typeof item.id === "string")
    : [];

const byId = (list: unknown) => new Map(items(list).map((item) => [String(item.id), item]));

const structureOf = (manifest: Holder): Holder =>
  isHolder(manifest.structure) ? manifest.structure : {};
const guidesOf = (manifest: Holder): Holder => (isHolder(manifest.guides) ? manifest.guides : {});
const taskGuides = (manifest: Holder): Holder => {
  const { tasks } = guidesOf(manifest);
  return isHolder(tasks) ? tasks : {};
};
const configOf = (item: Holder | undefined): Holder => (isHolder(item?.config) ? item.config : {});

/** Whether `value` is a list of items with IDs: options, levels, labels, terms. */
const isItemList = (value: unknown) =>
  Array.isArray(value) && value.length > 0 && items(value).length === value.length;

/** The config members that hold such items, in either version. */
const itemLists = (before: Holder, after: Holder): string[] =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => isItemList(before[key]) || isItemList(after[key]),
  );

/** The members of a task that say who reads it. */
const PLAN = ["readers", "split", "correction"] as const;

const without = (holder: Holder, keys: readonly string[]): Holder =>
  Object.fromEntries(Object.entries(holder).filter(([key]) => !keys.includes(key)));

const nameOnly = (before: Holder, after: Holder) =>
  differs(before.name, after.name) && !differs(without(before, ["name"]), without(after, ["name"]));

/** Whether the items both lists keep changed order. */
function reordered(before: unknown, after: unknown): boolean {
  const old = [...byId(before).keys()];
  const next = [...byId(after).keys()];
  return differs(
    old.filter((id) => next.includes(id)),
    next.filter((id) => old.includes(id)),
  );
}

/** What changed in a task or form field both versions have. */
function holderChanges(
  holder: HolderKind,
  id: string,
  before: Holder,
  after: Holder,
  guides: { readonly before: unknown; readonly after: unknown },
): DraftChange[] {
  const changes: DraftChange[] = [];
  const at = `${holder}:${id}`;
  const base = { kind: "holder" as const, holder, id, before, after };
  if (differs(before.name, after.name)) {
    changes.push({ ...base, key: `${at}:renamed`, what: "renamed" });
  }
  const retyped = before.type !== after.type;
  if (retyped) changes.push({ ...base, key: `${at}:type`, what: "type" });
  const old = configOf(before);
  const next = configOf(after);
  const lists = itemLists(old, next);
  for (const list of lists) {
    const had = byId(old[list]);
    const has = byId(next[list]);
    const common = { kind: "item" as const, holder, id, of: after };
    for (const [item, now] of has) {
      const was = had.get(item);
      const key = `${at}:${list}:${item}`;
      if (!was) changes.push({ ...common, key, what: "added", item, after: now });
      else if (differs(was, now)) {
        const what = nameOnly(was, now) ? "renamed" : "changed";
        changes.push({ ...common, key, what, item, before: was, after: now });
      }
    }
    for (const [item, was] of had) {
      if (!has.has(item)) {
        changes.push({
          ...common,
          key: `${at}:${list}:${item}`,
          what: "removed",
          item,
          before: was,
        });
      }
    }
    if (reordered(old[list], next[list])) {
      changes.push({ ...base, key: `${at}:${list}`, what: "order" });
    }
  }
  if ((before.required === true) !== (after.required === true)) {
    changes.push({ ...base, key: `${at}:required`, what: "required" });
  }
  if (PLAN.some((key) => differs(before[key], after[key]))) {
    changes.push({ ...base, key: `${at}:plan`, what: "plan" });
  }
  if (differs(before.within, after.within)) {
    changes.push({ ...base, key: `${at}:area`, what: "area" });
  }
  if (differs(guides.before, guides.after)) {
    const text =
      guides.before === undefined ? "added" : guides.after === undefined ? "removed" : "changed";
    changes.push({ ...base, key: `${at}:guideline`, what: "guideline", text });
  }
  const told = ["id", "name", "type", "config", "required", "within", ...PLAN];
  const rest =
    differs(without(before, told), without(after, told)) ||
    // A new type starts its own config: the lists it shares are compared above.
    (!retyped && differs(without(old, lists), without(next, lists)));
  if (rest) changes.push({ ...base, key: `${at}:changed`, what: "changed" });
  return changes;
}

/**
 * Every change from the `published` text to the `draft` text, in the manifest's order. With
 * `pipeline` (the project has one), the manifest's own processors no longer count: publishing
 * leaves them out.
 */
export function draftChanges(
  published: string,
  draft: string,
  { pipeline = false }: { readonly pipeline?: boolean } = {},
): DraftChange[] {
  const before = parseManifest(published) ?? {};
  const after = parseManifest(draft) ?? {};
  const changes: DraftChange[] = [];

  const oldEntries = byId(before.modalities);
  const entries = byId(after.modalities);
  for (const [id, entry] of entries) {
    const old = oldEntries.get(id);
    const key = `modality:${id}`;
    if (!old) changes.push({ kind: "modality", key, what: "added", id, after: entry });
    else if (differs(old, entry)) {
      const what = nameOnly(old, entry) ? "renamed" : "changed";
      changes.push({ kind: "modality", key, what, id, before: old, after: entry });
    }
  }
  for (const [id, old] of oldEntries) {
    if (!entries.has(id)) {
      changes.push({ kind: "modality", key: `modality:${id}`, what: "removed", id, before: old });
    }
  }
  if (reordered(before.modalities, after.modalities)) {
    const what = "modalityOrder";
    changes.push({ kind: "part", key: what, what, after: after.modalities });
  }

  const lists = [
    { holder: "task", old: before.tasks, next: after.tasks, order: "taskOrder" },
    {
      holder: "field",
      old: structureOf(before).clinicalForm,
      next: structureOf(after).clinicalForm,
      order: "fieldOrder",
    },
  ] as const;
  for (const { holder, old, next, order } of lists) {
    const had = byId(old);
    const has = byId(next);
    for (const [id, item] of has) {
      const was = had.get(id);
      if (!was) {
        changes.push({
          kind: "holder",
          key: `${holder}:${id}`,
          holder,
          what: "added",
          id,
          after: item,
        });
        continue;
      }
      const guides =
        holder === "task"
          ? { before: taskGuides(before)[id], after: taskGuides(after)[id] }
          : { before: undefined, after: undefined };
      changes.push(...holderChanges(holder, id, was, item, guides));
    }
    for (const [id, was] of had) {
      if (!has.has(id)) {
        changes.push({
          kind: "holder",
          key: `${holder}:${id}`,
          holder,
          what: "removed",
          id,
          before: was,
        });
      }
    }
    if (reordered(old, next)) changes.push({ kind: "part", key: order, what: order, after: next });
  }

  for (const what of ["timepoints", "requiredSeries"] as const) {
    const now = structureOf(after)[what];
    // An empty list says what an absent one does.
    if (differs(structureOf(before)[what] ?? [], now ?? [])) {
      changes.push({ kind: "part", key: what, what, after: now });
    }
  }
  if (differs(guidesOf(before).intro, guidesOf(after).intro)) {
    changes.push({ kind: "part", key: "intro", what: "intro", after: guidesOf(after).intro });
  }
  if (!pipeline && differs(before.processors ?? [], after.processors ?? [])) {
    changes.push({ kind: "part", key: "processors", what: "processors", after: after.processors });
  }
  const oldSettings = isHolder(before.settings) ? before.settings : {};
  const settings = isHolder(after.settings) ? after.settings : {};
  for (const id of [...new Set([...Object.keys(oldSettings), ...Object.keys(settings)])].sort()) {
    if (differs(oldSettings[id], settings[id])) {
      changes.push({
        kind: "setting",
        key: `setting:${id}`,
        id,
        before: oldSettings[id],
        after: settings[id],
      });
    }
  }
  return changes;
}

// --- Taking one back --------------------------------------------------------------------------

const clone = <T>(value: T): T => structuredClone(value);

/** `list` with the item `id` as `published` has it: replaced, put back in its place, or gone. */
function restoreIn(list: unknown, published: unknown, id: string): Holder[] {
  const now = items(list);
  const old = items(published);
  const was = old.find((item) => item.id === id);
  const at = now.findIndex((item) => item.id === id);
  if (!was) return now.filter((item) => item.id !== id);
  if (at !== -1) return now.map((item, index) => (index === at ? clone(was) : item));
  // After the nearest item before it that is still there.
  const earlier = old.slice(0, old.indexOf(was)).map((item) => item.id);
  let after = -1;
  now.forEach((item, index) => {
    if (earlier.includes(item.id)) after = index;
  });
  return [...now.slice(0, after + 1), clone(was), ...now.slice(after + 1)];
}

/** `list` with the items both have in the published order; new ones keep their neighbours. */
function restoreOrder(list: unknown, published: unknown): Holder[] {
  const now = items(list);
  const old = items(published).map((item) => item.id);
  const kept = now
    .filter((item) => old.includes(item.id))
    .sort((a, b) => old.indexOf(a.id) - old.indexOf(b.id));
  return now.map((item) => (old.includes(item.id) ? (kept.shift() as Holder) : item));
}

function setMember(holder: Holder, key: string, value: unknown): void {
  if (value === undefined) delete holder[key];
  else holder[key] = clone(value);
}

/** Restores `change`'s part of `draft` (changed in place) as `published` has it. */
function restore(published: Holder, draft: Holder, change: DraftChange): void {
  const inStructure = (key: string, value: unknown) => {
    const structure = { ...structureOf(draft) };
    setMember(structure, key, value);
    if (Array.isArray(structure[key]) && structure[key].length === 0) delete structure[key];
    setMember(draft, "structure", Object.keys(structure).length > 0 ? structure : undefined);
  };
  const guides = (edit: (guides: Holder) => void) => {
    const next = clone(guidesOf(draft));
    edit(next);
    if (isHolder(next.tasks) && Object.keys(next.tasks).length === 0) delete next.tasks;
    setMember(draft, "guides", Object.keys(next).length > 0 ? next : undefined);
  };
  const guideline = (id: string) =>
    guides((next) => {
      const tasks = { ...(isHolder(next.tasks) ? next.tasks : {}) };
      setMember(tasks, id, taskGuides(published)[id]);
      next.tasks = tasks;
    });
  switch (change.kind) {
    case "modality":
      draft.modalities = restoreIn(draft.modalities, published.modalities, change.id);
      return;
    case "setting": {
      const settings = { ...(isHolder(draft.settings) ? draft.settings : {}) };
      setMember(settings, change.id, change.before);
      setMember(draft, "settings", Object.keys(settings).length > 0 ? settings : undefined);
      return;
    }
    case "part":
      switch (change.what) {
        case "modalityOrder":
          draft.modalities = restoreOrder(draft.modalities, published.modalities);
          return;
        case "taskOrder":
          draft.tasks = restoreOrder(draft.tasks, published.tasks);
          return;
        case "fieldOrder":
          inStructure(
            "clinicalForm",
            restoreOrder(structureOf(draft).clinicalForm, structureOf(published).clinicalForm),
          );
          return;
        case "intro":
          guides((next) => setMember(next, "intro", guidesOf(published).intro));
          return;
        case "processors":
          setMember(draft, "processors", published.processors);
          return;
        default:
          inStructure(change.what, structureOf(published)[change.what]);
          return;
      }
    case "holder":
    case "item": {
      const field = change.holder === "field";
      const list = field ? structureOf(draft).clinicalForm : draft.tasks;
      const old = field ? structureOf(published).clinicalForm : published.tasks;
      const write = (next: Holder[]) => {
        if (field) inStructure("clinicalForm", next);
        else draft.tasks = next;
      };
      if (change.kind === "holder" && (change.what === "added" || change.what === "removed")) {
        write(restoreIn(list, old, change.id));
        if (!field) guideline(change.id);
        return;
      }
      if (change.kind === "holder" && change.what === "guideline") {
        guideline(change.id);
        return;
      }
      const was = byId(old).get(change.id);
      if (!was) return;
      write(
        items(list).map((item) =>
          item.id === change.id ? restoreHolder(was, item, change) : item,
        ),
      );
    }
  }
}

/** A kept task or form field with `change`'s part as `was` has it. */
function restoreHolder(
  was: Holder,
  item: Holder,
  change: Extract<DraftChange, { kind: "holder" | "item" }>,
): Holder {
  const next = clone(item);
  const old = configOf(was);
  const config = { ...configOf(next) };
  const lists = itemLists(old, config);
  const write = () =>
    setMember(next, "config", Object.keys(config).length > 0 ? config : undefined);
  if (change.kind === "item") {
    for (const list of lists) {
      if (byId(old[list]).has(change.item) || byId(config[list]).has(change.item)) {
        config[list] = restoreIn(config[list], old[list], change.item);
      }
    }
    write();
    return next;
  }
  switch (change.what) {
    case "renamed":
    case "required":
      setMember(
        next,
        change.what === "renamed" ? "name" : "required",
        was[change.what === "renamed" ? "name" : "required"],
      );
      return next;
    case "plan":
      for (const key of PLAN) setMember(next, key, was[key]);
      return next;
    case "area":
      setMember(next, "within", was.within);
      return next;
    case "order":
      for (const list of lists) config[list] = restoreOrder(config[list], old[list]);
      write();
      return next;
    case "type": {
      // Its own type and settings back, with the lists as the draft has them; the correction
      // stage the other type could not take comes back too.
      const shared = Object.fromEntries(
        lists.filter((list) => list in config && list in old).map((list) => [list, config[list]]),
      );
      const { correction } = next;
      const restored: Holder = {
        ...clone(was),
        name: next.name,
        config: { ...clone(old), ...shared },
      };
      setMember(restored, "required", next.required);
      setMember(restored, "within", next.within);
      if (correction === was.correction) {
        for (const key of PLAN) setMember(restored, key, next[key]);
      }
      if (Object.keys(restored.config as Holder).length === 0) delete restored.config;
      return restored;
    }
    default: {
      const told = ["id", "name", "type", "config", "required", "within", ...PLAN];
      const kept = Object.fromEntries(Object.entries(next).filter(([key]) => told.includes(key)));
      const restored: Holder = { ...clone(without(was, told)), ...kept };
      const own = { ...clone(without(old, lists)) };
      for (const list of lists) if (list in config) own[list] = config[list];
      setMember(restored, "config", Object.keys(own).length > 0 ? own : undefined);
      return restored;
    }
  }
}

export interface TakenBack {
  /** The draft without the changes; as it was when they could not be taken back. */
  readonly text: string;
  /** Why not: something else in the draft needs them. */
  readonly problems: readonly OperationProblem[];
}

/**
 * The draft with `changes` taken back, all or none: refused when the result would have a blocking
 * problem the draft has not (an entry of images a new task is on).
 */
export function takeBack(
  published: string,
  draft: string,
  changes: readonly DraftChange[],
  context: OperationContext,
): TakenBack {
  const base = parseManifest(published);
  const next = parseManifest(draft);
  if (!base || !next) return { text: draft, problems: [] };
  for (const change of changes) restore(base, next, change);
  const text = serialize(next);
  const problems = newProblems(draft, text, context);
  return problems.length > 0 ? { text: draft, problems } : { text, problems };
}

/** The published text as the draft of the next version: what a change starts from. */
export function nextVersionText(published: string, version: number): string {
  const manifest = parseManifest(published) ?? {};
  return serialize({ ...manifest, manifestVersion: version });
}
