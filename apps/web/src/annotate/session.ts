/**
 * The reader's work on annotations (spec §12): one slot per task and target on screen, whose
 * value autosaves to the device first (an `annotation-draft` sealed under the annotation's
 * object key, specs/ygg1 §10.4) and then to the server as a new revision, so a closed tab loses
 * nothing. A save that meets a newer version written elsewhere becomes a conflict the reader
 * settles; nothing is overwritten silently.
 *
 * The session is the page's, not the panel's: the task panel can unmount (a phone's sheet) while
 * saves go on. It knows nothing of the network or the keys; a `Backend` does the writes.
 *
 * Shapes (geometry tasks) are slots too, one per annotation: a reader draws several on a target.
 * Their value is the whole payload (body and selector); clearing one deletes the annotation and
 * the slot.
 *
 * Region-level answers are slots on an annotation (`target.kind` `annotation`): a shape
 * or a mask of the reader's. Their first save waits until the parent is on the server, and they
 * leave the session with it (the server tombstones them when it deletes the parent).
 *
 * Before the keys lock (Lock, sign-out, an ended session, a Lock in another tab) the page calls
 * `keepLocal`, so every unsaved value is on the device while the worker can still seal it, then
 * `close`: server saves resume from the device drafts once the reader is back. A device
 * write that fails is reported (`device`), and the server saves then carry everything.
 */
import { uuidv7 } from "@yggdrasil/crypto";
import type { Selector } from "@yggdrasil/specs";
import { type TracedStretch, tracedWithin } from "@yggdrasil/viewer-shell";
import type { AnnotationStatus, Target } from "./api.ts";
import { DeviceDrafts } from "./deviceDrafts.ts";
import { logProcess } from "./processLog.ts";

/** The reader's annotation of a slot on the server, at its current revision. */
export interface ServerAnnotation {
  readonly id: string;
  readonly revision: number;
  readonly status: AnnotationStatus;
  /** The body; undefined when the payload could not be read. */
  readonly body: unknown;
  /** When the server last changed it (ISO 8601): newer states replace older ones. */
  readonly updatedAt: string;
  /** The annotations its current revision was made from (its provenance's `derivedFrom`). */
  readonly derivedFrom?: readonly string[];
}

/** A task on a target: what one annotation answers. */
export interface SlotInfo {
  readonly taskId: string;
  /** `task@manifestVersion` of the manifest on screen. */
  readonly taskRef: string;
  readonly type: string;
  readonly target: Target;
  /**
   * A shape's slot: the annotation it started as. A target has one slot per task otherwise, and
   * one per shape for geometry tasks; the slot's value is then the payload, not the body.
   */
  readonly shape?: string;
  /**
   * The selector of a type whose annotations cover the whole target (a labelmap's `voxel`
   * volume): payloads carry it beside the body.
   */
  readonly selector?: Selector;
  /**
   * A mask of one video frame: the frame, which the selector and the envelope name. A
   * target has one slot per frame of such a task.
   */
  readonly frame?: number;
  /**
   * 2: the reader's second reading of a hidden repeat item (manifest `repeat`), an annotation of
   * its own beside their first; its slot key is the first's with `~2` (`readingKey`).
   */
  readonly reading?: 2;
}

export type ConflictReason =
  /** Another tab or device saved a newer revision, or created this annotation first. */
  | "changed"
  /** It was deleted elsewhere. */
  | "deleted";

export interface Conflict {
  readonly reason: ConflictReason;
  /** The server's version; null when it was deleted. */
  readonly server: ServerAnnotation | null;
}

export interface SlotState {
  readonly info: SlotInfo;
  /** The annotation ID: the server's, or the one a new annotation will get. */
  readonly id: string;
  /** The value in the editor; undefined is unanswered. */
  readonly value: unknown;
  readonly server: ServerAnnotation | null;
  /** The value is not on the server yet. */
  readonly dirty: boolean;
  /** A draft of it is kept on this device. */
  readonly local: boolean;
  readonly saving: boolean;
  /** Why the last save failed (a problem slug, `offline`); it is retried unless `stuck`. */
  readonly error?: string;
  /**
   * The server refused the value for good (`error` says why): the same value is never sent
   * again unless the reader retries (`retry`). It stays in its device draft and is listed, edits
   * included, until a save gets through or the reader discards it.
   */
  readonly stuck?: boolean;
  readonly conflict?: Conflict;
  /** The value came back from a draft kept on this device (a closed tab, a lost connection). */
  readonly recovered?: boolean;
  /** Annotations the value was made from (an edited processor proposal), for its provenance. */
  readonly derivedFrom?: readonly string[];
  /**
   * A region-level answer whose annotation (a shape, a mask) is not on the server yet: its first
   * save waits for the parent's create; the device draft keeps it meanwhile.
   */
  readonly waiting?: boolean;
}

/** What the session needs from the API and the crypto worker. */
/** How a write is sent: `keepalive` lets it outlive the page (the tab is being hidden). */
export interface WriteOptions {
  readonly keepalive?: boolean;
}

export interface Backend {
  create(
    info: SlotInfo,
    id: string,
    body: object,
    status: "draft" | "submitted",
    derivedFrom?: readonly string[],
    options?: WriteOptions,
  ): Promise<ServerAnnotation>;
  revise(
    info: SlotInfo,
    server: ServerAnnotation,
    body: object,
    status: "draft" | "submitted",
    derivedFrom?: readonly string[],
    options?: WriteOptions,
  ): Promise<ServerAnnotation>;
  submit(server: ServerAnnotation): Promise<ServerAnnotation>;
  remove(server: ServerAnnotation): Promise<void>;
  /** The reader's live annotation of the slot (a shape's: annotation `id`) as the server has it now, or null. */
  fetchMine(info: SlotInfo, id: string): Promise<ServerAnnotation | null>;
  saveLocal(id: string, text: string): Promise<void>;
  deleteLocal(id: string): Promise<void>;
}

/** Errors the backend raises, by kind: the session decides what each means. */
export class SaveError extends Error {
  constructor(
    /** `conflict` (the server's version moved), `offline` (retry later), or a problem slug. */
    readonly kind: string,
    message: string,
    /** Retrying cannot help (the server refused the value itself: validation, a removed task). */
    readonly permanent = false,
  ) {
    super(message);
    this.name = "SaveError";
  }
}

/** A draft kept on the device, as `DraftText` encodes it. */
export interface LocalDraft {
  readonly id: string;
  readonly taskId: string;
  readonly target: Target;
  /** The server revision the edit started from; 0 when the annotation was not on the server. */
  readonly base: number;
  /** The value; undefined when the reader cleared it. */
  readonly body: unknown;
  readonly savedAt: string;
  /** The annotations the value was made from, when it was (an edited proposal). */
  readonly derivedFrom?: readonly string[];
  /** The video frame of a frame's mask. */
  readonly frame?: number;
  /** 2: a draft of a second reading of a hidden repeat item. */
  readonly reading?: 2;
}

const DRAFT_VERSION = 1;

/** The plaintext of a device draft (the client's own format, specs/ygg1 §10.4). */
export function encodeDraft(draft: LocalDraft): string {
  return JSON.stringify({
    v: DRAFT_VERSION,
    task: draft.taskId,
    target: draft.target,
    base: draft.base,
    body: draft.body ?? null,
    savedAt: draft.savedAt,
    ...(draft.derivedFrom && { derivedFrom: draft.derivedFrom }),
    ...(draft.frame !== undefined && { frame: draft.frame }),
    ...(draft.reading === 2 && { reading: 2 }),
  });
}

export function decodeDraft(id: string, text: string): LocalDraft | null {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const target = value.target as Target | undefined;
    if (
      value.v !== DRAFT_VERSION ||
      value.kind !== undefined ||
      typeof value.task !== "string" ||
      typeof target?.id !== "string" ||
      typeof target.kind !== "string" ||
      typeof value.base !== "number" ||
      typeof value.savedAt !== "string"
    ) {
      return null;
    }
    const derivedFrom = value.derivedFrom;
    return {
      id,
      taskId: value.task,
      target: { kind: target.kind, id: target.id },
      base: value.base,
      body: value.body === null ? undefined : value.body,
      savedAt: value.savedAt,
      ...(Number.isSafeInteger(value.frame) &&
        (value.frame as number) >= 0 && { frame: value.frame as number }),
      ...(value.reading === 2 && { reading: 2 as const }),
      ...(Array.isArray(derivedFrom) &&
        derivedFrom.every((item) => typeof item === "string") && {
          derivedFrom: derivedFrom as string[],
        }),
    };
  } catch {
    return null;
  }
}

/**
 * A shape the reader is drawing and has not finished: a polygon's vertices, or a box's
 * first corner, in the viewer's world coordinates. It is kept on the device as the device draft of
 * the annotation the shape will become (`id`), never sent; finishing the shape replaces it.
 */
export interface Sketch {
  /** The annotation ID the finished shape takes. */
  readonly id: string;
  readonly taskId: string;
  readonly target: Target;
  readonly labelId: string;
  /** `Line`: an open line's points (a polyline, an angle, a Cobb angle). */
  readonly geometry: "Box" | "Polygon" | "Line";
  readonly points: readonly (readonly [number, number, number])[];
  /** `Polygon`: the stretches of `points` that were traced (`ShapeSketch.traced`). */
  readonly traced?: readonly TracedStretch[];
  /** A hole being cut into this shape (its slot key) rather than a new shape. */
  readonly hole?: string;
  readonly savedAt?: string;
}

export function encodeSketch(sketch: Sketch): string {
  return JSON.stringify({
    v: DRAFT_VERSION,
    kind: "sketch",
    task: sketch.taskId,
    target: sketch.target,
    label: sketch.labelId,
    geometry: sketch.geometry,
    points: sketch.points,
    ...(sketch.traced !== undefined && sketch.traced.length > 0 && { traced: sketch.traced }),
    ...(sketch.hole !== undefined && { hole: sketch.hole }),
    savedAt: new Date().toISOString(),
  });
}

function decodeSketch(id: string, value: Record<string, unknown>): Sketch | null {
  const target = value.target as Target | undefined;
  const points = value.points;
  const isPoint = (p: unknown) =>
    Array.isArray(p) &&
    p.length === 3 &&
    p.every((n) => typeof n === "number" && Number.isFinite(n));
  if (
    typeof value.task !== "string" ||
    typeof target?.id !== "string" ||
    typeof target.kind !== "string" ||
    typeof value.label !== "string" ||
    (value.geometry !== "Box" && value.geometry !== "Polygon" && value.geometry !== "Line") ||
    !Array.isArray(points) ||
    points.length === 0 ||
    !points.every(isPoint) ||
    (value.hole !== undefined && (typeof value.hole !== "string" || value.geometry !== "Polygon"))
  ) {
    return null;
  }
  return {
    id,
    taskId: value.task,
    target: { kind: target.kind, id: target.id },
    labelId: value.label,
    geometry: value.geometry,
    points: points as [number, number, number][],
    // Checked, not trusted: a stretch past the points would take back what was never traced.
    ...(value.geometry === "Polygon" &&
      value.traced !== undefined && { traced: tracedWithin(value.traced, points.length) }),
    ...(typeof value.hole === "string" && { hole: value.hole }),
    ...(typeof value.savedAt === "string" && { savedAt: value.savedAt }),
  };
}

/** A device draft decoded: an answer (or a finished shape), or a shape in progress. */
export type DeviceEntry =
  | { readonly kind: "answer"; readonly draft: LocalDraft }
  | { readonly kind: "sketch"; readonly sketch: Sketch };

export function decodeEntry(id: string, text: string): DeviceEntry | null {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (value.v === DRAFT_VERSION && value.kind === "sketch") {
      const sketch = decodeSketch(id, value);
      return sketch && { kind: "sketch", sketch };
    }
  } catch {
    return null;
  }
  const draft = decodeDraft(id, text);
  return draft && { kind: "answer", draft };
}

/** Structural equality of JSON values; `undefined` is unanswered. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const keysB = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) =>
    sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

export const slotKey = (taskId: string, targetId: string) => `${taskId}|${targetId}`;
/** A video frame's mask's slot key: its task, target and frame. */
export const frameKey = (taskId: string, targetId: string, frame: number) =>
  `${taskId}|${targetId}#${frame}`;
/** A shape's slot key: its task, target and first annotation ID. */
export const shapeKey = (taskId: string, targetId: string, id: string) =>
  `${taskId}|${targetId}|${id}`;
/**
 * The key of a second reading's slot (`reading` 2): its first reading's key with `~2`. A region
 * answer's needs none: its target, the second reading's shape or mask, is its own.
 */
export const readingKey = (key: string, reading: number | undefined) =>
  reading === 2 ? `${key}~2` : key;
export const keyOfSlot = (info: SlotInfo) =>
  info.target.kind === "annotation"
    ? slotKey(info.taskId, info.target.id)
    : readingKey(
        info.shape !== undefined
          ? shapeKey(info.taskId, info.target.id, info.shape)
          : info.frame !== undefined
            ? frameKey(info.taskId, info.target.id, info.frame)
            : slotKey(info.taskId, info.target.id),
        info.reading,
      );

export interface SessionTiming {
  /** Delay before a change is kept on the device. */
  readonly localMs: number;
  /** Delay from the first unsaved change to the server save ("every few seconds"). */
  readonly serverMs: number;
  /** First retry delay after a network failure; it doubles up to `maxRetryMs`. */
  readonly retryMs: number;
  readonly maxRetryMs: number;
}

export const DEFAULT_TIMING: SessionTiming = {
  localMs: 250,
  serverMs: 3000,
  retryMs: 5000,
  maxRetryMs: 60_000,
};

/** Whether the reader may change a slot's value: no conflict to settle. */
export function editable(state: SlotState): boolean {
  return state.conflict === undefined;
}

/** Whether a slot holds only a draft of the reader's (on the device or the server). */
export function withdrawable(state: SlotState): boolean {
  return editable(state) && (!state.server || state.server.status === "draft");
}

/**
 * The process log's record of a reader's change (spec §12): which annotation, never its value.
 * Masks are logged by their strokes instead, so their saves do not count twice.
 */
function logEdit(
  info: SlotInfo,
  annotation: string,
  action: "add" | "change" | "remove",
  derivedFrom: readonly string[] | undefined,
): void {
  if (info.selector !== undefined || info.frame !== undefined) return;
  logProcess({
    type: "edit",
    task: info.taskId,
    annotation,
    target: info.target,
    action,
    count: 1,
    ...(derivedFrom && { derivedFrom: derivedFrom.length }),
  });
}

/**
 * The most writes sent to the server at once: a processor's masks of hundreds of video frames
 * accepted together save a few at a time, not all in one burst.
 */
const SENDS_AT_ONCE = 6;

export class AnnotationSession {
  private slots = new Map<string, SlotState>();
  private snapshot: ReadonlyMap<string, SlotState> = this.slots;
  private readonly listeners = new Set<() => void>();
  private readonly localTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly serverTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retries = new Map<string, number>();
  /** What the server refused for good, by slot: never sent again as it stands. */
  private readonly refusals = new Map<
    string,
    { readonly value: unknown; readonly status: "draft" | "submitted" }
  >();
  /** Writes being sent now, and those waiting for a place (`SENDS_AT_ONCE`). */
  private sends = 0;
  private readonly waitingSends: (() => void)[] = [];
  /** Saves in flight, so a flush can wait for them. */
  private readonly inflight = new Map<string, Promise<void>>();
  /** Device writes in flight, so `keepLocal` can wait for them. */
  private readonly keeping = new Map<string, Promise<void>>();
  /** Device writes per annotation ID, one at a time (a shape in progress and the shape it becomes share one). */
  private readonly chains = new Map<string, Promise<void>>();
  /** Shapes in progress, by the annotation ID they will take. */
  private sketches = new Map<string, Sketch>();
  private readonly sketchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The keys locked: nothing is written or scheduled any more. */
  private closed = false;
  /** The manifest's submission mode (spec §6): `auto` submits complete answers as they save. */
  private auto = false;
  /** Slots whose answer is complete and valid now, as their section judged it (auto mode). */
  private readonly complete = new Set<string>();
  /** The reader's annotations deleted here: lists read before that still hold them (`load`). */
  private readonly gone = new Set<string>();
  /**
   * The region answers of masks that went (undone, cleared), by slot: they come back on the mask
   * the reader brings back (undo, redo), whose annotation is a new one.
   */
  private readonly parted = new Map<
    string,
    readonly { readonly info: SlotInfo; readonly value: unknown }[]
  >();
  /** Whether this browser keeps drafts; the labelmap store reports to it too. */
  readonly device = new DeviceDrafts();

  constructor(
    private readonly backend: Backend,
    private readonly timing: SessionTiming = DEFAULT_TIMING,
  ) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): ReadonlyMap<string, SlotState> {
    return this.snapshot;
  }

  get(key: string): SlotState | undefined {
    return this.slots.get(key);
  }

  /** Whether the session holds slot `key`, or a slot of annotation `id`. */
  holds(key: string, id: string): boolean {
    if (this.slots.has(key)) return true;
    for (const state of this.slots.values()) if (state.id === id) return true;
    return false;
  }

  /** Runs a device write or deletion of annotation `id` after the earlier ones. */
  private local(id: string, op: () => Promise<void>): Promise<void> {
    const run = (this.chains.get(id) ?? Promise.resolve()).catch(() => {}).then(op);
    const settled = run.catch(() => {});
    this.chains.set(id, settled);
    void settled.then(() => {
      if (this.chains.get(id) === settled) this.chains.delete(id);
    });
    return run;
  }

  private deleteLocal(id: string): Promise<void> {
    return this.local(id, () => this.backend.deleteLocal(id));
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private set(key: string, state: SlotState): void {
    this.slots = new Map(this.slots).set(key, state);
    this.snapshot = this.slots;
    for (const listener of this.listeners) listener();
    if (state.server && state.server.id === state.id) this.release(state.id);
  }

  /** The slot of annotation `id` other than region answers on it: a region's parent. */
  private parentOf(id: string): SlotState | undefined {
    for (const state of this.slots.values()) {
      if (state.id === id && state.info.target.kind !== "annotation") return state;
    }
    return undefined;
  }

  /** The keys of the region answers on annotation `parentId`. */
  private regionKeys(parentId: string): string[] {
    return [...this.slots]
      .filter(([, s]) => s.info.target.kind === "annotation" && s.info.target.id === parentId)
      .map(([key]) => key);
  }

  /** Annotation `parentId` reached the server: the region answers waiting for it are saved. */
  private release(parentId: string): void {
    for (const key of this.regionKeys(parentId)) {
      const child = this.slots.get(key);
      if (!child?.waiting) continue;
      this.slots = new Map(this.slots).set(key, { ...child, waiting: false });
      this.snapshot = this.slots;
      void this.saveServer(key);
    }
  }

  /** Forgets the region answers on annotation `parentId` (it was deleted) and their drafts. */
  private dropRegions(parentId: string): void {
    for (const key of this.regionKeys(parentId)) {
      const child = this.slots.get(key);
      if (child) this.drop(key, child.id);
    }
  }

  /** The region answers on annotation `parentId` that hold a value, to draw it again (undo). */
  regionsOf(parentId: string): { readonly info: SlotInfo; readonly value: unknown }[] {
    return this.regionKeys(parentId).flatMap((key) => {
      const state = this.slots.get(key);
      return state && state.value !== undefined ? [{ info: state.info, value: state.value }] : [];
    });
  }

  /**
   * Gives annotation `parentId` the region answers `regions` (taken from a deleted shape the reader
   * drew again): new slots on it, saved like any change once the parent is on the server.
   */
  adopt(
    parentId: string,
    regions: readonly { readonly info: SlotInfo; readonly value: unknown }[],
  ): void {
    for (const { info, value } of regions) {
      const moved: SlotInfo = { ...info, target: { kind: "annotation", id: parentId } };
      const key = keyOfSlot(moved);
      if (this.slots.has(key)) {
        this.change(key, value);
        continue;
      }
      this.set(key, {
        info: moved,
        id: uuidv7(),
        value,
        server: null,
        dirty: true,
        local: false,
        saving: false,
      });
      this.scheduleLocal(key);
      this.scheduleServer(key);
    }
  }

  /** Keeps the region answers of slot `key`'s annotation, which goes (a shape's undo keeps its own). */
  private part(key: string, state: SlotState): void {
    if (state.info.shape !== undefined) return;
    const regions = this.regionsOf(state.id);
    if (regions.length > 0) this.parted.set(key, regions);
  }

  /** Slot `key` holds a value again: its annotation gets the region answers kept for it. */
  private rejoin(key: string): void {
    const regions = this.parted.get(key);
    const state = this.slots.get(key);
    // An annotation still being deleted: once it is, with the new one's ID.
    if (!regions || !state || state.server || state.saving || state.value === undefined) return;
    this.parted.delete(key);
    this.adopt(state.id, regions);
  }

  private update(key: string, change: Partial<SlotState>): SlotState | undefined {
    const state = this.slots.get(key);
    if (!state) return undefined;
    const next = { ...state, ...change };
    this.set(key, next);
    return next;
  }

  /**
   * Adds the slots on screen. A slot already in the session keeps its state unless it has no
   * unsaved work and the server moved on. A new slot starts from the reader's annotation on the
   * server (`mine`) and the drafts kept on this device (`drafts`): a draft made on the server's
   * current revision is recovered and saved again; one made on an older revision is a conflict.
   */
  load(
    infos: readonly SlotInfo[],
    mine: ReadonlyMap<string, ServerAnnotation>,
    drafts: readonly LocalDraft[],
  ): void {
    for (const info of infos) {
      const key = keyOfSlot(info);
      const listed = mine.get(key);
      const server = listed && !this.gone.has(listed.id) ? listed : null;
      const existing = this.slots.get(key);
      if (existing) {
        this.refresh(key, existing, server);
        continue;
      }
      const own = drafts.filter((d) =>
        info.shape === undefined
          ? d.taskId === info.taskId &&
            d.target.id === info.target.id &&
            d.frame === info.frame &&
            d.reading === info.reading
          : d.id === info.shape,
      );
      const draft = newest(own);
      const state = this.initial(info, server, draft);
      this.set(key, state);
      // Older drafts of the slot, and one the server already holds, are done with.
      for (const old of own) {
        if (old !== draft || !state.local) void this.deleteLocal(old.id).catch(() => {});
      }
      if (state.dirty && !state.conflict) this.scheduleServer(key);
    }
  }

  private initial(
    info: SlotInfo,
    server: ServerAnnotation | null,
    draft: LocalDraft | undefined,
  ): SlotState {
    const clean: SlotState = {
      info,
      id: server?.id ?? info.shape ?? uuidv7(),
      value: server?.body,
      server,
      dirty: false,
      local: false,
      saving: false,
      // Later revisions keep naming what the annotation was made from (an adopted proposal).
      ...(server?.derivedFrom && { derivedFrom: server.derivedFrom }),
    };
    if (!draft || sameValue(draft.body, server?.body)) return clean;
    const mineBase =
      (server === null && draft.base === 0) ||
      (server !== null && server.id === draft.id && server.revision === draft.base);
    const recovered = {
      ...clean,
      value: draft.body,
      dirty: true,
      local: true,
      recovered: true,
      ...(draft.derivedFrom && { derivedFrom: draft.derivedFrom }),
    };
    if (mineBase) return { ...recovered, id: draft.id };
    // The server moved on since the draft was made.
    const reason: ConflictReason = server === null ? "deleted" : "changed";
    return { ...recovered, id: draft.id, conflict: { reason, server } };
  }

  /**
   * Takes the server's state for a slot with no unsaved work when it is newer than the one the
   * session holds (lists can be older than the session's own writes). An annotation missing from
   * a list is left alone: a deletion elsewhere shows as a conflict at the next save.
   */
  private refresh(key: string, state: SlotState, server: ServerAnnotation | null): void {
    if (state.dirty || state.saving || state.conflict || !server) return;
    const current = state.server;
    if (current && (current.id !== server.id || server.updatedAt <= current.updatedAt)) return;
    this.set(key, { ...state, id: server.id, server, value: server.body, recovered: false });
  }

  /**
   * A shape the reader drew: a new slot (`info.shape` is its annotation ID) holding `payload`,
   * saved like any change; `derivedFrom` names a proposal it was taken from. Returns its key.
   */
  add(
    info: SlotInfo & { readonly shape: string },
    payload: object,
    derivedFrom?: readonly string[],
  ): string {
    const key = keyOfSlot(info);
    // The shape in progress it finishes: its device draft is replaced by the shape's.
    if (this.sketches.has(info.shape)) {
      clearTimeout(this.sketchTimers.get(info.shape));
      this.sketchTimers.delete(info.shape);
      this.sketches = new Map(this.sketches);
      this.sketches.delete(info.shape);
    }
    this.set(key, {
      info,
      id: info.shape,
      value: payload,
      server: null,
      dirty: true,
      local: false,
      saving: false,
      ...(derivedFrom && { derivedFrom }),
    });
    this.scheduleLocal(key);
    this.scheduleServer(key);
    logEdit(info, info.shape, "add", derivedFrom);
    return key;
  }

  /** Forgets a shape's slot and its device draft (it was deleted, or never saved). */
  private drop(key: string, id: string): void {
    clearTimeout(this.localTimers.get(key));
    this.localTimers.delete(key);
    clearTimeout(this.serverTimers.get(key));
    this.serverTimers.delete(key);
    this.retries.delete(key);
    this.refusals.delete(key);
    const slots = new Map(this.slots);
    slots.delete(key);
    this.slots = slots;
    this.snapshot = slots;
    for (const listener of this.listeners) listener();
    void this.deleteLocal(id).catch(() => {});
    this.dropRegions(id);
  }

  /**
   * The reader changed a slot's value; `derivedFrom` names the annotations it was made from (a
   * proposal the reader edits), kept for the slot's later revisions (empty: none any more).
   */
  change(
    key: string,
    value: unknown,
    { derivedFrom }: { derivedFrom?: readonly string[] } = {},
  ): void {
    this.changeMany([{ key, value, derivedFrom }]);
  }

  /**
   * `change` of several slots at once (a processor's masks of a video's frames accepted
   * together): the listeners hear of it once, not once per slot.
   */
  changeMany(
    changes: readonly {
      readonly key: string;
      readonly value: unknown;
      readonly derivedFrom?: readonly string[] | undefined;
    }[],
  ): void {
    const changed: { key: string; dirty: boolean }[] = [];
    let slots: Map<string, SlotState> | undefined;
    for (const { key, value, derivedFrom } of changes) {
      const state = (slots ?? this.slots).get(key);
      if (!state || !editable(state)) continue;
      logEdit(state.info, state.id, value === undefined ? "remove" : "change", derivedFrom);
      // A shape deleted before it reached the server: nothing to tell the server.
      if (state.info.shape !== undefined && value === undefined && !state.server && !state.saving) {
        // What is changed so far goes in first: `drop` works on the session's map.
        if (slots) {
          this.slots = slots;
          this.snapshot = slots;
          slots = undefined;
        }
        this.drop(key, state.id);
        continue;
      }
      const dirty = !sameValue(value, state.server?.body);
      slots ??= new Map(this.slots);
      // A failure stays shown until a save gets through: an edit does not clear it, so a refused
      // slot does not leave the list at every stroke and come back with the next refusal.
      slots.set(key, {
        ...state,
        value,
        dirty,
        recovered: false,
        ...(derivedFrom && { derivedFrom: derivedFrom.length > 0 ? derivedFrom : undefined }),
      });
      changed.push({ key, dirty });
    }
    if (slots) {
      this.slots = slots;
      this.snapshot = slots;
      this.notify();
    }
    for (const { key, dirty } of changed) {
      this.scheduleLocal(key);
      if (dirty) this.scheduleServer(key);
      const state = this.slots.get(key);
      if (!state) continue;
      if (state.value !== undefined) this.rejoin(key);
      else if (!state.server && !state.saving) {
        // It never reached the server, nor did the region answers waiting for it.
        this.part(key, state);
        this.dropRegions(state.id);
      }
    }
  }

  private scheduleLocal(key: string): void {
    if (this.closed) return;
    clearTimeout(this.localTimers.get(key));
    this.localTimers.set(
      key,
      setTimeout(() => void this.saveLocal(key), this.timing.localMs),
    );
  }

  /** Keeps the slot's value on the device, or drops the device draft once nothing is unsaved. */
  private saveLocal(key: string): Promise<void> {
    this.localTimers.delete(key);
    const running = this.keeping.get(key);
    // One device write per slot at a time; the next one reads the value then.
    const promise = (running ?? Promise.resolve())
      .then(() => this.writeLocal(key))
      .finally(() => {
        if (this.keeping.get(key) === promise) this.keeping.delete(key);
      });
    this.keeping.set(key, promise);
    return promise;
  }

  private async writeLocal(key: string): Promise<void> {
    const state = this.slots.get(key);
    if (!state || this.closed) return;
    try {
      if (!state.dirty) {
        if (state.local) {
          await this.deleteLocal(state.id);
          this.update(key, { local: false });
        }
        return;
      }
      const draft: LocalDraft = {
        id: state.id,
        taskId: state.info.taskId,
        target: state.info.target,
        base: state.server?.id === state.id ? state.server.revision : 0,
        body: state.value,
        savedAt: new Date().toISOString(),
        ...(state.derivedFrom && { derivedFrom: state.derivedFrom }),
        ...(state.info.frame !== undefined && { frame: state.info.frame }),
        ...(state.info.reading === 2 && { reading: 2 }),
      };
      await this.local(state.id, () => this.backend.saveLocal(state.id, encodeDraft(draft)));
      this.device.report(true);
      const now = this.slots.get(key);
      // Saved to the server meanwhile: the draft is no longer needed.
      if (now && !now.dirty) await this.deleteLocal(state.id);
      else this.update(key, { local: true });
    } catch {
      // The device store failed (private mode, quota): say so; the server save carries it.
      if (state.dirty) {
        this.device.report(false);
        this.update(key, { local: false });
        if (!this.inflight.has(key)) this.scheduleServer(key);
      }
    }
  }

  private scheduleServer(key: string, delay = this.timing.serverMs): void {
    // Throttled, not debounced: continuous typing still saves every few seconds.
    if (this.serverTimers.has(key) || this.closed) return;
    this.serverTimers.set(
      key,
      setTimeout(() => {
        this.serverTimers.delete(key);
        void this.saveServer(key);
      }, delay),
    );
  }

  /**
   * How answers become submitted (manifest `settings.submission`, spec §6): with `auto`, a save of
   * a slot its section marked complete is a submitted revision; with `explicit`, saves are drafts
   * until the reader presses Submit.
   */
  setSubmission(mode: "auto" | "explicit"): void {
    this.auto = mode === "auto";
  }

  /** Whether slot `key`'s answer is complete and valid now (auto submission). */
  markComplete(key: string, complete: boolean): void {
    if (complete) this.complete.add(key);
    else this.complete.delete(key);
  }

  /** Whether the auto mode submits slot `key` when it saves: complete. */
  autoSubmits(key: string): boolean {
    return this.auto && this.slots.has(key) && this.complete.has(key);
  }

  /**
   * Saves a slot's unsaved value to the server now: a revision of `status`, by default a draft,
   * or a submitted one when the auto mode submits it (`autoSubmits`).
   */
  saveServer(
    key: string,
    status?: "draft" | "submitted",
    options: WriteOptions = {},
  ): Promise<void> {
    const running = this.inflight.get(key);
    if (running) return running.then(() => this.saveServer(key, status, options));
    const promise = this.write(key, status, options).finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  private async write(
    key: string,
    requested: "draft" | "submitted" | undefined,
    options: WriteOptions,
  ): Promise<void> {
    clearTimeout(this.serverTimers.get(key));
    this.serverTimers.delete(key);
    const state = this.slots.get(key);
    if (!state || state.conflict || this.closed) return;
    // Decided when the write starts, on the value it sends.
    const status = requested ?? (this.autoSubmits(key) ? "submitted" : "draft");
    if (!state.dirty) return;
    const { value, info } = state;
    // Never the same refused request again: only a change, or the reader's retry, sends it.
    const refusal = this.refusals.get(key);
    if (refusal && refusal.status === status && sameValue(refusal.value, value)) return;
    if (!state.server && info.target.kind === "annotation" && isPayload(value)) {
      // A region answer on a shape or mask that has not reached the server: its create would be
      // refused (unknown target), so it waits for the parent's (`release`).
      const parent = this.parentOf(info.target.id);
      if (parent && parent.server?.id !== info.target.id) {
        this.update(key, { saving: false, waiting: true });
        return;
      }
    }
    this.update(key, { saving: true, waiting: false });
    await this.turn();
    try {
      let server: ServerAnnotation | null;
      let id = state.id;
      if (!isPayload(value)) {
        if (state.server) {
          await this.backend.remove(state.server);
          this.gone.add(state.server.id);
          // The server tombstoned the region answers on it.
          this.part(key, state);
          this.dropRegions(state.server.id);
        }
        if (info.shape !== undefined) {
          // A deleted shape leaves the session, unless the reader drew it back meanwhile.
          const now = this.slots.get(key);
          if (now?.value === undefined) {
            this.drop(key, state.id);
            return;
          }
        }
        server = null;
        // The deleted annotation's ID stays taken: a new answer is a new annotation.
        id = state.server ? uuidv7() : state.id;
      } else if (state.server) {
        server = await this.backend.revise(
          info,
          state.server,
          value,
          status,
          state.derivedFrom,
          options,
        );
      } else {
        server = await this.backend.create(
          info,
          state.id,
          value,
          status,
          state.derivedFrom,
          options,
        );
      }
      this.retries.delete(key);
      this.refusals.delete(key);
      const now = this.slots.get(key) ?? state;
      const dirty = !sameValue(now.value, value);
      const oldId = state.id;
      this.set(key, {
        ...now,
        id: server?.id ?? id,
        server,
        dirty,
        saving: false,
        error: undefined,
        stuck: undefined,
      });
      this.rejoin(key);
      if (dirty) {
        this.scheduleLocal(key);
        this.scheduleServer(key);
      } else if (now.local || this.localTimers.has(key)) {
        clearTimeout(this.localTimers.get(key));
        this.localTimers.delete(key);
        await this.deleteLocal(oldId).catch(() => {});
        this.update(key, { local: false });
      }
    } catch (error) {
      await this.failed(key, error, { value, status });
    } finally {
      this.sends--;
      this.waitingSends.shift()?.();
    }
  }

  /** Waits until fewer than `SENDS_AT_ONCE` writes are being sent, and takes a place. */
  private async turn(): Promise<void> {
    while (this.sends >= SENDS_AT_ONCE) {
      await new Promise<void>((resolve) => this.waitingSends.push(resolve));
    }
    this.sends++;
  }

  private async failed(
    key: string,
    error: unknown,
    sent: { readonly value: unknown; readonly status: "draft" | "submitted" },
  ): Promise<void> {
    const kind = error instanceof SaveError ? error.kind : "error";
    if (error instanceof SaveError && error.permanent) {
      // Refused for good (validation, a task gone from the manifest): the same request cannot
      // get through. The value stays in its device draft and is listed until a changed value
      // or the reader's retry gets through, or the reader discards it.
      this.retries.delete(key);
      this.refusals.set(key, sent);
      this.update(key, { saving: false, error: kind, stuck: true });
      return;
    }
    if (kind !== "conflict") {
      // Retried with back-off, whatever failed: the value stays in its device draft meanwhile
      // (an ended session or a Lock closes the session first; the next one resumes from there).
      const attempt = (this.retries.get(key) ?? 0) + 1;
      this.retries.set(key, attempt);
      const delay = Math.min(this.timing.retryMs * 2 ** (attempt - 1), this.timing.maxRetryMs);
      this.update(key, { saving: false, error: kind });
      this.scheduleServer(key, delay);
      return;
    }
    // Someone else's version: read it, and ask the reader unless it holds this very value.
    const before = this.slots.get(key);
    if (!before) return;
    let server: ServerAnnotation | null;
    try {
      server = await this.backend.fetchMine(before.info, before.id);
    } catch {
      this.update(key, { saving: false, error: "offline" });
      this.scheduleServer(key, this.timing.retryMs);
      return;
    }
    const state = this.slots.get(key);
    if (!state) return;
    if (server && sameValue(server.body, state.value)) {
      // Our own earlier attempt got through.
      this.refusals.delete(key);
      this.set(key, {
        ...state,
        id: server.id,
        server,
        dirty: false,
        saving: false,
        error: undefined,
        stuck: undefined,
      });
      void this.saveLocal(key);
      return;
    }
    const reason: ConflictReason = server === null ? "deleted" : "changed";
    this.refusals.delete(key);
    this.set(key, {
      ...state,
      saving: false,
      error: undefined,
      stuck: undefined,
      conflict: { reason, server },
    });
  }

  /** Settles a conflict: keep the reader's value (saved on top of the server's) or take theirs. */
  resolve(key: string, choice: "mine" | "theirs"): void {
    const state = this.slots.get(key);
    if (!state?.conflict) return;
    const { server } = state.conflict;
    if (choice === "mine") {
      const id = server?.id ?? uuidv7();
      // Deleted elsewhere: the reader's shape comes back as a new annotation, and its region
      // answers (tombstoned with the old one on the server) move to it.
      const regions = id !== state.id ? this.regionsOf(state.id) : [];
      if (regions.length > 0) this.dropRegions(state.id);
      this.set(key, {
        ...state,
        conflict: undefined,
        server,
        id,
        dirty: true,
        recovered: false,
      });
      this.scheduleLocal(key);
      if (regions.length > 0) this.adopt(id, regions);
      void this.saveServer(key);
      return;
    }
    this.set(key, {
      ...state,
      conflict: undefined,
      server,
      id: server?.id ?? uuidv7(),
      value: server?.body,
      dirty: false,
      recovered: false,
    });
    void this.deleteLocal(state.id).catch(() => {});
    this.update(key, { local: false });
  }

  /**
   * Submits the slots' answers: unsaved values are written as submitted revisions, saved drafts
   * are submitted. Unanswered slots are skipped. Throws the
   * first failure; slots in conflict are left for the reader.
   */
  async submit(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const state = this.slots.get(key);
      if (!state || state.conflict || state.value === undefined) continue;
      if (state.dirty) {
        await this.saveServer(key, "submitted");
        const after = this.slots.get(key);
        if (after?.error) throw new SaveError(after.error, `saving ${key} failed`);
        if (after?.waiting) throw new SaveError("waiting", `${key} waits for its annotation`);
        // A draft save in flight took the value first: submit that draft.
        if (after?.server?.status !== "draft" || after.dirty) continue;
      }
      const current = this.slots.get(key) ?? state;
      if (current.server?.status === "draft") {
        this.update(key, { saving: true });
        try {
          const server = await this.backend.submit(current.server);
          this.refusals.delete(key);
          const now = this.slots.get(key) ?? current;
          this.set(key, { ...now, server, saving: false, error: undefined, stuck: undefined });
        } catch (error) {
          await this.failed(key, error, { value: current.value, status: "submitted" });
          throw error;
        }
      }
    }
  }

  /**
   * Deletes the reader's drafts of these slots, on the server and the device (tasks hidden by
   * show-if when their section is submitted). Slots holding more than a draft are left alone.
   * Throws the first failure.
   */
  async withdraw(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const state = this.slots.get(key);
      if (!state || state.value === undefined || !withdrawable(state)) continue;
      this.change(key, undefined);
      await this.saveServer(key);
      const after = this.slots.get(key);
      if (after?.error) throw new SaveError(after.error, `withdrawing ${key} failed`);
    }
  }

  /**
   * Gives up the reader's unsaved value of a slot the server refused (`stuck`): back to the
   * server's version, or gone for a shape the server never had; its device draft is deleted.
   */
  discard(key: string): void {
    const state = this.slots.get(key);
    if (!state || state.saving) return;
    clearTimeout(this.serverTimers.get(key));
    this.serverTimers.delete(key);
    clearTimeout(this.localTimers.get(key));
    this.localTimers.delete(key);
    this.retries.delete(key);
    this.refusals.delete(key);
    if (state.info.shape !== undefined && !state.server) {
      this.drop(key, state.id);
      return;
    }
    this.set(key, {
      ...state,
      value: state.server?.body,
      dirty: false,
      local: false,
      error: undefined,
      stuck: undefined,
      recovered: false,
    });
    void this.deleteLocal(state.id).catch(() => {});
  }

  /**
   * Sends a refused slot's value again (`stuck`), as it stands: the reader asks, after what made
   * the server refuse it may have changed (a permission given back, a task published again).
   */
  retry(key: string): Promise<void> {
    const state = this.slots.get(key);
    if (!state?.stuck || state.saving) return Promise.resolve();
    const refusal = this.refusals.get(key);
    this.refusals.delete(key);
    // A refused submission of a value already saved is submitted again; failures stay listed.
    if (!state.dirty && refusal?.status === "submitted") {
      return this.submit([key]).catch(() => {});
    }
    return this.saveServer(key, refusal?.status);
  }

  /** Sends every save waiting for a retry now (the connection came back). */
  retryNow(): void {
    for (const [key, state] of this.slots) {
      if (state.dirty && state.error && !state.stuck && !state.conflict && !state.saving) {
        clearTimeout(this.serverTimers.get(key));
        this.serverTimers.delete(key);
        this.retries.delete(key);
        void this.saveServer(key);
      }
    }
  }

  /** The shapes in progress, by the annotation ID they will take. */
  getSketches = (): ReadonlyMap<string, Sketch> => this.sketches;

  /** The reader started or extended a shape: kept on the device a moment later. */
  sketch(sketch: Sketch): void {
    this.sketches = new Map(this.sketches).set(sketch.id, sketch);
    this.notify();
    if (this.closed) return;
    clearTimeout(this.sketchTimers.get(sketch.id));
    this.sketchTimers.set(
      sketch.id,
      setTimeout(() => void this.writeSketch(sketch.id), this.timing.localMs),
    );
  }

  /** The reader cancelled a shape in progress: it goes, with its device draft. */
  dropSketch(id: string): void {
    if (!this.sketches.has(id)) return;
    clearTimeout(this.sketchTimers.get(id));
    this.sketchTimers.delete(id);
    this.sketches = new Map(this.sketches);
    this.sketches.delete(id);
    this.notify();
    void this.deleteLocal(id).catch(() => {});
  }

  /** Shapes in progress found on the device (a reload, a new session after a lock). */
  restoreSketches(sketches: readonly Sketch[]): void {
    const fresh = sketches.filter(
      (sketch) => !this.sketches.has(sketch.id) && !this.holds("", sketch.id),
    );
    if (fresh.length === 0) return;
    this.sketches = new Map(this.sketches);
    for (const sketch of fresh) this.sketches.set(sketch.id, sketch);
    this.notify();
  }

  private writeSketch(id: string): Promise<void> {
    clearTimeout(this.sketchTimers.get(id));
    this.sketchTimers.delete(id);
    return this.local(id, async () => {
      const sketch = this.sketches.get(id);
      // Finished (a slot's draft took its place) or cancelled meanwhile.
      if (!sketch || this.closed) return;
      try {
        await this.backend.saveLocal(id, encodeSketch(sketch));
        this.device.report(true);
      } catch {
        this.device.report(false);
      }
    });
  }

  /** Writes every pending device draft now (the tab is going away). */
  flushLocal(): void {
    for (const [key, timer] of this.localTimers) {
      clearTimeout(timer);
      void this.saveLocal(key);
    }
    for (const id of [...this.sketchTimers.keys()]) void this.writeSketch(id);
  }

  /**
   * Keeps every unsaved value on the device now and waits for it (the keys are about to lock).
   * Resolves false when the device store failed.
   */
  async keepLocal(): Promise<boolean> {
    for (const timer of this.localTimers.values()) clearTimeout(timer);
    this.localTimers.clear();
    const keys = [...this.slots].filter(([, s]) => s.dirty).map(([key]) => key);
    const sketches = [...this.sketchTimers.keys()];
    await Promise.all([
      ...keys.map((key) => this.saveLocal(key)),
      ...sketches.map((id) => this.writeSketch(id)),
    ]);
    await Promise.all([...this.chains.values()]);
    return !this.device.getSnapshot();
  }

  /** Whether some value is neither on the device nor on the server (the tab must not go). */
  unkept(): boolean {
    if (this.keeping.size > 0 || this.localTimers.size > 0) return true;
    if (this.sketchTimers.size > 0 || this.chains.size > 0) return true;
    const device = !this.device.getSnapshot();
    return [...this.slots.values()].some((s) => s.dirty && (!device || !s.local));
  }

  /**
   * Saves everything unsaved now: device drafts, then the server (`keepalive` when the tab is
   * being hidden and may not come back).
   */
  async flush(options: WriteOptions = {}): Promise<void> {
    this.flushLocal();
    const keys = [...this.slots].filter(([, s]) => s.dirty && !s.conflict).map(([key]) => key);
    await Promise.all(keys.map((key) => this.saveServer(key, undefined, options)));
  }

  /**
   * Puts a slot in conflict with the server's version: work kept elsewhere for it (a labelmap
   * draft) was made on another version than the one the session holds. The reader settles it.
   */
  conflict(key: string): void {
    const state = this.slots.get(key);
    if (!state || state.conflict) return;
    const { server } = state;
    const reason: ConflictReason = server === null ? "deleted" : "changed";
    this.set(key, { ...state, conflict: { reason, server } });
  }

  /**
   * Forgets the slots of annotations `ids` that hold no unsaved work (their history was restored
   * or deleted elsewhere: `history.ts`), so the next `load` takes them from the server again; a
   * shape deleted there is gone. A slot with unsaved work or a conflict stays. Returns the keys
   * forgotten.
   */
  forget(ids: Iterable<string>): string[] {
    const forgotten = new Set(ids);
    // A deleted one may have come back.
    for (const id of forgotten) this.gone.delete(id);
    const keys: string[] = [];
    for (const [key, state] of this.slots) {
      if (!forgotten.has(state.id) || state.dirty || state.saving || state.conflict) continue;
      keys.push(key);
    }
    if (keys.length === 0) return keys;
    const slots = new Map(this.slots);
    for (const key of keys) {
      clearTimeout(this.localTimers.get(key));
      this.localTimers.delete(key);
      clearTimeout(this.serverTimers.get(key));
      this.serverTimers.delete(key);
      this.retries.delete(key);
      this.refusals.delete(key);
      slots.delete(key);
    }
    this.slots = slots;
    this.snapshot = slots;
    this.notify();
    return keys;
  }

  /**
   * The keys locked: stops every timer and write. What was not saved is in the device drafts
   * (`keepLocal` ran first), which the next session recovers.
   */
  close(): void {
    this.closed = true;
    for (const timer of this.localTimers.values()) clearTimeout(timer);
    this.localTimers.clear();
    for (const timer of this.sketchTimers.values()) clearTimeout(timer);
    this.sketchTimers.clear();
    for (const timer of this.serverTimers.values()) clearTimeout(timer);
    this.serverTimers.clear();
  }

  /**
   * Stops the timers; unsaved values stay in their device drafts. A later change starts them
   * again (React mounts effects twice in development).
   */
  dispose(): void {
    this.flushLocal();
    for (const timer of this.serverTimers.values()) clearTimeout(timer);
    this.serverTimers.clear();
  }
}

/** Whether a value is an answer to save (an object), not a cleared one. */
function isPayload(value: unknown): value is object {
  return value !== undefined && value !== null && typeof value === "object";
}

function newest(drafts: readonly LocalDraft[]): LocalDraft | undefined {
  return drafts.reduce<LocalDraft | undefined>(
    (best, draft) => (!best || draft.savedAt > best.savedAt ? draft : best),
    undefined,
  );
}
