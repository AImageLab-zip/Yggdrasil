/**
 * The workspace's shapes (spec §6, §12): geometry annotations as the viewers' `ShapeLayer` sees
 * them, and the drawing tool the reader armed in the task panel. The reader's own shapes are
 * slots of the annotation session (autosaved like every answer); others' are read from the
 * patient's annotations, shown in the panel's opinions mode. Adding, moving, relabelling, cutting holes and
 * deleting go on the undo stack.
 */

import { uuidv7 } from "@yggdrasil/crypto";
import {
  type AnnotationTypePlugin,
  type PluginRegistry,
  type ShapeLabel,
  shapeKind,
  type TargetPath,
} from "@yggdrasil/plugin-api";
import type {
  AnnotationPayload,
  Manifest,
  Measurements,
  Name,
  Selector,
  Target,
  Task,
} from "@yggdrasil/specs";
import {
  type DrawingTool,
  framedSelector,
  type Keyframe,
  REGION_BRUSH_SIZE,
  type RegionBrush,
  type Shape,
  type ShapeLayer,
  ShapePlacers,
  ShapeRevealers,
  type ShapeSketch,
  tweensAt,
  type UndoStack,
  ViewSlices,
} from "@yggdrasil/viewer-shell";
import { useMemo, useState, useSyncExternalStore } from "react";
import { defineMessage, useIntl } from "react-intl";
import { isGroundTruth, isImported, type OpenedAnnotation } from "./api.ts";
import type { AssignedTo } from "./assigned.ts";
import { isConsensus, readerColours, readerKey } from "./consensus.ts";
import type { DismissedProposals } from "./dismissed.ts";
import { lastLabel } from "./LabelChooser.tsx";
import { type LabelColours, withColours } from "./labelColours.ts";
import { useMagneticRedraw } from "./magnetic.ts";
import { shownKey, useOthersShown } from "./othersShown.ts";
import { annotatedFrame, type PlayerPosition } from "./player.ts";
import { logProcess } from "./processLog.ts";
import { useProposalsHidden } from "./proposalsHidden.ts";
import { isRegionField, missingRegions, regionParents, slotAnswers } from "./regions.ts";
import { replaceOnUseAll, type Source } from "./replaceOnUseAll.ts";
import { slotInReading } from "./research.ts";
import { type AnnotationSession, editable, type SlotState } from "./session.ts";
import { shapeCaption, showsLabelsOnShapes, useReaderLabelsOnShapes } from "./shapeLabels.ts";
import { newShapeInfo, type RepeatReading, regionTasksOf } from "./tasks.ts";

const addMessage = defineMessage<{ label: string }>({
  id: "shapes.undo.add",
  defaultMessage: "Draw {label}",
});
const changeMessage = defineMessage<{ label: string }>({
  id: "shapes.undo.change",
  defaultMessage: "Edit {label}",
});
const removeMessage = defineMessage<{ label: string }>({
  id: "shapes.undo.remove",
  defaultMessage: "Delete {label}",
});
const relabelMessage = defineMessage<{ label: string }>({
  id: "shapes.undo.relabel",
  defaultMessage: "Relabel as {label}",
});
const adoptMessage = defineMessage<{ label: string }>({
  id: "shapes.undo.adopt",
  defaultMessage: "Use the proposed {label}",
});
const adoptAllMessage = defineMessage<{ count: number }>({
  id: "shapes.undo.adoptAll",
  defaultMessage: "{count, plural, one {Use # proposed shape} other {Use # proposed shapes}}",
});
const holeMessage = defineMessage<{ label: string }>({
  id: "shapes.undo.hole",
  defaultMessage: "Cut a hole in {label}",
});
const keyframeMessage = defineMessage<{ label: string }>({
  id: "shapes.undo.keyframe",
  defaultMessage: "Keyframe {label}",
});
const outOfViewMessage = defineMessage<{ label: string }>({
  id: "shapes.undo.outOfView",
  defaultMessage: "{label} out of view",
});
const copyMessage = defineMessage<{ count: number; frame: number }>({
  id: "shapes.undo.copy",
  defaultMessage: "Copy {count, plural, one {# shape} other {# shapes}} of frame {frame}",
});

/**
 * The track a shape's payload follows on a video (`specs/annotation/payload-v1` `track`): the
 * one it names, else the one its own annotation `id` starts.
 */
export function trackOf(value: unknown, id: string): string {
  const track = (value as AnnotationPayload | undefined)?.track;
  return typeof track === "string" ? track : id;
}

/**
 * Whether a shape's payload marks its track out of view from its frame (`outside`, volume-v1
 * §8): such a keyframe is not drawn, and statistics do not count it.
 */
export function outOfView(value: unknown): boolean {
  return (value as AnnotationPayload | undefined)?.outside === true;
}

/**
 * A tracked shape shown between two keyframes or held after one, and what a keyframe there takes
 * from it.
 */
interface ShownTween {
  readonly entry: ShapeTask;
  readonly target: Target;
  readonly track: string;
  /** The payload of the keyframe before it (its body: label and measurements). */
  readonly value: AnnotationPayload;
}

/** The tool the reader armed: a geometry task and one of its labels, or a polygon's hole tool. */
export interface ArmedTool {
  readonly taskId: string;
  readonly labelId: string;
  /** Cutting a hole into this shape (its slot key) rather than drawing a new one. */
  readonly hole?: string;
}

/** A geometry task's type, resolved: its shape tool and checked config. */
export interface ShapeTask {
  readonly task: Task;
  readonly type: AnnotationTypePlugin & {
    readonly shape: NonNullable<AnnotationTypePlugin["shape"]>;
  };
  readonly labels: readonly ShapeLabel[];
}

/** The geometry tasks of a manifest, by ID, with their labels in the colours chosen here. */
export function shapeTasks(
  manifest: Manifest | undefined,
  registry: PluginRegistry,
  colours?: LabelColours,
): ReadonlyMap<string, ShapeTask> {
  const tasks = new Map<string, ShapeTask>();
  for (const task of manifest?.tasks ?? []) {
    const type = registry.annotationType(task.type);
    if (!type?.shape) continue;
    const config = type.config.validate(task.config ?? {});
    tasks.set(task.id, {
      task,
      type: type as ShapeTask["type"],
      labels: config.ok ? withColours(type.shape.labels(config.value), colours?.[task.id]) : [],
    });
  }
  return tasks;
}

/** The selector of a shape slot's value, if it is a payload with one. */
export function selectorOf(value: unknown): Selector | undefined {
  const selector = (value as AnnotationPayload | undefined)?.selector;
  return selector?.geometry ? selector : undefined;
}

/** The label ID of a shape slot's value. */
export function labelOf(entry: ShapeTask, value: unknown): string | undefined {
  const body = (value as AnnotationPayload | undefined)?.body;
  return body ? entry.type.shape.label(body as never) : undefined;
}

/**
 * The ground truth of `taskIds` on target `targetId` among `annotations` that the reader leaves
 * as it is, and accepts by submitting: none of their shapes stands for it, and they did not delete
 * it (`settled` holds both).
 */
export function groundTruthLeft(
  annotations: readonly OpenedAnnotation[],
  taskIds: readonly string[],
  targetId: string,
  settled: ReadonlySet<string>,
): OpenedAnnotation[] {
  return annotations.filter(
    ({ row, payload }) =>
      payload !== undefined &&
      isGroundTruth(row) &&
      row.deletedAt === null &&
      row.target.id === targetId &&
      taskIds.includes(row.task.split("@")[0] ?? "") &&
      !settled.has(row.id),
  );
}

/** One shape of the task panel's list: the reader's own, or ground truth still as it came. */
export interface ListedShape {
  /** Its key in the viewer's layer: a slot key, or `saved|<annotation ID>` for ground truth. */
  readonly key: string;
  /** Its annotation ID. */
  readonly id: string;
  /** Its payload. */
  readonly value: unknown;
  /** The reader's slot; absent on ground truth none of their shapes stands for. */
  readonly state?: SlotState;
  /**
   * What identifies its row: a copy takes over the row of the ground truth it was made from, so
   * the row's controls keep the focus when a relabel by keyboard makes the copy.
   */
  readonly row: string;
}

/** The key in the viewer's layer of a saved annotation that is no slot of the reader's. */
const savedKey = (id: string) => `saved|${id}`;

/**
 * A task's shapes on one target as one list: the reader's (`own`, in slot order) and the ground
 * truth (`truth`) they left as it is (not in `settled`). A copy the reader made keeps the place of the
 * shape it was made from, so changing one never moves its row; what they drew comes after.
 */
export function listShapes(
  own: readonly (readonly [string, SlotState])[],
  truth: readonly OpenedAnnotation[],
  settled: ReadonlySet<string>,
): ListedShape[] {
  const mine = own.map(([key, state]) => {
    return { key, id: state.id, value: state.value, state, row: key };
  });
  if (truth.length === 0) return mine;
  const places = new Map(truth.map(({ row }, index) => [row.id, index]));
  const placeOf = (state: SlotState) =>
    Math.min(truth.length, ...(state.derivedFrom ?? []).map((id) => places.get(id) ?? Infinity));
  const left = truth.flatMap(({ row, payload }, at) =>
    settled.has(row.id) || !selectorOf(payload)
      ? []
      : [{ at, shape: { key: savedKey(row.id), id: row.id, value: payload, row: row.id } }],
  );
  // Two of the reader's shapes may name one ground truth: the first has its row.
  const rows = new Set<string>();
  const copies = mine.map((shape) => {
    const at = placeOf(shape.state);
    const original = truth[at]?.row.id;
    if (original === undefined) return { at, shape };
    const row = rows.has(original) ? shape.row : original;
    rows.add(original);
    return { at, shape: { ...shape, row } };
  });
  return [...left, ...copies].sort((a, b) => a.at - b.at).map(({ shape }) => shape);
}

/** What a shape slot's value measured, for types that measure. */
export function measurementsOf(entry: ShapeTask, value: unknown): Measurements | undefined {
  const body = (value as AnnotationPayload | undefined)?.body;
  return body ? entry.type.shape.measurements?.(body as never) : undefined;
}

/** A body of `entry`'s type with label `label` and `measurements`. */
const bodyWith = (entry: ShapeTask, label: string, measurements: Measurements | undefined) =>
  entry.type.shape.body(label, measurements);

export interface WorkspaceShapes {
  readonly layer: ShapeLayer;
  readonly tool: ArmedTool | null;
  readonly tasks: ReadonlyMap<string, ShapeTask>;
  arm(taskId: string, labelId?: string): void;
  disarm(): void;
  /**
   * Deletes a shape for the reader, on the undo stack: one of theirs, with the ground truth it
   * stands for, or ground truth itself. The ground truth stays for everyone else; the reader's
   * dismissal of it is what the server keeps (`dismissed.ts`).
   */
  remove(key: string): void;
  select(key: string | null): void;
  /**
   * Gives a shape of the reader's another label of its task, on the undo stack; of ground truth,
   * makes their own copy with that label.
   */
  relabel(key: string, labelId: string): void;
  /**
   * Arms the hole tool on one of the reader's polygons, or on a ground-truth one, whose copy the
   * hole then goes in (pressed again: puts it down).
   */
  cutHole(key: string): void;
  /**
   * Settles a shape's conflict (`session.resolve`); taking the saved version also drops a hole
   * in progress into it, drawn against the outline the reader gave up.
   */
  resolve(key: string, choice: "mine" | "theirs"): void;
  /**
   * Brings a saved shape (a processor's proposal) on screen: its image for a pixel selector on an
   * image of the open series, else its slice in every view that can move there.
   */
  reveal(annotation: OpenedAnnotation): void;
  /** Selects shape `key` (its key in the layer) and brings it on screen, as `reveal` does. */
  focus(key: string): void;
  /** Places the armed shape at the centre of a view (the keyboard's way to draw). */
  place(): boolean;
  /** The reader's shapes (slot keys) still missing a required region-level answer. */
  readonly pending: ReadonlySet<string>;
  /**
   * Takes a processor's shape over as the reader's own (a new shape of its task on its target,
   * with its label and selector, `derivedFrom` naming it), on the undo stack, selected.
   */
  adopt(proposal: OpenedAnnotation): void;
  /**
   * Takes every one of `proposals` over at once, as `adopt` does each (the ones already taken
   * are skipped), in one step of the undo stack: a processor's or another member's whole
   * outline set of an image becomes the reader's starting point with one action. With
   * `replace` (another member's work), it replaces what the reader had for the same structures
   * (`replaceOnUseAll`): the ground truth's outlines give way and their own copies go, in the
   * same step.
   */
  adoptAll(proposals: readonly OpenedAnnotation[], options?: { replace?: boolean }): void;
  /** Proposals the reader's shapes were taken from: listed as such, no longer drawn. */
  readonly taken: ReadonlySet<string>;
  /**
   * The ground truth of `taskIds` on target `targetId` the reader left as it is, neither changed
   * nor deleted: what they accept when they submit (`acceptGroundTruth`).
   */
  groundTruthLeft(taskIds: readonly string[], targetId: string): OpenedAnnotation[];
  /**
   * The shapes of task `taskId` on target `targetId` as the task panel lists them: the reader's
   * (`own`) and the ground truth none of them stands for (`listShapes`).
   */
  listed(
    taskId: string,
    targetId: string,
    own: readonly (readonly [string, SlotState])[],
  ): ListedShape[];
  /**
   * Makes each of `shapes` (ground truth the reader left as it is) a shape of the reader's, its
   * copy naming it in `derivedFrom`, so their submitted reading is whole: what they did not
   * change, they accepted. Returns the new slots' keys, to submit with the rest.
   */
  acceptGroundTruth(shapes: readonly OpenedAnnotation[]): string[];
  /**
   * Adds a shape of the reader's with label `labelId` of task `taskId` on `target` at
   * `selector`, on the undo stack, selected: a kept AI assist proposal. False when the
   * reader cannot draw now.
   */
  addShape(taskId: string, labelId: string, target: Target, selector: Selector): boolean;
  /**
   * The video frame on screen that task `taskId`'s shapes go on: undefined without a video on
   * screen, null off the task's annotated frames.
   */
  frameOf(taskId: string): number | null | undefined;
  /**
   * Copies the reader's shapes `keys` (on one earlier frame) to video frame `frame`, each on
   * its track, as one undo step; shapes whose track has a keyframe there already are left out.
   */
  copyToFrame(keys: readonly string[], frame: number): void;
  /**
   * The reader's tracked shapes shown interpolated or held on the frame on screen, by their
   * key in the layer: their task and track.
   */
  readonly interpolated: ReadonlyMap<string, { readonly taskId: string; readonly track: string }>;
  /**
   * Marks the reader's interpolated or held shape `key` out of view from the frame on screen:
   * a keyframe of its track there with `outside`, one undo step.
   */
  outOfView(key: string): void;
}

type RegionAnswers = ReturnType<AnnotationSession["regionsOf"]>;

export interface ShapesOptions {
  readonly session: AnnotationSession;
  readonly manifest: Manifest | undefined;
  readonly registry: PluginRegistry;
  /** The patient's annotations, opened. */
  readonly annotations: readonly OpenedAnnotation[] | undefined;
  readonly userId: string;
  /** Opinions mode shows others' submitted shapes; annotate mode only the reader's. */
  readonly opinions: boolean;
  readonly canWrite: boolean;
  /** Tasks only other people annotate (`assigned.ts`): shown, never changed here. */
  readonly others?: ReadonlyMap<string, AssignedTo> | undefined;
  /** The open series: the only one shapes are drawn on. */
  readonly seriesId: string | undefined;
  /** The image of the open series the task panel shows. */
  readonly image: string | undefined;
  readonly onImage: (seriesId: string, assetId: string) => void;
  readonly undo: UndoStack;
  /** The open item's path, for the show-if conditions of region-level tasks. */
  readonly path?: TargetPath;
  /** A picture's calibration (mm per pixel), from its series' metadata. */
  readonly calibration?: (assetId: string, frame: number) => number | undefined;
  /** Sets or removes a calibration; absent when the reader may not (no upload permission). */
  readonly calibrate?: ShapeLayer["calibrate"];
  /** A picture's display transform, from its series' metadata. */
  readonly transform?: ShapeLayer["transform"];
  /** Sets or removes a display transform; absent when the reader may not (no upload permission). */
  readonly setTransform?: ShapeLayer["setTransform"];
  /** The proposals and ground truth the reader dismissed: ground truth they deleted is gone. */
  readonly dismissed?: DismissedProposals;
  /** The label colours chosen on this device (`useLabelColours`). */
  readonly colours?: LabelColours;
  /**
   * A session's final state previewed from the item's history (`history.ts`): these shapes show
   * read-only in place of the annotations they are states of.
   */
  readonly preview?: readonly OpenedAnnotation[] | undefined;
  /** The open series' video player: tracked shapes show interpolated on its frame. */
  readonly player?: PlayerPosition;
  /** The second reading on screen (hidden repeat items): its shapes alone are the reader's. */
  readonly repeat?: RepeatReading;
}

export function useWorkspaceShapes({
  session,
  manifest,
  registry,
  annotations,
  userId,
  opinions,
  canWrite,
  others,
  seriesId,
  image,
  onImage,
  undo,
  path,
  calibration,
  calibrate,
  transform,
  setTransform,
  dismissed,
  colours,
  preview,
  player,
  repeat,
}: ShapesOptions): WorkspaceShapes {
  const intl = useIntl();
  const [tool, setTool] = useState<ArmedTool | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  // The mesh region brush, kept from task to task and item to item on this page.
  const [brush, setBrush] = useState<RegionBrush>({ size: REGION_BRUSH_SIZE, erase: false });
  // Undo commands follow a shape through deletions and redraws, which give it a new key.
  const [handles] = useState(() => new Map<string, { key: string }>());
  const [placers] = useState(() => new ShapePlacers());
  const [revealers] = useState(() => new ShapeRevealers());
  const [slices] = useState(() => new ViewSlices());
  const allSlots = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  // The page keeps every reading's slots: the reading on screen alone is the reader's here.
  const slots = useMemo(
    (): ReadonlyMap<string, SlotState> =>
      new Map([...allSlots].filter(([, state]) => slotInReading(state.info, repeat))),
    [allSlots, repeat],
  );
  /** A new shape's slot: in a second reading, of `reading` 2. */
  const shapeInfo = (of: Manifest, task: Task, target: Target, id: string) =>
    newShapeInfo(
      of,
      task,
      target,
      id,
      repeat && target.id === repeat.target && repeat.tasks.includes(task.id) ? 2 : undefined,
    );
  const kept = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSketches(),
  );
  const tasks = useMemo(
    () => shapeTasks(manifest, registry, colours),
    [manifest, registry, colours],
  );
  const drawing = canWrite && !opinions;
  // The video frame on screen (read as text, so playback re-renders only when it changes):
  // tracked shapes show interpolated there.
  const subscribePlayer = useMemo(
    () => (listener: () => void) => player?.subscribe(listener) ?? (() => {}),
    [player],
  );
  const onScreen = useSyncExternalStore(subscribePlayer, () => {
    const position = player?.at(seriesId);
    return position ? `${position.assetId}|${position.frame}` : "";
  });
  /** The frame on screen that task `entry`'s shapes go on (see `frameOf`). */
  const frameFor = (entry: ShapeTask | undefined): number | null | undefined => {
    const position = player?.at(seriesId);
    if (!position || !entry) return undefined;
    return annotatedFrame(position, entry.task.frameRate);
  };

  const name = (text: Name) => (typeof text === "string" ? text : "…");
  // Labels drawn on closed shapes (`shapeLabels.ts`): the reader's choice, else each task's.
  const labelsOnShapes = useReaderLabelsOnShapes();
  // Redraw strokes on a polygon follow the image's edges (`magnetic.ts`).
  const magnetic = useMagneticRedraw();
  const labelInfo = (entry: ShapeTask, labelId: string | undefined) => {
    const label = entry.labels.find(({ id }) => id === labelId);
    const shown = label ? name(label.name) : (labelId ?? "");
    // Tasks whose labels show on the shapes: the label's short text at each shape's centre.
    const caption =
      labelId !== undefined && showsLabelsOnShapes(entry.task, labelsOnShapes)
        ? shapeCaption(labelId, shown)
        : undefined;
    return { color: label?.color ?? "#ffffff", name: shown, caption };
  };

  // Shapes whose required region tasks are not all answered: marked in the list and the viewer.
  const pending = useMemo((): ReadonlySet<string> => {
    if (!manifest?.tasks.some((task) => task.level === "region")) return new Set();
    const parents = regionParents(slots).filter((parent) => tasks.has(parent.taskId));
    const context = {
      items: manifest.tasks,
      path: path ?? {},
      answer: slotAnswers(manifest, registry, slots),
    };
    const tasksOf = (taskId: string) =>
      regionTasksOf(manifest, taskId).filter((task) => isRegionField(task, registry));
    return new Set(
      missingRegions(tasksOf, registry, slots, parents, context).map(({ parent }) => parent.key),
    );
  }, [manifest, registry, slots, tasks, path]);

  // Proposals the reader's live shapes were taken from (in this session or saved).
  const taken = useMemo((): ReadonlySet<string> => {
    const ids = new Set<string>();
    for (const state of slots.values()) {
      if (state.info.shape === undefined || state.value === undefined) continue;
      for (const id of state.derivedFrom ?? []) ids.add(id);
    }
    return ids;
  }, [slots]);

  // Ground truth that is not on screen any more: a shape of the reader's stands for it, or they
  // deleted it.
  const dismissedIds = dismissed?.ids;
  const settled = useMemo(
    (): ReadonlySet<string> => (dismissedIds ? new Set([...taken, ...dismissedIds]) : taken),
    [taken, dismissedIds],
  );

  // "Hide processor proposals" (`proposalsHidden.ts`) takes their shapes off the viewer too.
  const proposalsOff = useProposalsHidden();
  // The members whose work the reader looks at ("Others' work", the eye of their row).
  const othersOn = useOthersShown();
  const [shapes, tweens] = useMemo((): [Shape[], ReadonlyMap<string, ShownTween>] => {
    const list: Shape[] = [];
    const held = new Set<string>();
    // Shapes on the video on screen, as keyframes of their tracks.
    const [assetOnScreen, frameText] = onScreen.split("|");
    const keyframes: Keyframe<{
      readonly shape: Shape;
      readonly entry: ShapeTask;
      readonly value: AnnotationPayload;
    }>[] = [];
    const keyframe = (shape: Shape, entry: ShapeTask, value: unknown, id: string, by: string) => {
      const selector = framedSelector(shape.selector);
      if (!selector || !onScreen) return;
      const on = shape.target.id === seriesId || shape.target.id === assetOnScreen;
      if (!on) return;
      keyframes.push({
        track: trackOf(value, id),
        group: `${entry.task.id}|${shape.target.kind}:${shape.target.id}|${by}`,
        selector,
        ...(outOfView(value) && { outside: true }),
        item: { shape, entry, value: value as AnnotationPayload },
      });
    };
    // A previewed state replaces the annotation's own, read-only.
    const previewed = new Set((preview ?? []).map(({ row }) => row.id));
    for (const { row, payload } of preview ?? []) {
      const entry = tasks.get(row.task.split("@")[0] ?? "");
      const selector = selectorOf(payload);
      if (!entry || !selector) continue;
      // A keyframe out of view is no shape on screen.
      if (outOfView(payload)) continue;
      const label = labelInfo(entry, labelOf(entry, payload));
      const measurements = measurementsOf(entry, payload);
      list.push({
        kind: shapeKind(entry.type.shape),
        ...(measurements && { measurements }),
        key: `preview|${row.id}`,
        taskId: entry.task.id,
        target: row.target as Target,
        selector,
        color: label.color,
        label: label.name,
        ...(label.caption !== undefined && { caption: label.caption }),
        editable: false,
        own: true,
      });
    }
    for (const id of previewed) held.add(id);
    for (const [key, state] of slots) {
      if (state.info.shape === undefined) continue;
      if (previewed.has(state.id)) continue;
      held.add(state.id);
      if (state.server) held.add(state.server.id);
      const entry = tasks.get(state.info.taskId);
      const selector = selectorOf(state.value);
      if (!entry || !selector) continue;
      const label = labelInfo(entry, labelOf(entry, state.value));
      const measurements = measurementsOf(entry, state.value);
      const shape: Shape = {
        key,
        taskId: entry.task.id,
        target: state.info.target as Target,
        selector,
        color: label.color,
        label: label.name,
        ...(label.caption !== undefined && { caption: label.caption }),
        editable: drawing && !others?.has(entry.task.id) && editable(state),
        own: true,
        kind: shapeKind(entry.type.shape),
        ...(measurements && { measurements }),
        ...(drawing && pending.has(key) && { pending: true }),
      };
      if (!outOfView(state.value)) list.push(shape);
      keyframe(shape, entry, state.value, state.id, "own");
    }
    // In opinions mode, a task's several readers' shapes show each in its reader's colour.
    const colours = readerColours(annotations ?? []);
    for (const opened of annotations ?? []) {
      const { row, payload } = opened;
      if (held.has(row.id) || row.deletedAt !== null) continue;
      const entry = tasks.get(row.task.split("@")[0] ?? "");
      const selector = selectorOf(payload);
      if (!entry || !selector) continue;
      const actor = row.provenance.actor;
      const own =
        actor.kind === "user" && actor.id === userId && !isConsensus(row) && !isImported(row);
      // Processors' proposals show while annotating too, until the reader takes one over;
      // they open only with their processor's signature.
      // Ground truth (a dataset's imported shapes, `ygg annotate`, or a processor's that its
      // task accepts as they are, `autoAccept`) is the task's starting point for everyone:
      // drawn as answers, never as proposals, and the reader's first edit of one makes their
      // own copy of it (`copyOnEdit`).
      const reference = isGroundTruth(row);
      const proposal = actor.kind === "processor" && !reference;
      // Another member's submitted work the reader asked to see while annotating (the eye of
      // their row in "Others' work"): drawn dashed, read-only, beside the reader's own.
      const looked =
        !own &&
        actor.kind === "user" &&
        row.status === "submitted" &&
        othersOn.has(shownKey(row.target.id, actor.id));
      const shown = reference
        ? !settled.has(row.id)
        : proposal
          ? !proposalsOff && (opinions || !taken.has(row.id))
          : // Others' drafts are theirs alone; their submitted work shows among the opinions,
            // until the reader builds on it (`derive: "any"`): then their own copy stands for it.
            own || ((opinions || looked) && row.status !== "draft" && !taken.has(row.id));
      if (!shown) continue;
      const label = labelInfo(entry, labelOf(entry, payload));
      const byReader = opinions && (entry.task.readers ?? 1) > 1 && !isConsensus(row);
      const measurements = measurementsOf(entry, payload);
      const shape: Shape = {
        kind: shapeKind(entry.type.shape),
        ...(measurements && { measurements }),
        key: savedKey(row.id),
        taskId: entry.task.id,
        target: row.target as Target,
        selector,
        color: (byReader && colours.get(readerKey(row))) || label.color,
        label: label.name,
        ...(label.caption !== undefined && { caption: label.caption }),
        editable: reference && drawing && !others?.has(entry.task.id),
        // Drawn as an answer (solid), not as someone else's opinion.
        own: own || reference,
        ...(proposal && { proposal: true }),
      };
      if (!outOfView(payload)) list.push(shape);
      keyframe(shape, entry, payload, row.id, isConsensus(row) ? "consensus" : readerKey(row));
    }
    // Between two keyframes of a track, on the frames its task annotates, the shape
    // interpolated, or after its last keyframe held there: the reader's own move or reshape it
    // into a keyframe there, or mark it out of view.
    const tweens = new Map<string, ShownTween>();
    if (keyframes.length > 0) {
      const frame = Number(frameText);
      const position = player?.at(seriesId);
      for (const tween of tweensAt(keyframes, frame)) {
        const { shape, entry, value } = tween.from;
        if (annotatedFrame(position ?? null, entry.task.frameRate) !== frame) continue;
        const key = `tween|${shape.key}|${tween.track}`;
        // What the keyframe measured is not this shape's.
        const { measurements: _measured, pending: _pending, ...shown } = shape;
        list.push({ ...shown, key, selector: tween.selector, interpolated: true });
        if (shape.own && shape.editable) {
          tweens.set(key, { entry, target: shape.target, track: tween.track, value });
        }
      }
    }
    return [list, tweens];
  }, [
    proposalsOff,
    othersOn,
    slots,
    annotations,
    tasks,
    userId,
    opinions,
    drawing,
    pending,
    taken,
    settled,
    preview,
    onScreen,
    seriesId,
    player,
    labelsOnShapes,
  ]);

  const interpolated = useMemo(
    () =>
      new Map(
        [...tweens].map(([key, { entry, track }]) => [key, { taskId: entry.task.id, track }]),
      ),
    [tweens],
  );

  /** The ground truth shape `key` shows (`saved|<id>`), while the reader left it as it is. */
  const groundTruthAt = (key: string): OpenedAnnotation | undefined => {
    if (!key.startsWith(savedKey(""))) return undefined;
    const id = key.slice(savedKey("").length);
    if (settled.has(id)) return undefined;
    const found = annotations?.find(({ row }) => row.id === id);
    const entry = found && tasks.get(found.row.task.split("@")[0] ?? "");
    return found && isGroundTruth(found.row) && entry && found.payload ? found : undefined;
  };
  /** The same, when the reader may make it theirs. */
  const referenceAt = (key: string): OpenedAnnotation | undefined =>
    drawing ? groundTruthAt(key) : undefined;

  // Shapes in progress, of tasks still in the manifest: shown wherever their target is, and
  // continued once their task's tool is armed again.
  const sketches = useMemo((): ShapeSketch[] => {
    const list: ShapeSketch[] = [];
    for (const sketch of kept.values()) {
      const entry = tasks.get(sketch.taskId);
      if (!entry || !drawing) continue;
      // A hole in progress shows with its polygon only.
      if (sketch.hole !== undefined && !slots.has(sketch.hole) && !referenceAt(sketch.hole)) {
        continue;
      }
      const label = labelInfo(entry, sketch.labelId);
      list.push({
        key: sketch.id,
        taskId: sketch.taskId,
        target: sketch.target as Target,
        geometry: sketch.geometry,
        points: sketch.points,
        ...(sketch.traced !== undefined && { traced: sketch.traced }),
        color: label.color,
        label: label.name,
        ...(sketch.hole !== undefined && { hole: sketch.hole }),
      });
    }
    return list;
  }, [kept, tasks, drawing, slots, annotations, settled]);
  /** The shape in progress of a task (one per task), or of a hole into one shape. */
  const sketchOf = (taskId: string, hole?: string) =>
    [...kept.values()].find((sketch) => sketch.taskId === taskId && sketch.hole === hole);

  const handleOf = (key: string) => {
    let handle = handles.get(key);
    if (!handle) {
      handle = { key };
      handles.set(key, handle);
    }
    return handle;
  };
  const stateOf = (handle: { key: string }): SlotState | undefined => session.get(handle.key);
  /**
   * Draws a shape again (undoing a deletion): a new annotation, under the same handle, with the
   * region answers the deleted one had.
   */
  const redraw = (
    handle: { key: string },
    info: SlotState["info"],
    value: unknown,
    regions: ReturnType<AnnotationSession["regionsOf"]> = [],
    derivedFrom?: readonly string[],
  ) => {
    if (!manifest) return;
    const entry = tasks.get(info.taskId);
    if (!entry) return;
    const id = uuidv7();
    const key = session.add(
      shapeInfo(manifest, entry.task, info.target as Target, id),
      value as object,
      derivedFrom,
    );
    session.adopt(id, regions);
    handles.delete(handle.key);
    handle.key = key;
    handles.set(key, handle);
  };

  /**
   * Copy-on-edit: the reader's first change of a dataset's shape makes a shape of theirs, the
   * change applied, whose `derivedFrom` names the dataset's; the dataset's stays as it is, no
   * longer drawn (`taken`). One step on the undo stack.
   */
  const copyOnEdit = (
    reference: OpenedAnnotation,
    change: (value: Record<string, unknown>) => Record<string, unknown>,
    label: string,
  ) => {
    const adopted = adoptedValue(reference);
    if (!manifest || !adopted) return;
    const { entry, target } = adopted;
    const value = change(adopted.value as Record<string, unknown>);
    const derivedFrom = [reference.row.id];
    const key = session.add(shapeInfo(manifest, entry.task, target, uuidv7()), value, derivedFrom);
    const handle = handleOf(key);
    const original = savedKey(reference.row.id);
    // A hole in progress into it goes on in the copy.
    for (const sketch of session.getSketches().values()) {
      if (sketch.hole === original) session.sketch({ ...sketch, hole: key });
    }
    if (tool?.hole === original) setTool({ ...tool, hole: key });
    setSelected(key);
    let regions: ReturnType<AnnotationSession["regionsOf"]> = [];
    undo.push({
      label,
      // The selection stays on the shape, whichever of the two is on screen.
      undo: () => {
        const now = stateOf(handle);
        if (!now) return;
        regions = session.regionsOf(now.id);
        const copy = handle.key;
        session.change(copy, undefined);
        setSelected((current) => (current === copy ? original : current));
      },
      redo: () => {
        redraw(handle, shapeInfo(manifest, entry.task, target, key), value, regions, derivedFrom);
        setSelected((current) => (current === original ? handle.key : current));
      },
    });
  };

  const labelText = (state: SlotState | undefined) => {
    const entry = state && tasks.get(state.info.taskId);
    return entry ? labelInfo(entry, labelOf(entry, state.value)).name : "";
  };

  /** Whether annotation `id` is ground truth. */
  const isTruth = (id: string) =>
    annotations?.some(({ row }) => row.id === id && isGroundTruth(row)) === true;
  /** Takes ground truth `ids` off the reader's image and answer, or gives it back. */
  const dismiss = (ids: readonly string[], gone: boolean) => {
    for (const id of ids) dismissed?.set(id, gone);
  };

  /** Deletes ground truth for the reader: a dismissal, one step on the undo stack. */
  const removeReference = (key: string, { row, payload }: OpenedAnnotation) => {
    if (!dismissed) return;
    const taskId = row.task.split("@")[0] ?? "";
    const entry = tasks.get(taskId);
    const change = (gone: boolean) => {
      dismiss([row.id], gone);
      logProcess({
        type: "edit",
        task: taskId,
        annotation: row.id,
        target: row.target,
        action: gone ? "remove" : "add",
        count: 1,
      });
    };
    for (const sketch of kept.values()) if (sketch.hole === key) session.dropSketch(sketch.id);
    if (tool?.hole === key) setTool(null);
    if (selected === key) setSelected(null);
    change(true);
    undo.push({
      label: intl.formatMessage(removeMessage, {
        label: entry ? labelInfo(entry, labelOf(entry, payload)).name : "",
      }),
      undo: () => change(false),
      redo: () => change(true),
    });
  };

  const remove = (key: string) => {
    const reference = referenceAt(key);
    if (reference) {
      removeReference(key, reference);
      return;
    }
    const state = session.get(key);
    if (!state || state.value === undefined || !editable(state)) return;
    const { info, value, derivedFrom } = state;
    // The ground truth it stands for goes with it, instead of coming back in its place.
    const originals = (derivedFrom ?? []).filter((id) => isTruth(id) && !dismissedIds?.has(id));
    dismiss(originals, true);
    const handle = handleOf(key);
    // The server deletes its region answers with it; undo draws both again.
    const regions = session.regionsOf(state.id);
    session.change(key, undefined);
    // A hole in progress into it goes with it.
    for (const sketch of kept.values()) if (sketch.hole === key) session.dropSketch(sketch.id);
    if (tool?.hole === key) setTool(null);
    if (selected === key) setSelected(null);
    undo.push({
      label: intl.formatMessage(removeMessage, { label: labelText(state) }),
      undo: () => {
        redraw(handle, info, value, regions, derivedFrom);
        dismiss(originals, false);
      },
      redo: () => {
        dismiss(originals, true);
        const now = stateOf(handle);
        if (now) session.change(handle.key, undefined);
      },
    });
  };

  /** The payload and task of shape `key` when it is a polygon a hole can go in. */
  const holeable = (key: string) => {
    const reference = referenceAt(key);
    const state = reference ? undefined : slots.get(key);
    if (!reference && (!state || !editable(state))) return undefined;
    const value = reference ? reference.payload : state?.value;
    const taskId = reference ? (reference.row.task.split("@")[0] ?? "") : state?.info.taskId;
    const entry = tasks.get(taskId ?? "");
    if (!entry || selectorOf(value)?.geometry?.type !== "Polygon") return undefined;
    return { entry, value };
  };
  /** The shape behind the hole tool can still take one. */
  const holeOk = tool?.hole !== undefined && holeable(tool.hole) !== undefined;
  const armedTool = useMemo((): DrawingTool | null => {
    const entry = tool && tasks.get(tool.taskId);
    if (!tool || !entry || !drawing) return null;
    if (tool.hole !== undefined && !holeOk) return null;
    const level = entry.task.level;
    if (level !== "series" && level !== "asset") return null;
    const label = labelInfo(entry, tool.labelId);
    return {
      taskId: tool.taskId,
      geometry: tool.hole !== undefined ? "Polygon" : entry.type.shape.geometry,
      kind: tool.hole !== undefined ? "polygon" : shapeKind(entry.type.shape),
      level,
      labelId: tool.labelId,
      color: label.color,
      label: label.name,
      ...(tool.hole !== undefined && { hole: tool.hole }),
      ...(entry.task.frameRate !== undefined && { frameRate: entry.task.frameRate }),
    };
  }, [tool, tasks, drawing, holeOk]);

  /** A change to a shape's payload of the reader's, on the undo stack under `label`. */
  const edit = (
    key: string,
    update: (before: object) => object,
    label: (state: SlotState) => string,
    merge?: string,
  ) => {
    const state = session.get(key);
    if (!state || state.value === undefined || !editable(state)) return;
    const before = state.value;
    const after = update(before as object);
    const handle = handleOf(key);
    session.change(key, after);
    undo.push({
      label: label(state),
      undo: () => session.change(handle.key, before),
      redo: () => session.change(handle.key, after),
      ...(merge !== undefined && { merge }),
    });
  };

  /**
   * Adds the reader's shapes `values` (each a task, target and payload) as one undo step under
   * `label`, the last one selected.
   */
  /**
   * A proposal (or another member's shape) as a shape value of the reader's: its task's entry,
   * its target and its body and selector. On a video frame its track goes with it, so the
   * proposals of one track taken over stay one track. Undefined when it cannot be taken over.
   */
  const adoptedValue = (proposal: OpenedAnnotation) => {
    const entry = tasks.get(proposal.row.task.split("@")[0] ?? "");
    const payload = proposal.payload;
    if (!entry || !payload || !selectorOf(payload)) return undefined;
    const value = {
      body: payload.body,
      selector: payload.selector,
      ...(framedSelector(payload.selector) && {
        track: trackOf(payload, proposal.row.id),
        ...(outOfView(payload) && { outside: true }),
      }),
    };
    return { entry, target: proposal.row.target as Target, value };
  };

  /**
   * What a shape taken over from `source` stands for (its `derivedFrom`): `source`, and the
   * ground truth `source` was itself made from, when another member corrected a dataset's
   * outline. The reader's copy then replaces that outline too (`taken`), instead of being drawn
   * over it.
   */
  const replacedBy = (source: OpenedAnnotation): string[] => {
    const truth = new Set(
      (annotations ?? []).filter(({ row }) => isGroundTruth(row)).map(({ row }) => row.id),
    );
    const before = source.row.provenance.derivedFrom ?? [];
    return [
      source.row.id,
      ...new Set(before.filter((id) => id !== source.row.id && truth.has(id))),
    ];
  };

  /** What taking `sources` (one member's work) over replaces: `replaceOnUseAll`. */
  const replacing = (sources: readonly OpenedAnnotation[]) => {
    const asSource = ({ row, payload }: OpenedAnnotation): Source => {
      const taskId = row.task.split("@")[0] ?? "";
      const entry = tasks.get(taskId);
      return {
        id: row.id,
        taskId,
        targetId: row.target.id,
        label: entry && payload ? labelOf(entry, payload) : undefined,
        derivedFrom: row.provenance.derivedFrom ?? [],
        groundTruth: isGroundTruth(row) && row.deletedAt === null,
      };
    };
    const author = sources[0]?.row.provenance.actor;
    const authored = new Set(
      (annotations ?? [])
        .filter(
          ({ row }) =>
            author !== undefined &&
            row.provenance.actor.kind === author.kind &&
            row.provenance.actor.id === author.id &&
            !isImported(row),
        )
        .map(({ row }) => row.id),
    );
    const own = [...slots].flatMap(([key, state]) => {
      const entry = tasks.get(state.info.taskId);
      if (!entry || state.info.shape === undefined || state.value === undefined) return [];
      if (!editable(state)) return [];
      return [
        {
          key,
          ids: state.server ? [state.id, state.server.id] : [state.id],
          taskId: state.info.taskId,
          targetId: state.info.target.id,
          label: labelOf(entry, state.value),
          derivedFrom: state.derivedFrom ?? [],
        },
      ];
    });
    return replaceOnUseAll(sources.map(asSource), (annotations ?? []).map(asSource), authored, own);
  };

  const addAll = (
    values: readonly {
      entry: ShapeTask;
      target: Target;
      value: object;
      derivedFrom?: readonly string[];
    }[],
    label: string,
    replacing: readonly string[] = [],
  ) => {
    if (!manifest || (values.length === 0 && replacing.length === 0)) return;
    // The reader's shapes the new ones replace go first, in the same undo step.
    const gone = replacing.flatMap((key) => {
      const state = session.get(key);
      if (!state || state.value === undefined || !editable(state)) return [];
      const { info, value, derivedFrom } = state;
      const regions = session.regionsOf(state.id);
      session.change(key, undefined);
      for (const sketch of kept.values()) if (sketch.hole === key) session.dropSketch(sketch.id);
      if (tool?.hole === key) setTool(null);
      return [{ handle: handleOf(key), info, value, derivedFrom, regions }];
    });
    const added = values.map(({ entry, target, value, derivedFrom }) => {
      const key = session.add(
        shapeInfo(manifest, entry.task, target, uuidv7()),
        value,
        derivedFrom,
      );
      return {
        entry,
        target,
        value,
        derivedFrom,
        handle: handleOf(key),
        regions: [] as RegionAnswers,
      };
    });
    setSelected(added.at(-1)?.handle.key ?? null);
    undo.push({
      label,
      undo: () => {
        for (const item of added) {
          const now = stateOf(item.handle);
          if (!now) continue;
          item.regions = session.regionsOf(now.id);
          session.change(item.handle.key, undefined);
        }
        for (const item of gone) {
          redraw(item.handle, item.info, item.value, item.regions, item.derivedFrom);
        }
      },
      redo: () => {
        for (const item of gone) {
          const now = stateOf(item.handle);
          if (!now) continue;
          item.regions = session.regionsOf(now.id);
          session.change(item.handle.key, undefined);
        }
        for (const item of added) {
          redraw(
            item.handle,
            shapeInfo(manifest, item.entry.task, item.target, item.handle.key),
            item.value,
            item.regions,
            item.derivedFrom,
          );
        }
      },
    });
  };

  /** The reader moved or reshaped an interpolated shape: a keyframe of its track there. */
  const keyframeAt = (tween: ShownTween, selector: Selector, measurements?: Measurements) => {
    const { entry, value } = tween;
    const label = labelOf(entry, value);
    const body =
      entry.type.shape.measurements && label !== undefined
        ? bodyWith(entry, label, measurements)
        : value.body;
    // (The keyframe before a shown tween is in view: no `outside` to carry.)
    addAll(
      [{ entry, target: tween.target, value: { body, selector, track: tween.track } }],
      intl.formatMessage(keyframeMessage, { label: labelInfo(entry, label).name }),
    );
  };

  /**
   * Brings a shape on screen: its image for a pixel selector on an image of the open series, else
   * its slice in every view that can move there.
   */
  const show = (target: Target, selector: Selector | undefined) => {
    if (!selector) return;
    if (selector.space === "pixel") {
      if (target.kind === "asset" && seriesId) onImage(seriesId, target.id);
      return;
    }
    revealers.reveal(selector);
  };

  /**
   * Selects shape `key`. An outline the reader may change (a polygon or freehand task's) arms
   * the outline tool on its task and label at once: an outline is selected to be fixed, and that
   * tool both moves its corners and redraws a stretch of it (`ShapeOverlay`). A hole in progress
   * keeps its tool.
   */
  const choose = (key: string | null) => {
    setSelected(key);
    if (key === null || !drawing || tool?.hole !== undefined) return;
    const reference = referenceAt(key);
    const state = reference ? undefined : session.get(key);
    if (!reference && (!state || state.value === undefined || !editable(state))) return;
    const entry = tasks.get(
      reference ? (reference.row.task.split("@")[0] ?? "") : (state?.info.taskId ?? ""),
    );
    if (!entry || shapeKind(entry.type.shape) !== "polygon") return;
    const labelId = labelOf(entry, reference ? reference.payload : state?.value);
    if (labelId !== undefined) setTool({ taskId: entry.task.id, labelId });
  };

  const layer: ShapeLayer = {
    shapes,
    tool: armedTool,
    series: drawing ? (seriesId ?? null) : null,
    selected,
    select: choose,
    sketches,
    sketch: (target, geometry, points, traced) => {
      if (!tool || !tasks.has(tool.taskId)) return;
      const current = sketchOf(tool.taskId, tool.hole);
      if (points === null || points.length === 0) {
        if (current) session.dropSketch(current.id);
        return;
      }
      // A new shape of the task elsewhere replaces the one left there.
      const same = current && current.target.id === target.id && current.geometry === geometry;
      if (current && !same) session.dropSketch(current.id);
      session.sketch({
        id: same ? current.id : uuidv7(),
        taskId: tool.taskId,
        target,
        labelId: tool.labelId,
        geometry,
        points,
        ...(traced !== undefined && traced.length > 0 && { traced }),
        ...(tool.hole !== undefined && { hole: tool.hole }),
      });
    },
    add: (target, selector, measurements) => {
      const entry = tool && tasks.get(tool.taskId);
      if (!manifest || !entry || !tool) return;
      const payload = { body: bodyWith(entry, tool.labelId, measurements), selector };
      // Finishing the shape in progress: the shape takes its annotation ID (and device draft).
      const current = sketchOf(tool.taskId);
      const id = current && current.target.id === target.id ? current.id : uuidv7();
      if (current && current.id !== id) session.dropSketch(current.id);
      const key = session.add(shapeInfo(manifest, entry.task, target, id), payload);
      const handle = handleOf(key);
      setSelected(key);
      // Region answers given meanwhile go and come back with the shape.
      let regions: ReturnType<AnnotationSession["regionsOf"]> = [];
      undo.push({
        label: intl.formatMessage(addMessage, { label: labelInfo(entry, tool.labelId).name }),
        undo: () => {
          const now = stateOf(handle);
          if (!now) return;
          regions = session.regionsOf(now.id);
          session.change(handle.key, undefined);
        },
        redo: () => redraw(handle, shapeInfo(manifest, entry.task, target, key), payload, regions),
      });
    },
    change: (key, selector, measurements, how) => {
      const reference = referenceAt(key);
      if (reference) {
        const entry = tasks.get(reference.row.task.split("@")[0] ?? "");
        const label = entry && labelOf(entry, reference.payload);
        copyOnEdit(
          reference,
          (before) =>
            entry?.type.shape.measurements && label !== undefined
              ? { ...before, selector, body: bodyWith(entry, label, measurements) }
              : { ...before, selector },
          intl.formatMessage(changeMessage, {
            label: entry ? labelInfo(entry, label).name : "",
          }),
        );
        return;
      }
      const tween = tweens.get(key);
      if (tween) {
        if (drawing) keyframeAt(tween, selector, measurements);
        return;
      }
      edit(
        key,
        (before) => {
          const state = session.get(key);
          const entry = state && tasks.get(state.info.taskId);
          const label = entry && labelOf(entry, before);
          // Measured again with the new outline (types that measure).
          return entry?.type.shape.measurements && label !== undefined
            ? { ...before, selector, body: bodyWith(entry, label, measurements) }
            : { ...before, selector };
        },
        (state) => intl.formatMessage(changeMessage, { label: labelText(state) }),
        how === "nudge" ? `nudge:${key}` : undefined,
      );
    },
    cut: (key, selector) => {
      const reference = referenceAt(key);
      if (reference) {
        // The hole is part of the copy: its sketch and the tool go first, not over to the copy.
        for (const sketch of kept.values()) if (sketch.hole === key) session.dropSketch(sketch.id);
        const adopted = adoptedValue(reference);
        const label = adopted && labelOf(adopted.entry, adopted.value);
        copyOnEdit(
          reference,
          (before) => ({ ...before, selector }),
          intl.formatMessage(holeMessage, {
            label: adopted ? labelInfo(adopted.entry, label).name : "",
          }),
        );
        setTool(null);
        return;
      }
      edit(
        key,
        (before) => ({ ...before, selector }),
        (state) => intl.formatMessage(holeMessage, { label: labelText(state) }),
      );
      // The hole is part of the shape now: its sketch goes, and so does the tool.
      const state = session.get(key);
      const sketch = state && sketchOf(state.info.taskId, key);
      if (sketch) session.dropSketch(sketch.id);
      setTool(null);
    },
    remove,
    disarm: () => setTool(null),
    magnetic,
    brush,
    setBrush: (change) => setBrush((before) => ({ ...before, ...change })),
    placers,
    revealers,
    slices,
    image,
    onImage,
    ...(calibration && { calibration }),
    ...(calibrate && drawing && { calibrate }),
    ...(transform && { transform }),
    ...(setTransform && { setTransform }),
  };

  return {
    layer,
    tool: armedTool ? tool : null,
    tasks,
    arm: (taskId, labelId) => {
      const entry = tasks.get(taskId);
      // The label asked for, else the one armed, else the one used last (from item to item).
      const label =
        labelId ??
        (tool?.taskId === taskId ? tool.labelId : (lastLabel(taskId) ?? entry?.labels[0]?.id));
      if (entry && label) setTool({ taskId, labelId: label });
    },
    disarm: () => setTool(null),
    remove,
    select: choose,
    relabel: (key, labelId) => {
      const reference = referenceAt(key);
      if (reference) {
        const entry = tasks.get(reference.row.task.split("@")[0] ?? "");
        if (!entry?.labels.some(({ id }) => id === labelId)) return;
        if (labelOf(entry, reference.payload) === labelId) return;
        copyOnEdit(
          reference,
          (before) => ({
            ...before,
            body: bodyWith(entry, labelId, measurementsOf(entry, reference.payload)),
          }),
          intl.formatMessage(relabelMessage, { label: labelInfo(entry, labelId).name }),
        );
        return;
      }
      const state = session.get(key);
      const entry = state && tasks.get(state.info.taskId);
      if (!state || !entry?.labels.some(({ id }) => id === labelId)) return;
      if (labelOf(entry, state.value) === labelId) return;
      edit(
        key,
        (before) => ({
          ...before,
          body: bodyWith(entry, labelId, measurementsOf(entry, before)),
        }),
        () => intl.formatMessage(relabelMessage, { label: labelInfo(entry, labelId).name }),
      );
    },
    cutHole: (key) => {
      const shape = drawing ? holeable(key) : undefined;
      if (!shape) return;
      const { entry, value } = shape;
      if (tool?.hole === key) {
        setTool(null);
        return;
      }
      setSelected(key);
      setTool({ taskId: entry.task.id, labelId: labelOf(entry, value) ?? "", hole: key });
    },
    resolve: (key, choice) => {
      const state = session.get(key);
      session.resolve(key, choice);
      const now = session.get(key);
      if (!state?.conflict || !now || now.value === state.value) return;
      for (const sketch of kept.values()) if (sketch.hole === key) session.dropSketch(sketch.id);
      if (tool?.hole === key) setTool(null);
    },
    place: () => placers.place(),
    reveal: ({ row, payload }) => show(row.target, selectorOf(payload)),
    focus: (key) => {
      choose(key);
      const state = session.get(key);
      if (state) {
        show(state.info.target, selectorOf(state.value));
        return;
      }
      const truth = groundTruthAt(key);
      if (truth) show(truth.row.target, selectorOf(truth.payload));
    },
    addShape: (taskId, labelId, target, selector) => {
      const entry = tasks.get(taskId);
      if (!manifest || !entry || !drawing) return false;
      if (!entry.labels.some(({ id }) => id === labelId)) return false;
      const value = { body: bodyWith(entry, labelId, undefined), selector };
      const key = session.add(shapeInfo(manifest, entry.task, target, uuidv7()), value);
      const handle = handleOf(key);
      setSelected(key);
      let regions: ReturnType<AnnotationSession["regionsOf"]> = [];
      undo.push({
        label: intl.formatMessage(addMessage, { label: labelInfo(entry, labelId).name }),
        undo: () => {
          const now = stateOf(handle);
          if (!now) return;
          regions = session.regionsOf(now.id);
          session.change(handle.key, undefined);
        },
        redo: () => redraw(handle, shapeInfo(manifest, entry.task, target, key), value, regions),
      });
      return true;
    },
    frameOf: (taskId) => frameFor(tasks.get(taskId)),
    interpolated,
    outOfView: (key) => {
      const tween = tweens.get(key);
      const shown = shapes.find((shape) => shape.key === key);
      if (!tween || !shown || !drawing) return;
      const { entry, value } = tween;
      const label = labelOf(entry, value);
      addAll(
        [
          {
            entry,
            target: tween.target,
            value: {
              body: value.body,
              selector: shown.selector,
              track: tween.track,
              outside: true,
            },
          },
        ],
        intl.formatMessage(outOfViewMessage, { label: labelInfo(entry, label).name }),
      );
    },
    copyToFrame: (keys, frame) => {
      if (!drawing) return;
      const own = [...slots].filter(([, state]) => state.info.shape !== undefined);
      // Tracks with a keyframe on `frame` already, by task and target.
      const there = new Set(
        own.flatMap(([, state]) => {
          const selector = framedSelector(selectorOf(state.value));
          return selector?.frame === frame
            ? [`${state.info.taskId}|${state.info.target.id}|${trackOf(state.value, state.id)}`]
            : [];
        }),
      );
      const values: { entry: ShapeTask; target: Target; value: object }[] = [];
      let from: number | undefined;
      for (const key of keys) {
        const state = session.get(key);
        const entry = state && tasks.get(state.info.taskId);
        const selector = framedSelector(selectorOf(state?.value));
        if (!state || !entry || !selector || selector.frame === frame) continue;
        const track = trackOf(state.value, state.id);
        if (there.has(`${state.info.taskId}|${state.info.target.id}|${track}`)) continue;
        from = selector.frame;
        const payload = state.value as AnnotationPayload;
        values.push({
          entry,
          target: state.info.target as Target,
          value: { body: payload.body, selector: { ...selector, frame }, track },
        });
      }
      if (from === undefined) return;
      addAll(values, intl.formatMessage(copyMessage, { count: values.length, frame: from + 1 }));
    },
    pending,
    taken,
    groundTruthLeft: (taskIds, targetId) =>
      groundTruthLeft(annotations ?? [], taskIds, targetId, settled),
    listed: (taskId, targetId, own) =>
      listShapes(own, groundTruthLeft(annotations ?? [], [taskId], targetId, new Set()), settled),
    acceptGroundTruth: (shapes) => {
      if (!manifest || !drawing) return [];
      return shapes.flatMap((shape) => {
        const adopted = adoptedValue(shape);
        if (!adopted) return [];
        const { entry, target, value } = adopted;
        return [
          session.add(shapeInfo(manifest, entry.task, target, uuidv7()), value, [shape.row.id]),
        ];
      });
    },
    adoptAll: (proposals, { replace = false } = {}) => {
      if (!manifest || !drawing) return;
      const fresh = proposals.filter((proposal) => !taken.has(proposal.row.id));
      const plan = replace ? replacing(fresh) : undefined;
      const values = fresh.flatMap((proposal) => {
        const adopted = adoptedValue(proposal);
        const derivedFrom = plan?.derivedFrom.get(proposal.row.id) ?? replacedBy(proposal);
        return adopted ? [{ ...adopted, derivedFrom }] : [];
      });
      addAll(values, intl.formatMessage(adoptAllMessage, { count: values.length }), plan?.removed);
    },
    adopt: (proposal) => {
      const adopted = adoptedValue(proposal);
      if (!manifest || !drawing || !adopted) return;
      const { entry, target, value } = adopted;
      const derivedFrom = replacedBy(proposal);
      const key = session.add(
        shapeInfo(manifest, entry.task, target, uuidv7()),
        value,
        derivedFrom,
      );
      const handle = handleOf(key);
      setSelected(key);
      let regions: ReturnType<AnnotationSession["regionsOf"]> = [];
      const label = labelInfo(entry, labelOf(entry, value)).name;
      undo.push({
        label: intl.formatMessage(adoptMessage, { label }),
        undo: () => {
          const now = stateOf(handle);
          if (!now) return;
          regions = session.regionsOf(now.id);
          session.change(handle.key, undefined);
        },
        redo: () =>
          redraw(handle, shapeInfo(manifest, entry.task, target, key), value, regions, derivedFrom),
      });
    },
  };
}
