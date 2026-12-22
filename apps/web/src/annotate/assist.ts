/**
 * Smart segment (spec §12): a segmentation tool backed by an interactive processor (SAM, for
 * example), next to paint, threshold, erase and grow on labelmap tasks and next to the drawing
 * tools on polygon tasks bound to the processor's outputs. A session (a job of that processor on
 * the open series: its keys granted, its statement signed) opens once a task that can use the tool
 * is on screen in annotation mode, so the processor loads the series while the reader looks at it
 * and nobody holds a processor they have no use for. With the tool
 * armed (S), a click on a slice is a point inside the object, a right click (or Alt-click) a point
 * outside it, and a drag a box around it when the processor takes boxes; every prompt on the same
 * slice refines the result. The result is a preview: Enter accepts it into the current label as
 * one undoable change that autosaves like every other (painted on the reader's mask, or added as
 * a polygon of theirs), Escape discards it. A saved mask not opened yet is opened first, and the
 * result is applied once it has loaded; a mask the reader cannot change keeps the preview and says
 * so.
 *
 * A processor with volume results (descriptor `interaction.result` `volume`) holds one object in
 * 3D instead: every prompt, on any slice of any view, adds to it (a point, a box, or the scribble
 * or lasso the reader picked), Backspace takes the last one back, and the preview is the whole
 * object, kept on every slice of a labelmap task or as its outline on the last prompt's slice of a
 * polygon task. Messages go one at a time, each after the last one's answer, and each answer
 * rewrites the region of the reader's copy of the object that changed (`api-v1.md` §6.3).
 *
 * A processor with frame results (`frames`: a video tracker such as SAM 3) holds one object
 * through every frame of a video in the same way, on the per-frame mask tasks of the video (asset
 * level, `framed`): a click or a box on the frame on screen adds to it, the processor carries it
 * through the whole video, the preview shows it on every frame, and Enter paints it into the
 * reader's mask of every annotated frame it covers (masks made where there are none) as one
 * undoable change. The reader's copy is a byte per pixel of every frame.
 *
 * The session ends when the reader leaves the series, annotation mode or the workspace, locks or
 * signs out, and on the server's side after the idle time, or after a minute's quiet when another
 * reader waits for the processor (`yielded`); arming the tool or the next prompt opens another. A
 * processor that holds an object loses it with the session: the reader's copy stays on screen, and
 * the new session gets the same prompts again before the next one.
 * Its prompts and masks are sealed in the crypto worker (`processors/session.ts`); a mask lives
 * only in page memory until it is accepted.
 */
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { indexToWorld } from "@yggdrasil/cornerstone/geometry";
import type { MediaServices } from "@yggdrasil/plugin-api";
import type { Manifest, ProcessorDescriptor, Selector, VolumeGeometry } from "@yggdrasil/specs";
import {
  type AssistBox,
  type AssistLayer,
  type AssistPoint,
  Labelmap,
  type Shape,
  type ShownLabelmap,
  sliceNumber,
} from "@yggdrasil/viewer-shell";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { defineMessage, useIntl } from "react-intl";
import { beforeLock } from "../crypto/keys.ts";
import { descriptorCheckQuery, type Processor, processorsQuery } from "../processors/api.ts";
import {
  decodeMask,
  decodeRuns,
  encodeRuns,
  InteractiveSession,
  type SessionMessage,
  type SessionStatus,
} from "../processors/session.ts";
import { isVisitor, type Project } from "../projects/data.ts";
import type { WorkspaceLabelmaps } from "./labelmaps.ts";
import { maskOutline } from "./outline.ts";
import { logProcess } from "./processLog.ts";
import { assistOffered, randomisedTasks, withholdsTools } from "./research.ts";
import type { WorkspaceShapes } from "./shapes.ts";
import { interactiveTasks, refuseVisitor } from "./visitorTools.ts";

const applyMessage = defineMessage<{ label: string }>({
  id: "smartSegment.undo",
  defaultMessage: "Smart segment {label}",
});

/** An interactive processor a task can use: registered, verified, bound to the task. */
export interface AssistProcessor {
  readonly processor: Processor;
  readonly descriptor: ProcessorDescriptor;
}

/** What the smart segment tool is armed for: a task, one of its labels, and the processor. */
export interface AssistTask {
  readonly taskId: string;
  readonly labelId: string;
  readonly kind: "labelmap" | "polygon";
  readonly processorId: string;
}

/** A mask the processor proposed for one slice of the open series. */
export interface AssistProposal {
  readonly id: number;
  readonly axis: 0 | 1 | 2;
  readonly slice: number;
  readonly width: number;
  readonly height: number;
  /** One byte per pixel `x + width·y`, 1 inside. */
  readonly mask: Uint8Array;
  readonly score?: number;
  /**
   * With volume results: the object's voxels in the whole series; the slice is that of the last
   * interaction, where a polygon task keeps its outline. With frame results: its pixels through
   * the video, the slice the frame of the last interaction (across axis 2).
   */
  readonly voxels?: number;
  /** With frame results: how many frames of the video the object is on. */
  readonly frames?: number;
}

/** A stroke the reader can draw for a processor with volume results. */
export type AssistStroke = "scribble" | "lasso";

/** The prompt on one slice: every point placed there, and the box dragged. */
export interface AssistPrompt {
  readonly axis: 0 | 1 | 2;
  readonly slice: number;
  readonly points: readonly AssistPoint[];
  readonly box: AssistBox | null;
}

export interface WorkspaceAssist {
  /** For the viewers: where the pointer prompts, and the points and box placed. */
  readonly layer: AssistLayer;
  /** The interactive processors task `taskId` can use on the open series (none: no tool). */
  processorsFor(taskId: string): readonly AssistProcessor[];
  /**
   * Whether task `taskId` shows the tool: it has processors, or, for a visitor of a demo project,
   * the manifest binds one to it (the tool is there, and using it says visitors cannot).
   */
  offers(taskId: string): boolean;
  /**
   * Says that task `taskId`, which can use the tool, is on screen, until the function returned is
   * called: the session opens then, before the tool is armed.
   */
  show(taskId: string): () => void;
  /** The task the tool is armed for. */
  readonly on: AssistTask | null;
  /** The session's state (it opens before the tool is armed). */
  readonly status: SessionStatus | null;
  /** How long the last result took, in milliseconds. */
  readonly latency: number | null;
  /** A prompt waits for its result. */
  readonly pending: boolean;
  /** Points or a box are placed. */
  readonly prompting: boolean;
  /** The latest result on the slice prompted. */
  readonly proposal: AssistProposal | null;
  /** The number the viewer gives that slice (null: a video's frame, or no volume). */
  readonly sliceShown: number | null;
  /**
   * Where that result stands: shown, waiting for Enter (`preview`), nothing found (`empty`),
   * accepted and waiting for the mask to open (`opening`), or not accepted because the reader
   * cannot change the mask (`locked`).
   */
  readonly result: "preview" | "empty" | "opening" | "locked" | null;
  /** What the processor could not answer, in its words. */
  readonly error: string | null;
  /**
   * The session's processor answers in 3D (volume results): every prompt, on any slice, changes
   * one object, and the last one can be taken back.
   */
  readonly volume: boolean;
  /**
   * The session's processor follows one object through a video (frame results): prompts go on
   * the frame on screen, and the result is kept on the reader's per-frame masks.
   */
  readonly frames: boolean;
  /** Whether task `taskId`'s processors answer through a video's frames (a per-frame mask task). */
  framesFor(taskId: string): boolean;
  /** The strokes that processor takes (volume results only). */
  readonly strokes: readonly AssistStroke[];
  /** The stroke a drag draws, or null for a box. */
  readonly stroke: AssistStroke | null;
  setStroke(stroke: AssistStroke | null): void;
  /** The last prompt can be taken back (volume results, one level). */
  readonly canUndo: boolean;
  /** Takes the last prompt back (Backspace); false when there is none. */
  undo(): boolean;
  /**
   * Arms the tool on `taskId` (with `labelId`, else the label it had, else the first; with
   * `processorId`, else the session's processor, else the first bound to the task).
   */
  arm(taskId: string, labelId?: string, processorId?: string): void;
  /** Puts the tool down, discarding the prompt. */
  disarm(): void;
  setLabel(labelId: string): void;
  /** Accepts the result into the current label (Enter); false when there is none. */
  accept(): boolean;
  /** Discards the prompt and its result. */
  discard(): void;
  /** Escape: discards the prompt, else puts the tool down; false when neither applies. */
  cancel(): boolean;
  /**
   * A result not accepted, as the labelmap layer shows it (labelmap tasks): one mask, or, through
   * a video, one per frame the object covers.
   */
  readonly shownLabelmaps: readonly ShownLabelmap[];
  /** A result not accepted, its outline as the shape layer shows it (polygon tasks). */
  readonly shownShape: Shape | null;
}

export interface AssistOptions {
  readonly project: Project;
  readonly manifest: Manifest | undefined;
  /** The open series: its ID, modality entry and modality plugin. */
  readonly series:
    | { readonly id: string; readonly modality: string; readonly plugin: string }
    | undefined;
  readonly labelmaps: WorkspaceLabelmaps;
  readonly shapes: WorkspaceShapes;
  /** The reader may write (annotation mode, not review). */
  readonly canWrite: boolean;
  /** The image open in the series, for the arms of image-level tasks' randomised AI help. */
  readonly assetId?: string;
  /** The open video's player: its frames, for processors with frame results. */
  readonly media?: MediaServices;
}

/** How long a task stays on screen before its processor's session opens: not in passing. */
const WARM_MS = 500;

/** Whether a descriptor's sessions follow one object through a video (frame results). */
export const answersFrames = (descriptor: ProcessorDescriptor): boolean =>
  (descriptor.interaction?.result as string | undefined) === "frames";

/**
 * The processors of `byTask` that fit their tasks: those with frame results on per-frame mask
 * tasks of videos (`framed`), the others on every other task.
 */
export function fittingProcessors(
  byTask: ReadonlyMap<string, AssistProcessor[]>,
  framed: (taskId: string) => boolean,
): Map<string, AssistProcessor[]> {
  const fit = new Map<string, AssistProcessor[]>();
  for (const [taskId, list] of byTask) {
    const kept = list.filter(({ descriptor }) => answersFrames(descriptor) === framed(taskId));
    if (kept.length > 0) fit.set(taskId, kept);
  }
  return fit;
}

/**
 * The pixels of frame `frame` of an object through a video (a byte per pixel of every frame,
 * `x + W·(y + H·frame)`), sharing its bytes.
 */
export function frameOf(
  object: Uint8Array<ArrayBuffer>,
  width: number,
  height: number,
  frame: number,
): Uint8Array<ArrayBuffer> {
  return object.subarray(frame * width * height, (frame + 1) * width * height);
}

/** The other two index axes of a slice across `axis`, in increasing order: its x and y. */
export function planeAxes(axis: 0 | 1 | 2): [0 | 1 | 2, 0 | 1 | 2] {
  return axis === 0 ? [1, 2] : axis === 1 ? [0, 2] : [0, 1];
}

/** Voxel `[i, j, k]` of pixel (x, y) of slice `slice` across `axis`. */
export function voxelOf(
  axis: 0 | 1 | 2,
  slice: number,
  x: number,
  y: number,
): [number, number, number] {
  const [u, v] = planeAxes(axis);
  const index: [number, number, number] = [0, 0, 0];
  index[axis] = slice;
  index[u] = x;
  index[v] = y;
  return index;
}

/** A stroke rasterized on its slice: the crop it lies in (corners included) and its pixels. */
export interface RasterStroke {
  readonly min: readonly [number, number];
  readonly max: readonly [number, number];
  /** One byte per pixel `(x − min.x) + width·(y − min.y)` of the crop, 1 marked. */
  readonly mask: Uint8Array;
}

/**
 * The pixels a stroke through `points` (pixels of one slice, in order) marks: for a scribble
 * those it passes over, for a lasso those it encloses (its outline included), as a crop of the
 * slice; null without a point.
 */
export function rasterStroke(
  kind: "scribble" | "lasso",
  points: readonly (readonly [number, number])[],
): RasterStroke | null {
  const first = points[0];
  if (!first) return null;
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const min = [Math.min(...xs), Math.min(...ys)] as const;
  const max = [Math.max(...xs), Math.max(...ys)] as const;
  const width = max[0] - min[0] + 1;
  const height = max[1] - min[1] + 1;
  const mask = new Uint8Array(width * height);
  const mark = (x: number, y: number) => {
    mask[x - min[0] + width * (y - min[1])] = 1;
  };
  // The line from each point to the next (Bresenham), and back to the first for a lasso.
  const ring = kind === "lasso" && points.length > 2 ? [...points, first] : points;
  mark(first[0], first[1]);
  for (let n = 1; n < ring.length; n++) {
    const [x0, y0] = ring[n - 1] ?? first;
    const [x1, y1] = ring[n] ?? first;
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let [x, y] = [x0, y0];
    let error = dx + dy;
    for (;;) {
      mark(x, y);
      if (x === x1 && y === y1) break;
      const twice = 2 * error;
      if (twice >= dy) {
        error += dy;
        x += sx;
      }
      if (twice <= dx) {
        error += dx;
        y += sy;
      }
    }
  }
  if (kind === "lasso" && points.length > 2) {
    // Inside: the pixel centres the outline crosses an odd number of times to their left.
    for (let y = min[1]; y <= max[1]; y++) {
      const crossings: number[] = [];
      for (let n = 0; n < points.length; n++) {
        const [xa, ya] = points[n] ?? first;
        const [xb, yb] = points[(n + 1) % points.length] ?? first;
        if (ya <= y !== yb <= y) crossings.push(xa + ((y - ya) * (xb - xa)) / (yb - ya));
      }
      crossings.sort((a, b) => a - b);
      for (let c = 0; c + 1 < crossings.length; c += 2) {
        const from = Math.ceil(crossings[c] ?? 0);
        const to = Math.floor(crossings[c + 1] ?? 0);
        for (let x = Math.max(from, min[0]); x <= Math.min(to, max[0]); x++) mark(x, y);
      }
    }
  }
  return { min, max, mask };
}

/**
 * Writes a `volume` answer's region into the reader's copy of the object (`object`: a byte per
 * voxel `i + I·(j + J·k)` of `dimensions`): `region` is the region's new mask, i fastest, from
 * voxel `low` to `high` (corners included). Throws on a region outside the series.
 */
export function writeRegion(
  object: Uint8Array,
  dimensions: readonly number[],
  low: readonly number[],
  high: readonly number[],
  region: Uint8Array,
): void {
  const [I = 0, J = 0, K = 0] = dimensions;
  const [i0 = 0, j0 = 0, k0 = 0] = low;
  const [i1 = -1, j1 = -1, k1 = -1] = high;
  if (i0 < 0 || j0 < 0 || k0 < 0 || i1 >= I || j1 >= J || k1 >= K || i1 < i0 || j1 < j0 || k1 < k0)
    throw new RangeError("the region is outside the series");
  const width = i1 - i0 + 1;
  const height = j1 - j0 + 1;
  if (region.length !== width * height * (k1 - k0 + 1))
    throw new RangeError("the region's mask does not fill it");
  for (let k = k0; k <= k1; k++) {
    for (let j = j0; j <= j1; j++) {
      const from = width * (j - j0 + height * (k - k0));
      object.set(region.subarray(from, from + width), i0 + I * (j + J * k));
    }
  }
}

/** Slice `slice` across `axis` of a mask of the series, as a proposal's `mask` takes it. */
export function sliceOf(
  object: Uint8Array,
  dimensions: readonly number[],
  axis: 0 | 1 | 2,
  slice: number,
): { width: number; height: number; mask: Uint8Array } {
  const [I = 0, J = 0] = dimensions;
  const [u, v] = planeAxes(axis);
  const width = dimensions[u] ?? 0;
  const height = dimensions[v] ?? 0;
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [i, j, k] = voxelOf(axis, slice, x, y);
      mask[x + width * y] = object[i + I * (j + J * k)] ? 1 : 0;
    }
  }
  return { width, height, mask };
}

/** The linear indices (`i + I·(j + J·k)`) of the proposal's pixels inside the object. */
export function proposalVoxels(proposal: AssistProposal, geometry: VolumeGeometry): number[] {
  const [I, J] = geometry.dimensions;
  const out: number[] = [];
  const { width, height, mask, axis, slice } = proposal;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[x + width * y]) continue;
      const [i, j, k] = voxelOf(axis, slice, x, y);
      out.push(i + I * (j + J * k));
    }
  }
  return out;
}

/** The linear indices of the voxels inside an object (a byte per voxel, non-zero inside). */
export function* objectVoxels(object: Uint8Array): Generator<number> {
  for (let index = 0; index < object.length; index++) if (object[index]) yield index;
}

/** The proposal's outline as a polygon selector in patient space on the series' geometry. */
export function proposalSelector(
  proposal: AssistProposal,
  geometry: VolumeGeometry,
): Selector | null {
  const outline = maskOutline(proposal.mask, proposal.width, proposal.height);
  if (!outline || outline.length < 3) return null;
  const ring = outline.map(([x, y]) => [
    ...indexToWorld(geometry, voxelOf(proposal.axis, proposal.slice, x, y)),
  ]);
  const first = ring[0];
  if (first) ring.push([...first]);
  return {
    space: "patient-LPS",
    frameOfReference: "series",
    geometry: { type: "Polygon", coordinates: [ring] },
  } as unknown as Selector;
}

/**
 * The project's processors and the descriptors that verified against what the admin signed:
 * only those may run. `verifiedKey` changes when the verified set does.
 */
export function useVerifiedProcessors(
  projectId: string,
  enabled: boolean,
): {
  processors: readonly Processor[];
  verified: ReadonlyMap<string, ProcessorDescriptor>;
  verifiedKey: string;
} {
  const listed = useQuery({ ...processorsQuery(projectId), enabled });
  const processors = listed.data ?? NONE;
  const checks = useQueries({
    queries: processors.map((processor) => ({
      ...descriptorCheckQuery(projectId, processor),
      enabled,
    })),
  });
  const verified = new Map<string, ProcessorDescriptor>();
  processors.forEach((processor, i) => {
    const check = checks[i]?.data;
    if (check?.status === "verified") verified.set(processor.id, check.descriptor);
  });
  return { processors, verified, verifiedKey: [...verified.keys()].join() };
}

const NONE: readonly Processor[] = [];

/**
 * The randomised tasks whose interactive tools are withheld on the open item (none of a task that
 * keeps its tools): a series-level task's arm is
 * the series', an image-level task's the open image's (withheld while none is open), and other
 * levels' tools do not run on a series.
 */
async function withheldTasks(
  projectId: string,
  manifest: Manifest | undefined,
  seriesId: string | undefined,
  assetId: string | undefined,
): Promise<Set<string>> {
  const withheld = new Set<string>();
  for (const task of randomisedTasks(manifest).filter(withholdsTools)) {
    const target =
      task.level === "series" ? seriesId : task.level === "asset" ? assetId : undefined;
    if (target === undefined || !(await assistOffered(projectId, task, target))) {
      withheld.add(task.id);
    }
  }
  return withheld;
}

/**
 * The interactive processors of `mode` bound to each task, from verified descriptors: those the
 * manifest runs as `interactive`, with per-job access, reading the open series' modality.
 */
export function interactiveByTask(
  processors: readonly Processor[],
  manifest: Manifest | undefined,
  verified: ReadonlyMap<string, ProcessorDescriptor>,
  plugin: string | undefined,
  mode: "segment" | "transcribe",
): Map<string, AssistProcessor[]> {
  const byTask = new Map<string, AssistProcessor[]>();
  if (!plugin) return byTask;
  for (const entry of manifest?.processors ?? []) {
    if (entry.trigger !== "interactive") continue;
    for (const processor of processors) {
      const descriptor = verified.get(processor.id);
      if (
        !descriptor ||
        processor.processor !== entry.id ||
        processor.status !== "active" ||
        processor.access !== "per-job" ||
        !descriptor.triggers.includes("interactive") ||
        descriptor.interaction?.mode !== mode ||
        !descriptor.inputs.modalities.includes(plugin)
      ) {
        continue;
      }
      for (const binding of entry.outputs ?? []) {
        if (binding.task === undefined) continue;
        const list = byTask.get(binding.task) ?? [];
        if (!list.some((p) => p.processor.id === processor.id))
          list.push({ processor, descriptor });
        byTask.set(binding.task, list);
      }
    }
  }
  return byTask;
}

export function useAiAssist({
  project,
  manifest,
  series,
  labelmaps,
  shapes,
  canWrite,
  assetId,
  media,
}: AssistOptions): WorkspaceAssist {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const canRun =
    canWrite &&
    project.status === "active" &&
    !!project.membership?.permissions.includes("jobs.run");
  const { processors, verified, verifiedKey } = useVerifiedProcessors(project.id, canRun);
  // A visitor of a demo project sees the tool, and gets no AI (`visitorTools.ts`).
  const visitor = canWrite && isVisitor(project);
  const visitorTasks = useMemo(
    () => (visitor ? interactiveTasks(manifest) : new Set<string>()),
    [visitor, manifest],
  );
  // Tasks whose randomised AI help (manifest `randomAssist`) is withheld on the open item.
  const withheld = useQuery({
    queryKey: ["assist-arms", project.id, manifest?.manifestVersion, series?.id, assetId],
    queryFn: () => withheldTasks(project.id, manifest, series?.id, assetId),
    enabled: canRun && series !== undefined && randomisedTasks(manifest).length > 0,
    staleTime: Number.POSITIVE_INFINITY,
    networkMode: "always",
  });
  const randomised = randomisedTasks(manifest).length > 0;
  const byTask = useMemo(() => {
    const found = canRun
      ? fittingProcessors(
          interactiveByTask(processors, manifest, verified, series?.plugin, "segment"),
          (taskId) => labelmaps.tasks.get(taskId)?.framed ?? false,
        )
      : new Map<string, AssistProcessor[]>();
    if (randomised) {
      // Until the arms are known, randomised tasks offer nothing.
      for (const task of randomisedTasks(manifest)) {
        if (!withheld.data || withheld.data.has(task.id)) found.delete(task.id);
      }
    }
    return found;
  }, [
    canRun,
    processors,
    manifest,
    verifiedKey,
    series?.plugin,
    randomised,
    withheld.data,
    labelmaps.tasks,
  ]);
  // The processor a session opens with ahead of the tool: the first of the task on screen.
  const [onScreen, setOnScreen] = useState<string | null>(null);
  const show = useCallback((taskId: string) => {
    setOnScreen(taskId);
    return () => setOnScreen((current) => (current === taskId ? null : current));
  }, []);
  const warmProcessor = onScreen === null ? undefined : byTask.get(onScreen)?.[0];
  const warmRef = useRef(warmProcessor);
  warmRef.current = warmProcessor;
  const warmId = warmProcessor?.processor.id;

  const [on, setOn] = useState<AssistTask | null>(null);
  // The task armed, for messages handled outside a render (the process log).
  const onRef = useRef(on);
  onRef.current = on;
  const [status, setStatus] = useState<SessionStatus | null>(null);
  const [prompt, setPrompt] = useState<AssistPrompt | null>(null);
  const [proposal, setProposal] = useState<AssistProposal | null>(null);
  const [latency, setLatency] = useState<number | null>(null);
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Why the accepted result is not applied yet (`opening`) or at all (`locked`). */
  const [held, setHeld] = useState<"opening" | "locked" | null>(null);
  const session = useRef<{
    readonly session: InteractiveSession;
    readonly processorId: string;
    /** The processor takes a box. */
    readonly boxes: boolean;
    /** The processor holds one object (volume or frame results), and the strokes it takes. */
    readonly volume: boolean;
    /** It follows the object through a video's frames (frame results). */
    readonly frames: boolean;
    readonly strokes: readonly AssistStroke[];
  } | null>(null);
  const [stroke, setStroke] = useState<AssistStroke | null>(null);
  /** Volume results: the reader's copy of the object, a byte per voxel `i + I·(j + J·k)`. */
  const object = useRef<Uint8Array<ArrayBuffer> | null>(null);
  /** Volume results: increases when the object changes, so the preview follows. */
  const [objectVersion, setObjectVersion] = useState(0);
  /** Volume results: an answer about the object arrived since it last started over. */
  const [answered, setAnswered] = useState(false);
  /** Volume results: the slice of the last interaction, and what each interaction placed. */
  const [lastAdd, setLastAdd] = useState<{ axis: 0 | 1 | 2; slice: number } | null>(null);
  const [marks, setMarks] = useState<readonly { point?: AssistPoint; box?: AssistBox }[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  /** Volume results: messages waiting for the last one's answer, and the ID of that one. */
  const outbox = useRef<SessionMessage[]>([]);
  const inflight = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  /** Volume results: the prompts the object is made of, for a session that starts over. */
  const history = useRef<SessionMessage[]>([]);
  /**
   * Volume results: the object a new session makes again from `history`, whose last message is
   * `until`; the reader's copy stays as it was until that one is answered.
   */
  const rebuild = useRef<{ object: Uint8Array<ArrayBuffer> | null; readonly until: number } | null>(
    null,
  );
  /** Volume results: the latest `reset`; answers to earlier messages no longer change the copy. */
  const floor = useRef(0);
  /** The object's extents: the series' dimensions, or a video's width, height and frames. */
  const dimensionsRef = useRef<readonly [number, number, number] | null>(null);
  const nextId = useRef(1);
  const sentAt = useRef(new Map<number, number>());
  /** The latest prompt, sent once the session is ready. */
  const queued = useRef<AssistPrompt | null>(null);
  /** The latest prompt, until it is answered. */
  const unanswered = useRef<AssistPrompt | null>(null);
  /** The series a session was opened for ahead of the tool (not again until it changes). */
  const warmed = useRef<string | null>(null);

  /** Volume results: forgets the reader's copy of the object and the marks placed. */
  const clearObject = () => {
    object.current?.fill(0);
    history.current = [];
    rebuild.current = null;
    setObjectVersion((n) => n + 1);
    setAnswered(false);
    setLastAdd(null);
    setMarks([]);
    setCanUndo(false);
  };
  const resetPrompt = () => {
    setPrompt(null);
    setProposal(null);
    setPendingId(null);
    setError(null);
    setHeld(null);
    sentAt.current.clear();
    queued.current = null;
    unanswered.current = null;
    // The processor starts over too, unless the session is gone.
    const current = session.current;
    if (current?.volume && current.session.status.kind !== "ended" && (marks.length || answered)) {
      outbox.current = [];
      floor.current = post({ type: "reset" });
    }
    clearObject();
  };
  const close = () => {
    session.current?.session.close();
    session.current = null;
    setStatus(null);
    setLatency(null);
  };
  const stop = () => {
    close();
    setOn(null);
    resetPrompt();
  };
  const stopRef = useRef(stop);
  stopRef.current = stop;

  /** Volume results: sends the next message once the last one has its answer. */
  const pump = () => {
    const current = session.current;
    if (!current || inflight.current !== null || current.session.status.kind !== "ready") return;
    const next = outbox.current.shift();
    if (!next) {
      setBusy(false);
      return;
    }
    const id = Number(next.header.id);
    inflight.current = id;
    sentAt.current.set(id, performance.now());
    setBusy(true);
    // The process log has what the reader asked, not what a new session is told again.
    if (!rebuild.current || id > rebuild.current.until) {
      logProcess({
        type: "assist",
        ...(onRef.current && { task: onRef.current.taskId }),
        action: "request",
      });
    }
    void current.session.send(next).then((sent) => {
      if (sent || inflight.current !== id) return;
      inflight.current = null;
      outbox.current = [];
      setBusy(false);
    });
  };
  const pumpRef = useRef(pump);
  pumpRef.current = pump;
  /** Volume results: queues a message (its `id` assigned here) and returns that ID. */
  const post = (
    header: { readonly type: string } & Readonly<Record<string, unknown>>,
    body: Uint8Array = new Uint8Array(),
  ): number => {
    const id = nextId.current++;
    outbox.current.push({ header: { ...header, id }, body });
    setBusy(true);
    pumpRef.current();
    return id;
  };

  /**
   * Volume results: message `id` is answered. Whether the reader's copy is the processor's object
   * now: not while a new session makes it again; the last prompt sent again swaps it in.
   */
  const settled = (id: number): boolean => {
    const again = rebuild.current;
    if (!again) return true;
    if (id < again.until) return false;
    object.current = again.object;
    rebuild.current = null;
    return true;
  };

  /** Volume results: a `volume` answer, written into the reader's copy of the object. */
  const onVolume = (id: number, header: Readonly<Record<string, unknown>>, body: Uint8Array) => {
    if (id !== inflight.current) return;
    const { min, max } = header;
    const dimensions = dimensionsRef.current;
    if (Array.isArray(min) && Array.isArray(max) && id > floor.current) {
      try {
        if (!dimensions) throw new Error("no geometry");
        const [I, J, K] = dimensions;
        const again = rebuild.current;
        let into = again ? again.object : object.current;
        if (!into || into.length !== I * J * K) {
          into = new Uint8Array(I * J * K);
          if (again) again.object = into;
          else object.current = into;
        }
        const count = [0, 1, 2].reduce(
          (product, a) => product * (Number(max[a]) - Number(min[a]) + 1),
          1,
        );
        writeRegion(
          into,
          dimensions,
          min.map(Number),
          max.map(Number),
          decodeRuns(body, Math.max(0, count)),
        );
      } catch {
        setError("malformed");
      }
    }
    if (header.last !== true) return;
    inflight.current = null;
    const started = sentAt.current.get(id);
    sentAt.current.delete(id);
    const took = started === undefined ? undefined : Math.round(performance.now() - started);
    if (took !== undefined) setLatency(took);
    if (!rebuild.current || id > rebuild.current.until) {
      logProcess({
        type: "assist",
        ...(onRef.current && { task: onRef.current.taskId }),
        action: "result",
        ...(took !== undefined && { durationMs: took }),
      });
    }
    if (id > floor.current && settled(id)) {
      setAnswered(true);
      setObjectVersion((n) => n + 1);
      setHeld(null);
    }
    pumpRef.current();
  };

  const onMessage = (message: SessionMessage) => {
    const { header } = message;
    const id = typeof header.id === "number" ? header.id : null;
    if (session.current?.volume) {
      const answer = session.current.frames ? "frames" : "volume";
      if (header.type === answer && id !== null) {
        onVolume(id, header, message.body);
      } else if (header.type === "error" && id !== null && id === inflight.current) {
        inflight.current = null;
        setError(typeof header.message === "string" ? header.message : "error");
        if (rebuild.current && settled(id)) setObjectVersion((n) => n + 1);
        pumpRef.current();
      }
      return;
    }
    if (header.type === "mask") {
      // Only the answer to the latest prompt counts.
      if (id === null || id !== nextId.current - 1) return;
      const { axis, slice, width, height, score } = header as Record<string, unknown>;
      if (
        (axis !== 0 && axis !== 1 && axis !== 2) ||
        typeof slice !== "number" ||
        typeof width !== "number" ||
        typeof height !== "number"
      ) {
        setError("malformed");
        return;
      }
      let mask: Uint8Array;
      try {
        mask = decodeMask(message.body, width, height);
      } catch {
        setError("malformed");
        return;
      }
      const started = sentAt.current.get(id);
      const took = started === undefined ? undefined : Math.round(performance.now() - started);
      if (took !== undefined) setLatency(took);
      logProcess({
        type: "assist",
        ...(onRef.current && { task: onRef.current.taskId }),
        action: "result",
        ...(took !== undefined && { durationMs: took }),
      });
      setPendingId(null);
      unanswered.current = null;
      setError(null);
      setHeld(null);
      setProposal({
        id,
        axis,
        slice,
        width,
        height,
        mask,
        ...(typeof score === "number" && { score }),
      });
    } else if (header.type === "error") {
      if (id !== null && id !== nextId.current - 1) return;
      setPendingId(null);
      unanswered.current = null;
      setError(typeof header.message === "string" ? header.message : "error");
    }
  };

  /** Sends `next` now, or once the session is ready. */
  const send = (next: AssistPrompt) => {
    const current = session.current;
    if (!current) return;
    unanswered.current = next;
    if (current.session.status.kind !== "ready") {
      queued.current = next;
      return;
    }
    queued.current = null;
    const [u, v] = planeAxes(next.axis);
    const id = nextId.current++;
    sentAt.current.set(id, performance.now());
    setPendingId(id);
    logProcess({ type: "assist", ...(on && { task: on.taskId }), action: "request" });
    const { box } = next;
    void current.session
      .send({
        header: {
          type: "prompt",
          id,
          axis: next.axis,
          slice: next.slice,
          points: next.points.map((p) => ({ x: p.index[u], y: p.index[v], positive: p.positive })),
          ...(box &&
            current.boxes && {
              box: {
                min: [Math.min(box.from[u], box.to[u]), Math.min(box.from[v], box.to[v])],
                max: [Math.max(box.from[u], box.to[u]), Math.max(box.from[v], box.to[v])],
              },
            }),
        },
        body: new Uint8Array(),
      })
      .then((sent) => {
        if (!sent) setPendingId(null);
      });
  };
  const sendRef = useRef(send);
  sendRef.current = send;

  const open = (choice: AssistProcessor) => {
    // The same processor makes the object again from its prompts.
    const again = session.current?.processorId === choice.processor.id ? history.current : [];
    close();
    if (!series) return;
    const opened = new InteractiveSession(
      queryClient,
      project.id,
      choice.processor,
      { kind: "series", id: series.id },
      {
        status: (next) => {
          if (session.current?.session !== opened) return;
          setStatus(next);
          // A prompt placed while the processor loaded the series goes now.
          const waiting = queued.current;
          if (next.kind === "ready" && waiting) sendRef.current(waiting);
          if (next.kind === "ready") pumpRef.current();
          if (next.kind === "ended") {
            const asked = inflight.current !== null || outbox.current.length > 0;
            const lost = unanswered.current;
            inflight.current = null;
            outbox.current = [];
            setBusy(false);
            // Only an undo or a reset was lost: nothing is left of the object.
            if (volume && asked && history.current.length === 0) clearObject();
            // It gave way just as the reader used it: they wait their turn with that prompt.
            if (
              next.reason === "yielded" &&
              (volume ? asked && history.current.length > 0 : lost)
            ) {
              openRef.current(choice);
              if (!volume && lost) sendRef.current(lost);
            }
          }
        },
        message: (message) => {
          if (session.current?.session === opened) onMessage(message);
        },
      },
    );
    const interaction = choice.descriptor.interaction;
    const frames = answersFrames(choice.descriptor);
    const volume = interaction?.result === "volume" || frames;
    const strokes: AssistStroke[] = [];
    for (const prompt of volume && !frames ? (interaction?.prompts ?? []) : []) {
      if (prompt === "scribble" || prompt === "lasso") strokes.push(prompt);
    }
    session.current = {
      session: opened,
      processorId: choice.processor.id,
      boxes: interaction?.prompts?.includes("box") ?? false,
      volume,
      frames,
      strokes,
    };
    nextId.current = 1;
    inflight.current = null;
    outbox.current = [];
    floor.current = 0;
    setBusy(false);
    // A new session holds no object: it is told the prompts again, or the copy starts over too.
    rebuild.current = null;
    if (again.length > 0) {
      for (const { header, body } of again) post(header, body);
      rebuild.current = { object: null, until: nextId.current - 1 };
    } else clearObject();
    setStroke((current) =>
      current && session.current?.strokes.includes(current) ? current : null,
    );
    setStatus(opened.status);
    opened.start({}).catch(() => {});
  };
  const openRef = useRef(open);
  openRef.current = open;

  // The session ends with the workspace, another series, and before the keys lock.
  useEffect(() => () => stopRef.current(), []);
  const seriesId = series?.id;
  useEffect(() => {
    stopRef.current();
    warmed.current = null;
  }, [seriesId]);
  // Leaving annotation mode, or a reader who may no longer run processors, ends it too; coming
  // back opens another.
  useEffect(() => {
    if (!canRun) {
      stopRef.current();
      warmed.current = null;
    }
  }, [canRun]);
  useEffect(
    () =>
      beforeLock(async () => {
        stopRef.current();
      }),
    [],
  );
  // A task that can use the tool opens a session, so the processor has the series loaded by the
  // first prompt.
  useEffect(() => {
    if (!canRun || !seriesId || !warmId) return;
    const timer = setTimeout(() => {
      if (session.current || warmed.current === seriesId || !warmRef.current) return;
      warmed.current = seriesId;
      openRef.current(warmRef.current);
    }, WARM_MS);
    return () => clearTimeout(timer);
  }, [canRun, seriesId, warmId]);

  // The brush or a drawing tool puts the tool down.
  const toolArmed = labelmaps.tool !== null || shapes.tool !== null;
  useEffect(() => {
    if (toolArmed) {
      setOn(null);
      resetPrompt();
    }
  }, [toolArmed]);

  const geometry = series ? labelmaps.geometryOf({ kind: "series", id: series.id }) : undefined;
  const labelsOf = (task: { kind: AssistTask["kind"]; taskId: string }) =>
    (task.kind === "labelmap"
      ? labelmaps.tasks.get(task.taskId)?.labels
      : shapes.tasks.get(task.taskId)?.labels) ?? [];
  const label = on ? labelsOf(on).find(({ id }) => id === on.labelId) : undefined;
  const labelName = label ? (typeof label.name === "string" ? label.name : "…") : "";
  const color = label?.color ?? "#ffffff";

  // Frame results: the video (the image the panel answers) and its pixel grid and frames.
  const frameSession = session.current?.frames ?? false;
  const videoId = labelmaps.onImage;
  const videoGrid = videoId ? labelmaps.geometryOf({ kind: "asset", id: videoId }) : undefined;
  const frameCount = media?.position()?.times.length ?? 0;
  const dimensions = useMemo((): readonly [number, number, number] | null => {
    if (frameSession) {
      const [width = 0, height = 0] = videoGrid?.dimensions ?? [];
      return width > 0 && height > 0 && frameCount > 0 ? [width, height, frameCount] : null;
    }
    const [I = 0, J = 0, K = 0] = geometry?.dimensions ?? [];
    return geometry ? [I, J, K] : null;
  }, [frameSession, videoGrid, frameCount, geometry]);
  dimensionsRef.current = dimensions;

  // Volume and frame results: the object as a proposal, its slice the last interaction's.
  const volumeSession = session.current?.volume ?? false;
  const volumeProposal = useMemo((): AssistProposal | null => {
    const kept = object.current;
    if (!volumeSession || !answered || !lastAdd || !dimensions || !kept) return null;
    let voxels = 0;
    for (const value of kept) if (value) voxels++;
    const { width, height, mask } = sliceOf(kept, dimensions, lastAdd.axis, lastAdd.slice);
    let frames: number | undefined;
    if (frameSession) {
      const [W, H, T] = dimensions;
      frames = 0;
      for (let frame = 0; frame < T; frame++) {
        if (frameOf(kept, W, H, frame).some((value) => value !== 0)) frames++;
      }
    }
    return {
      id: objectVersion,
      ...lastAdd,
      width,
      height,
      mask,
      voxels,
      ...(frames !== undefined && { frames }),
    };
  }, [volumeSession, frameSession, answered, lastAdd, dimensions, objectVersion]);
  const shown = volumeSession ? volumeProposal : proposal;

  // The result over the volume: one scratch mask per session, its last slice cleared.
  const scratch = useRef<{ labelmap: Labelmap; painted: number[]; whole: boolean } | null>(null);
  // Frame results: a mask per frame sharing the reader's copy of the object, made once per copy.
  const frameMasks = useRef<{ object: Uint8Array<ArrayBuffer>; masks: Labelmap[] } | null>(null);
  const shownFrames = useMemo((): ShownLabelmap[] => {
    const kept = object.current;
    if (on?.kind !== "labelmap" || !series || !frameSession || !videoId || !videoGrid) return [];
    if (!volumeProposal || !kept || !dimensions) return [];
    const [width, height, frames] = dimensions;
    if (kept.length !== width * height * frames) return [];
    if (frameMasks.current?.object !== kept) {
      frameMasks.current = {
        object: kept,
        masks: Array.from(
          { length: frames },
          (_, frame) => new Labelmap(videoGrid, frameOf(kept, width, height, frame)),
        ),
      };
    }
    const entry = labelmaps.tasks.get(on.taskId);
    const segments = [{ value: 1, color, label: entry ? labelName : "" }];
    const list: ShownLabelmap[] = [];
    for (const [frame, labelmap] of frameMasks.current.masks.entries()) {
      labelmap.changed();
      if (!labelmap.voxels.some((value) => value !== 0)) continue;
      list.push({
        key: `assist|${frame}`,
        seriesId: series.id,
        assetId: videoId,
        frame,
        labelmap,
        segments,
        editable: false,
        own: false,
      });
    }
    return list;
  }, [
    on,
    series,
    frameSession,
    videoId,
    videoGrid,
    volumeProposal,
    dimensions,
    color,
    labelName,
    labelmaps.tasks,
  ]);

  const shownLabelmap = useMemo((): ShownLabelmap | null => {
    if (on?.kind !== "labelmap" || !series || !geometry || frameSession) {
      scratch.current = null;
      return null;
    }
    const entry = labelmaps.tasks.get(on.taskId);
    let kept = scratch.current;
    if (!kept || kept.labelmap.geometry !== geometry) {
      kept = { labelmap: Labelmap.empty(geometry), painted: [], whole: false };
      scratch.current = kept;
    }
    const { labelmap } = kept;
    for (const index of kept.painted) labelmap.voxels[index] = 0;
    kept.painted = [];
    if (volumeSession) {
      // The whole object, on every slice.
      if (volumeProposal && object.current?.length === labelmap.voxels.length) {
        labelmap.voxels.set(object.current);
      } else labelmap.voxels.fill(0);
      kept.whole = true;
    } else {
      if (kept.whole) labelmap.voxels.fill(0);
      kept.whole = false;
      kept.painted = proposal ? proposalVoxels(proposal, geometry) : [];
      for (const index of kept.painted) labelmap.voxels[index] = 1;
    }
    labelmap.changed();
    return {
      key: "assist",
      seriesId: series.id,
      labelmap,
      segments: [{ value: 1, color, label: entry ? labelName : "" }],
      editable: false,
      own: false,
    };
  }, [
    on,
    series,
    geometry,
    proposal,
    volumeSession,
    volumeProposal,
    color,
    labelName,
    labelmaps.tasks,
    frameSession,
  ]);

  const shownShape = useMemo((): Shape | null => {
    if (on?.kind !== "polygon" || !series || !geometry || !shown || frameSession) return null;
    const selector = proposalSelector(shown, geometry);
    if (!selector) return null;
    return {
      key: "assist|proposal",
      taskId: on.taskId,
      target: { kind: "series", id: series.id },
      selector,
      color,
      label: labelName,
      editable: false,
      own: false,
      proposal: true,
    };
  }, [on, series, geometry, shown, color, labelName]);

  const empty =
    shown !== null &&
    (shown.voxels !== undefined ? shown.voxels === 0 : !shown.mask.some((value) => value !== 0));
  /** Frame results: a paint of the object's frames is under way (it waits for their masks). */
  const painting = useRef(false);
  /** Frame results: paints the object into the reader's masks of its frames, then settles. */
  const applyFrames = (task: AssistTask, undoLabel: string): "opening" | "none" => {
    const kept = object.current;
    if (!kept || !videoId || !dimensions) return "none";
    if (painting.current) return "opening";
    const [width, height, frames] = dimensions;
    const list = Array.from({ length: frames }, (_, frame) => ({
      frame,
      mask: frameOf(kept, width, height, frame),
    }));
    painting.current = true;
    void labelmaps
      .paintFrames(task.taskId, task.labelId, videoId, list, undoLabel)
      .then((painted) => {
        painting.current = false;
        if (painted === "painted" || painted === "unchanged") {
          logProcess({ type: "assist", task: task.taskId, action: "accept" });
          resetPromptRef.current();
        } else setHeld(painted === "loading" ? "opening" : "locked");
      });
    return "opening";
  };
  /** Applies the result to the reader's work, as one undoable change. */
  const apply = (): "applied" | "opening" | "locked" | "none" => {
    if (!on || !shown || empty || !series) return "none";
    const undoLabel = intl.formatMessage(applyMessage, { label: labelName });
    if (frameSession) return on.kind === "labelmap" ? applyFrames(on, undoLabel) : "none";
    if (!geometry) return "none";
    if (on.kind === "labelmap") {
      const kept = object.current;
      const painted = labelmaps.paint(
        on.taskId,
        on.labelId,
        volumeSession && kept ? objectVoxels(kept) : proposalVoxels(shown, geometry),
        undoLabel,
      );
      return painted === "painted" || painted === "unchanged"
        ? "applied"
        : painted === "loading"
          ? "opening"
          : "locked";
    }
    const selector = proposalSelector(shown, geometry);
    return selector !== null &&
      shapes.addShape(on.taskId, on.labelId, { kind: "series", id: series.id }, selector)
      ? "applied"
      : "locked";
  };
  const accept = (): boolean => {
    if (!shown || empty) return false;
    const outcome = apply();
    if (outcome === "applied") {
      if (on) logProcess({ type: "assist", task: on.taskId, action: "accept" });
      resetPrompt();
    } else if (outcome === "opening" || outcome === "locked") setHeld(outcome);
    return outcome !== "none";
  };
  const acceptRef = useRef(accept);
  acceptRef.current = accept;
  const resetPromptRef = useRef(resetPrompt);
  resetPromptRef.current = resetPrompt;
  // An accepted result waits for the mask to open: tried again on every render until it has
  // (frame results: once the paint under way, if any, settled).
  useEffect(() => {
    if (held === "opening" && !painting.current) acceptRef.current();
  });

  const disarm = () => {
    setOn(null);
    resetPrompt();
  };
  /** Opens another session if the last one ended; false when the processor is gone. */
  const reopened = (): boolean => {
    const current = session.current;
    if (current && current.session.status.kind !== "ended") return true;
    const choice =
      on && (byTask.get(on.taskId) ?? []).find((p) => p.processor.id === on.processorId);
    if (!choice) return false;
    open(choice);
    return true;
  };
  /** Sends `next`, opening another session first when the last one ended. */
  const prompted = (next: AssistPrompt, same: boolean) => {
    if (!on) return;
    if (!same) {
      // Another slice: the result shown for the last one goes.
      setProposal(null);
      setHeld(null);
    }
    setPrompt(next);
    if (reopened()) send(next);
  };
  /**
   * Volume results: adds one interaction on slice `slice` across `axis` (what it shows on that
   * slice in `mark`), opening another session first when the last one ended.
   */
  const added = (
    axis: 0 | 1 | 2,
    slice: number,
    mark: { point?: AssistPoint; box?: AssistBox },
    fields: Readonly<Record<string, unknown>>,
    body?: Uint8Array,
  ) => {
    // Frame results: the frame stands for the slice (`[x, y, frame]` across axis 2).
    const place = session.current?.frames ? { frame: slice } : { axis, slice };
    if (!on || !reopened()) return;
    setMarks((placed) => [...placed, mark]);
    setLastAdd({ axis, slice });
    setCanUndo(true);
    setError(null);
    setHeld(null);
    const header = { type: "add", ...place, ...fields };
    history.current.push({ header, body: body ?? new Uint8Array() });
    post(header, body);
  };

  const lastBox = [...marks].reverse().find((mark) => mark.box)?.box ?? null;
  const layer: AssistLayer = {
    active:
      on && series
        ? {
            seriesId: series.id,
            color,
            box: session.current?.boxes ?? false,
            stroke: volumeSession && !frameSession ? stroke : null,
            ...(frameSession && { frames: true }),
          }
        : null,
    points: volumeSession
      ? marks.flatMap((mark) => (mark.point ? [mark.point] : []))
      : (prompt?.points ?? []),
    box: volumeSession ? lastBox : (prompt?.box ?? null),
    click: (seriesId, index, axis, negative) => {
      if (!on || !series || seriesId !== series.id) return;
      const slice = index[axis];
      if (volumeSession) {
        const [u, v] = planeAxes(axis);
        added(
          axis,
          slice,
          { point: { index, axis, positive: !negative } },
          { positive: !negative, point: { x: index[u], y: index[v] } },
        );
        return;
      }
      const same = prompt !== null && prompt.axis === axis && prompt.slice === slice;
      const point: AssistPoint = { index, axis, positive: !negative };
      prompted(
        {
          axis,
          slice,
          points: [...(same ? prompt.points : []), point],
          box: same ? prompt.box : null,
        },
        same,
      );
    },
    drag: (seriesId, from, to, axis) => {
      if (!on || !series || seriesId !== series.id) return;
      const slice = from[axis];
      if (volumeSession) {
        if (!session.current?.boxes) return;
        const [u, v] = planeAxes(axis);
        added(
          axis,
          slice,
          { box: { from, to, axis } },
          {
            positive: true,
            box: {
              min: [Math.min(from[u], to[u]), Math.min(from[v], to[v])],
              max: [Math.max(from[u], to[u]), Math.max(from[v], to[v])],
            },
          },
        );
        return;
      }
      const same = prompt !== null && prompt.axis === axis && prompt.slice === slice;
      prompted({ axis, slice, points: same ? prompt.points : [], box: { from, to, axis } }, same);
    },
    stroke: (seriesId, path, axis, negative) => {
      const kind = stroke;
      const first = path[0];
      if (!on || !series || seriesId !== series.id || !volumeSession || !kind || !first) return;
      const [u, v] = planeAxes(axis);
      const raster = rasterStroke(
        kind,
        path.map((index) => [index[u], index[v]] as const),
      );
      if (!raster) return;
      added(
        axis,
        first[axis],
        {},
        {
          positive: !negative,
          stroke: { kind, min: raster.min, max: raster.max },
        },
        encodeRuns(raster.mask),
      );
    },
  };

  return {
    layer,
    show,
    processorsFor: (taskId) => byTask.get(taskId) ?? [],
    offers: (taskId) => byTask.has(taskId) || visitorTasks.has(taskId),
    on,
    status,
    latency,
    pending: volumeSession ? busy : pendingId !== null || queued.current !== null,
    prompting: volumeSession ? marks.length > 0 || answered : prompt !== null,
    proposal: shown,
    sliceShown:
      shown && geometry && !frameSession ? sliceNumber(geometry, shown.axis, shown.slice) : null,
    result: shown === null ? null : empty ? "empty" : (held ?? "preview"),
    error,
    volume: volumeSession,
    frames: frameSession,
    framesFor: (taskId) =>
      (byTask.get(taskId) ?? []).some(({ descriptor }) => answersFrames(descriptor)) ||
      (visitorTasks.has(taskId) && (labelmaps.tasks.get(taskId)?.framed ?? false)),
    strokes: session.current?.strokes ?? [],
    stroke: volumeSession ? stroke : null,
    setStroke,
    canUndo: volumeSession && canUndo,
    undo: () => {
      if (!volumeSession || !canUndo) return false;
      const ended = session.current?.session.status.kind === "ended";
      history.current.pop();
      setMarks((placed) => placed.slice(0, -1));
      setCanUndo(false);
      setHeld(null);
      // A session that ended: another makes the object again without that prompt.
      if (!ended) post({ type: "undo" });
      else if (history.current.length === 0) clearObject();
      else reopened();
      return true;
    },
    arm: (taskId, labelId, processorId) => {
      if (visitorTasks.has(taskId)) {
        refuseVisitor(intl);
        return;
      }
      const choices = byTask.get(taskId) ?? [];
      const current = session.current;
      const choice =
        choices.find((p) => p.processor.id === (processorId ?? current?.processorId)) ?? choices[0];
      if (!choice || !series) return;
      const kind = labelmaps.tasks.has(taskId) ? "labelmap" : "polygon";
      const labels = labelsOf({ kind, taskId });
      const kept = on?.taskId === taskId ? on.labelId : undefined;
      const chosen =
        labels.find(({ id }) => id === labelId) ??
        labels.find(({ id }) => id === kept) ??
        labels[0];
      if (!chosen) return;
      labelmaps.disarm();
      shapes.disarm();
      if (
        !current ||
        current.processorId !== choice.processor.id ||
        current.session.status.kind === "ended"
      ) {
        open(choice);
      }
      if (on?.taskId !== taskId) resetPrompt();
      setOn({ taskId, labelId: chosen.id, kind, processorId: choice.processor.id });
    },
    disarm,
    setLabel: (labelId) => setOn((current) => current && { ...current, labelId }),
    accept,
    discard: () => {
      if (on && shown) logProcess({ type: "assist", task: on.taskId, action: "discard" });
      resetPrompt();
    },
    cancel: () => {
      if (prompt !== null || shown !== null || marks.length > 0) {
        if (on && shown) logProcess({ type: "assist", task: on.taskId, action: "discard" });
        resetPrompt();
        return true;
      }
      if (on) {
        disarm();
        return true;
      }
      return false;
    },
    shownLabelmaps: frameSession ? shownFrames : shownLabelmap ? [shownLabelmap] : [],
    shownShape,
  };
}

/** The workspace's smart segment tool, for the task panel. */
export const AssistContext = createContext<WorkspaceAssist | null>(null);

export function useAssist(): WorkspaceAssist | null {
  return useContext(AssistContext);
}
