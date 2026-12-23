/**
 * The workspace's labelmaps (spec §6, §12; `specs/geometry/volume-v1.md` §6): segmentation masks
 * as the viewers' `LabelmapLayer` sees them, and the segmentation tool the reader armed in the
 * task panel.
 *
 * The reader's mask of a labelmap task on the open series is a working copy in page memory,
 * painted by the volume viewer. A moment after the strokes stop it is written as a gzipped NIfTI
 * on the series' geometry (or, for an asset-level task, on the pixel grid of the image),
 * encrypted as a derived asset of the series and uploaded; the slot of
 * the annotation session then takes a body naming that asset, and the session saves it as a
 * revision listing the asset. Others' masks (opinions, processor proposals, readings to
 * correct) are shown read-only when the reader asks for them. Strokes and interpolations go on the undo stack.
 *
 * Strokes reach the device first (CLAUDE.md's autosave invariant): a moment after a
 * stroke the copy is sealed into a labelmap draft (specs/ygg1 §10.5) for the asset ID its next
 * upload will take, so a closed or crashed tab, a lost connection, a Lock, a sign-out or an ended
 * session loses nothing. When the item opens again the draft becomes the working copy; once the
 * server holds a revision naming its upload, the draft is deleted.
 *
 * Masks are plaintext only in memory: they are dropped when the keys lock, after the drafts.
 */

import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  assetPixelGeometry,
  assetPixelSpacing,
  type LabelmapData,
  packLabelmap,
  readLabelmapInWorker,
  sameGeometry,
} from "@yggdrasil/cornerstone/labelmap";
import { uuidv7 } from "@yggdrasil/crypto";
import type {
  AnnotationTypePlugin,
  LabelmapSegmentRef,
  MediaServices,
  PluginRegistry,
  ShapeLabel,
} from "@yggdrasil/plugin-api";
import { transfer } from "@yggdrasil/plugin-api/rpc";
import type { Manifest, Name, Selector, Task, VolumeGeometry } from "@yggdrasil/specs";
import { isTransient } from "@yggdrasil/upload/retry";
import {
  annotationFrames,
  applyDiff,
  type BrushMode,
  bounded,
  DEFAULT_TOLERANCE,
  DEFAULT_TOLERANCE_SHARE,
  FILL_MODES,
  interpolateMasks,
  interpolateSlices,
  isFillMode,
  Labelmap,
  type LabelmapDiff,
  LabelmapEdit,
  type LabelmapLayer,
  type LabelmapSegment,
  PointerValue,
  type RangeBound,
  type SegmentationTool,
  type ShownLabelmap,
  ShownValues,
  sliceNumber,
  type UndoStack,
  type ValueRange,
} from "@yggdrasil/viewer-shell";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { ApiError } from "../api/client.ts";
import { keyWorker } from "../crypto/keys.ts";
import { assetLoader, seriesAssetsQuery } from "../data/assets.ts";
import { fetchRow } from "../data/verify.ts";
import { projectKeysQuery } from "../projects/data.ts";
import { uploadAssets } from "../upload/client.ts";
import { sealAssetSource } from "../upload/sealing.ts";
import {
  authorUnverified,
  isGroundTruth,
  isImported,
  isStaleEpoch,
  itemStagesQuery,
  type OpenedAnnotation,
  type Target,
} from "./api.ts";
import { answersMask, emptyAnswers, holdsMask } from "./completion.ts";
import { isConsensus, readerColours, readerKey } from "./consensus.ts";
import { useDismissedProposals } from "./dismissed.ts";
import { lastLabel } from "./LabelChooser.tsx";
import { type LabelColours, withColours } from "./labelColours.ts";
import {
  decodeLabelmapDraft,
  encodeLabelmapDraft,
  type LabelmapDraftHeader,
} from "./labelmapDraft.ts";
import { correctable, processorAnswers, processorProposals } from "./Proposals.tsx";
import { annotatedFrame } from "./player.ts";
import { logProcess, strokeExtent, strokeMs } from "./processLog.ts";
import { useProposalsHidden } from "./proposalsHidden.ts";
import { slotInReading } from "./research.ts";
import {
  type AnnotationSession,
  editable,
  frameKey,
  readingKey,
  type SlotState,
  sameValue,
  slotKey,
} from "./session.ts";
import { transientKind } from "./syncState.ts";
import type { RepeatReading } from "./tasks.ts";

const messages = defineMessages({
  erase: { id: "labelmaps.undo.erase", defaultMessage: "Erase" },
});
const paintMessage = defineMessage<{ label: string }>({
  id: "labelmaps.undo.paint",
  defaultMessage: "Paint {label}",
});
const growMessage = defineMessage<{ label: string }>({
  id: "labelmaps.undo.grow",
  defaultMessage: "Grow {label}",
});
const fillMessage = defineMessage<{ label: string }>({
  id: "labelmaps.undo.fill",
  defaultMessage: "Fill {label}",
});
const interpolateMessage = defineMessage<{ label: string }>({
  id: "labelmaps.undo.interpolate",
  defaultMessage: "Interpolate {label}",
});
const acceptMessage = defineMessage<{ count: number }>({
  id: "labelmaps.undo.accept",
  defaultMessage:
    "Accept {count, plural, one {a proposal's mask} other {a proposal's masks on # frames}}",
});

/** How long an interpolation waits for the slots and masks of the frames it fills. */
const WAIT_MS = 10_000;

/** A video frame a slot is wanted for (`LabelmapStore.want`). */
interface WantedFrame {
  readonly taskId: string;
  readonly targetId: string;
  readonly frame: number;
  readonly reading: 1 | 2;
}

/** The selector of a labelmap of a whole volume (`selectors-v1`). */
export const VOXEL_SELECTOR: Selector = { space: "voxel", frameOfReference: "series" };
/** The selector of a 2D labelmap of a whole image (its first frame; `selectors-v1`). */
export const PIXEL_SELECTOR: Selector = { space: "pixel" };

/**
 * The selector a labelmap task's payloads carry: by its level, voxel or pixel; for a mask of video
 * frame `frame`, the pixels of that frame.
 */
export function labelmapSelector(task: Task, frame?: number): Selector | undefined {
  if (frame !== undefined) return { space: "pixel", frame };
  if (task.level === "series") return VOXEL_SELECTOR;
  if (task.level === "asset") return PIXEL_SELECTOR;
  return undefined;
}

/**
 * Whether a labelmap task's masks are masks of single video frames: an asset-level task
 * on a modality entry whose plugin places annotations in media time. Its readers keep one mask per
 * annotated frame, which the envelope's `frame` names.
 */
export function framedTask(
  manifest: Manifest | undefined,
  registry: PluginRegistry,
  task: Task,
): boolean {
  if (task.level !== "asset") return false;
  const entry = manifest?.modalities.find(({ id }) => id === task.modality);
  const plugin = entry && registry.modality(entry.plugin);
  return plugin?.descriptor.coordinateSpaces.includes("media-time") ?? false;
}

/** Brush diameters the panel offers, in millimetres; on a picture, in pixels, at least these. */
export const BRUSH_SIZES = { min: 1, max: 100, initial: 10 } as const;

/** The brush's diameter on a mask, and the largest offered there. */
export interface BrushSize {
  readonly size: number;
  readonly max: number;
}

/**
 * The brush on a picture whose longer side is `side` pixels: the reader's own share of it
 * (`BrushSettings.share`), a hundredth until they choose, up to a tenth. Ten pixels are a dot on a
 * photo and not to be seen on a histology crop of 12,000.
 */
export function brushOnPicture(side: number, share: number | undefined): BrushSize {
  const { min, max, initial } = BRUSH_SIZES;
  const most = Math.max(max, Math.round(side / 10));
  const size = share === undefined ? Math.max(initial, side / 100) : share * side;
  return { size: Math.min(most, Math.max(min, Math.round(size))), max: most };
}

/** How far growing in 3D reaches from the voxel pressed, in millimetres. */
export const GROW_REACH = { min: 5, max: 200, initial: 30 } as const;

/** The tolerance of growing without a range on a CT (± the value pressed, in Hounsfield units). */
export const GROW_TOLERANCE = { min: 0, max: 1000, initial: DEFAULT_TOLERANCE } as const;

/** The same on other images, as a share of the image's value range (spec §12). */
export const GROW_TOLERANCE_SHARE = { min: 0, max: 1, initial: DEFAULT_TOLERANCE_SHARE } as const;

/** Delay from the last stroke to saving the mask. */
const SAVE_DELAY_MS = 1500;
/** Delay from the last stroke to keeping the mask on the device ("within about a second"). */
const DRAFT_DELAY_MS = 300;
/** First retry delay after a failed save; it doubles up to `MAX_RETRY_MS`. */
const RETRY_MS = 5000;
const MAX_RETRY_MS = 60_000;
/**
 * Masks encoded and uploaded at once: masks changed on hundreds of frames together (an
 * interpolation, smart segment through a video) save a few at a time, in the background.
 */
const UPLOADS_AT_ONCE = 4;
/** The most masks read (others', proposals) kept in memory, the least recently wanted going first. */
const MASKS_KEPT = 64;

/** A labelmap task's type, resolved: its labelmap tool and checked config. */
export interface LabelmapTask {
  readonly task: Task;
  readonly type: AnnotationTypePlugin & {
    readonly labelmap: NonNullable<AnnotationTypePlugin["labelmap"]>;
  };
  readonly labels: readonly ShapeLabel[];
  /** Masks of single video frames, one per annotated frame (`framedTask`). */
  readonly framed: boolean;
}

/** The labelmap tasks of a manifest, by ID, with their labels in the colours chosen here. */
export function labelmapTasks(
  manifest: Manifest | undefined,
  registry: PluginRegistry,
  colours?: LabelColours,
): ReadonlyMap<string, LabelmapTask> {
  const tasks = new Map<string, LabelmapTask>();
  for (const task of manifest?.tasks ?? []) {
    const type = registry.annotationType(task.type);
    if (!type?.labelmap) continue;
    const config = type.config.validate(task.config ?? {});
    tasks.set(task.id, {
      task,
      type: type as LabelmapTask["type"],
      labels: config.ok ? withColours(type.labelmap.labels(config.value), colours?.[task.id]) : [],
      framed: framedTask(manifest, registry, task),
    });
  }
  return tasks;
}

/** The voxel value the reader paints a label with: its place in the task's list, from 1. */
export const valueOfLabel = (entry: LabelmapTask, labelId: string) =>
  entry.labels.findIndex(({ id }) => id === labelId) + 1;

/** A labelmap draft kept on this device, opened (specs/ygg1 §10.5). */
export interface KeptDraft {
  /** The annotation ID it is kept under. */
  readonly annotationId: string;
  /** The asset ID it is sealed for. */
  readonly assetId: string;
  readonly plaintext: Uint8Array;
}

/** How the store reads and writes masks and their drafts (the API and the worker, or a test's). */
export interface LabelmapIo {
  /** The plaintext of mask asset `assetId`. */
  read(assetId: string): Promise<Uint8Array>;
  /** Reads a mask's plaintext on `geometry` (in a worker: one hostile file fails only it). */
  parse(bytes: Uint8Array, geometry: VolumeGeometry): Promise<LabelmapData>;
  /**
   * Encrypts and uploads a mask of series `seriesId` as derived asset `assetId`; returns the ID
   * it was stored under (another one when the key epoch changed meanwhile).
   */
  write(seriesId: string, assetId: string, plaintext: Uint8Array<ArrayBuffer>): Promise<string>;
  /** Keeps `plaintext` on the device as annotation `annotationId`'s draft, sealed for `assetId`. */
  saveDraft(
    annotationId: string,
    assetId: string,
    plaintext: Uint8Array<ArrayBuffer>,
  ): Promise<void>;
  /** The drafts kept on the device for the project (those that open). */
  loadDrafts(): Promise<readonly KeptDraft[]>;
  /** Deletes annotation `annotationId`'s draft; with `assetId`, only while it is that asset's. */
  deleteDraft(annotationId: string, assetId?: string): Promise<void>;
}

/** Mask assets through the API: rows by ID, chunks through the asset loader, derived uploads. */
export function apiIo(queryClient: QueryClient, projectId: string): LabelmapIo {
  const meta = { kind: "asset", format: "nifti", mediaType: "application/gzip" } as const;
  const worker = keyWorker();
  return {
    parse: readLabelmapInWorker,
    async read(assetId) {
      // The mask asked for, never another row the server answers with (`data/verify.ts`).
      return assetLoader(projectId).read(await fetchRow(projectId, "asset", assetId));
    },
    async write(seriesId, assetId, plaintext) {
      const attempt = async (id: string) => {
        // The worker takes the buffer it seals: keep this one for a second attempt.
        const source = await sealAssetSource(projectId, seriesId, plaintext.slice(), meta, id);
        await uploadAssets(projectId, [{ ...source, slot: { ...source.slot, role: "derived" } }]);
        return source.slot.id;
      };
      try {
        return await attempt(assetId);
      } catch (error) {
        if (!isStaleEpoch(error)) throw error;
        await queryClient.fetchQuery({ ...projectKeysQuery(projectId), staleTime: 0 });
        // A slot may be left under the first ID: the second attempt takes a new one.
        return attempt(uuidv7());
      }
    },
    saveDraft: (annotationId, assetId, plaintext) =>
      worker.saveLabelmapDraft(
        projectId,
        annotationId,
        assetId,
        transfer(plaintext, [plaintext.buffer]),
      ),
    async loadDrafts() {
      // The worker opens them once it holds the project's keys.
      await queryClient.ensureQueryData(projectKeysQuery(projectId));
      const opened = await worker.loadLabelmapDrafts(projectId);
      return opened.flatMap((entry) => ("plaintext" in entry ? [entry] : []));
    },
    deleteDraft: (annotationId, assetId) =>
      worker.deleteLabelmapDraft(projectId, annotationId, assetId),
  };
}

/** Where the reader's mask of a slot stands. */
export interface WorkingState {
  /** Strokes not saved yet. */
  readonly dirty: boolean;
  readonly saving: boolean;
  /** The strokes not saved yet are kept on this device (a labelmap draft). */
  readonly local: boolean;
  /** Why the last save failed (a problem slug, `offline`, `not-editable`); retried. */
  readonly error?: string;
}

interface Working {
  readonly labelmap: Labelmap;
  readonly seriesId: string;
  /** The mask asset the copy was loaded from or saved as; undefined before its first save. */
  saved?: string;
  /** The asset an upload in flight is writing. */
  uploading?: string;
  dirty: boolean;
  saving: boolean;
  error?: string;
  /** Failed saves in a row, for the back-off. */
  retries: number;
  derivedFrom?: readonly string[] | undefined;
  /** While nothing of the reader's is on the copy: what their first write goes on top of. */
  start?: Start | undefined;
  /** No voxel is painted. */
  empty: boolean;
  /** Changes made to the copy, and how many of them the device draft holds. */
  edits: number;
  drafted: number;
  /** The annotation ID the device draft is kept under, once one was written. */
  draftId?: string;
  /** The asset ID the device draft is sealed for, while one is kept. */
  draftAsset?: string;
  /** The asset ID the next draft and upload take. */
  pending: string;
  /** A draft being written. */
  drafting?: Promise<boolean>;
  /**
   * The NIfTI the latest device draft holds and the edits it has: an upload with no edits since
   * takes these bytes instead of writing the file again.
   */
  draftFile?: { readonly edits: number; readonly bytes: Uint8Array<ArrayBuffer> };
}

/** A mask shown for a slot that the reader's first write goes on top of. */
export interface StartingMask {
  readonly proposal: OpenedAnnotation;
  /** The labels taken (the ones ticked for Accept); every one of the task's when absent. */
  readonly labels?: ReadonlySet<string> | undefined;
}

/** What a copy the reader has not written on holds. */
interface Start {
  /** The mask it copies; an empty copy without. */
  readonly from?: StartingMask | undefined;
  /** The slot's answer until then (an empty mask, where that is one). */
  readonly answer?: {
    readonly value: unknown;
    readonly derivedFrom?: readonly string[] | undefined;
  };
}

/**
 * What a working copy holds of the reader's: nothing yet (`start`: an empty mask, or a copy of the
 * proposal shown), nothing any more (`empty`), or a mask.
 */
export type MaskStatus = "start" | "empty" | "mask";

/** A working copy's state between two changes, which undo and redo go back to. */
interface Mark {
  readonly status: MaskStatus;
  readonly start?: Start | undefined;
  readonly derivedFrom?: readonly string[] | undefined;
}

/** A change of a mask as undo and redo apply it. */
export interface MaskStep {
  readonly undo: () => void;
  readonly redo: () => void;
}

/** Tells one start from another: the mask copied and the labels taken. */
const startKey = (from: StartingMask | undefined): string =>
  from ? [from.proposal.row.id, ...(from.labels ? [...from.labels].sort() : ["*"])].join("|") : "";

type Loaded = { readonly labelmap: Labelmap } | { readonly error: string };

/** A kept draft, decoded. */
interface Draft extends KeptDraft {
  readonly header: LabelmapDraftHeader;
  readonly mask: Uint8Array<ArrayBuffer>;
}

/** Problems a save waits out until the session's slot changes, rather than retrying. */
const BLOCKED = new Set(["no-slot", "not-editable"]);

function errorCode(error: unknown): string {
  if (isTransient(error)) return transientKind(error);
  if (error instanceof ApiError) return error.slug || `http-${error.status}`;
  if (error instanceof Error && "code" in error) return String(error.code);
  return "error";
}

export interface LabelmapTiming {
  /** Delay from the last stroke to the upload. */
  readonly saveMs: number;
  /** Delay from the last stroke to the device draft. */
  readonly draftMs: number;
}

/**
 * The masks of the workspace: read-only masks by asset, the reader's working copies by slot,
 * their device drafts and their saving. React reads it through `subscribe` and `version`.
 */
export class LabelmapStore {
  private readonly masks = new Map<string, { seriesId: string; loaded?: Loaded }>();
  private readonly working = new Map<string, Working>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inflight = new Map<string, Promise<void>>();
  /** Uploads under way, and those waiting for one to end (`UPLOADS_AT_ONCE`). */
  private uploads = 0;
  private readonly waitingUploads: (() => void)[] = [];
  /** Slots whose saved mask could not be read, with the reason. */
  private readonly failed = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  /** Drafts found on the device and not restored yet; undefined while they load. */
  private drafts: Map<string, Draft> | undefined;
  /** Slots whose draft is being restored. */
  private readonly restoring = new Set<string>();
  private generation = 0;
  /** The keys locked: nothing is scheduled any more. */
  private closed = false;
  /** Video frames given slots before they have a mask (`want`), by key. */
  private readonly wanted = new Map<string, WantedFrame>();
  version = 0;
  /** The labelmap tasks of the manifest on screen; the page keeps it current. */
  tasks: ReadonlyMap<string, LabelmapTask> = new Map();
  private readonly timing: LabelmapTiming;
  /** Undo and redo steps waiting for the mask they start from to be read, in order. */
  private steps: (() => boolean)[] = [];
  /** Settles once the device drafts are read: until then no copy starts empty. */
  readonly ready: Promise<void>;

  constructor(
    private readonly io: LabelmapIo,
    private readonly session: AnnotationSession,
    timing: number | Partial<LabelmapTiming> = {},
  ) {
    this.timing =
      typeof timing === "number"
        ? { saveMs: timing, draftMs: timing }
        : { saveMs: SAVE_DELAY_MS, draftMs: DRAFT_DELAY_MS, ...timing };
    session.subscribe(() => this.followSession());
    this.ready = io.loadDrafts().then(
      (kept) => {
        const drafts = new Map<string, Draft>();
        for (const entry of kept) {
          const decoded = decodeLabelmapDraft(entry.plaintext);
          if (decoded) drafts.set(entry.annotationId, { ...entry, ...decoded });
        }
        this.drafts = drafts;
        this.notify();
      },
      () => {
        // No device store: nothing to restore.
        this.drafts = new Map();
        this.notify();
      },
    );
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  private notify(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  /** A mask asset of series `seriesId` read on `geometry`; undefined while it loads. */
  mask(assetId: string, seriesId: string, geometry: VolumeGeometry): Loaded | undefined {
    const known = this.masks.get(assetId);
    if (known) {
      // The most recently wanted last, so the oldest go first (`MASKS_KEPT`).
      this.masks.delete(assetId);
      this.masks.set(assetId, known);
      return known.loaded;
    }
    const entry: { seriesId: string; loaded?: Loaded } = { seriesId };
    this.masks.set(assetId, entry);
    // Read masks not wanted for a while go: a video's frames' masks, read as they come on
    // screen, would otherwise all stay in memory.
    for (const [id, old] of this.masks) {
      if (this.masks.size <= MASKS_KEPT) break;
      if (old.loaded) this.masks.delete(id);
    }
    const generation = this.generation;
    void this.io
      .read(assetId)
      .then((bytes) => this.io.parse(bytes, geometry))
      .then(
        ({ voxels }): Loaded => ({ labelmap: new Labelmap(geometry, voxels) }),
        (error: unknown): Loaded => ({ error: errorCode(error) }),
      )
      .then((loaded) => {
        if (generation !== this.generation || this.masks.get(assetId) !== entry) return;
        entry.loaded = loaded;
        if (!("error" in loaded)) this.rereads.delete(assetId);
        this.notify();
        this.runSteps();
        // A download that failed for want of a network is read again later.
        if ("error" in loaded && loaded.error === "offline") this.readAgain(assetId, entry);
      });
    return undefined;
  }

  /** Reads of masks that failed offline, by asset: their attempt count and timer. */
  private readonly rereads = new Map<
    string,
    { attempt: number; timer?: ReturnType<typeof setTimeout> }
  >();

  private readAgain(assetId: string, entry: { seriesId: string; loaded?: Loaded }): void {
    if (this.closed) return;
    const known = this.rereads.get(assetId);
    const attempt = (known?.attempt ?? 0) + 1;
    const delay = Math.min(RETRY_MS * 2 ** (attempt - 1), MAX_RETRY_MS);
    const timer = setTimeout(() => this.forgetMask(assetId, entry), delay);
    this.rereads.set(assetId, { attempt, timer });
  }

  /** Forgets a mask that failed offline, so the next render reads it again. */
  private forgetMask(assetId: string, entry: { seriesId: string; loaded?: Loaded }): void {
    if (this.masks.get(assetId) !== entry) return;
    clearTimeout(this.rereads.get(assetId)?.timer);
    this.masks.delete(assetId);
    for (const [key, error] of this.failed) if (error === "offline") this.failed.delete(key);
    this.notify();
  }

  /** The connection is back: masks whose download failed offline are read again now. */
  retryNow(): void {
    for (const [assetId, entry] of this.masks) {
      if (entry.loaded && "error" in entry.loaded && entry.loaded.error === "offline") {
        this.forgetMask(assetId, entry);
      }
    }
  }

  /** The mask asset a slot's body names, if any. */
  private maskOf(state: SlotState | undefined, body: unknown): string | undefined {
    const entry = state && this.tasks.get(state.info.taskId);
    return entry && body !== undefined ? entry.type.labelmap.mask(body as never) : undefined;
  }

  /** The draft kept for slot `state`, undefined if none, null while the drafts load. */
  private draftFor(state: SlotState): Draft | null | undefined {
    if (!this.drafts) return null;
    for (const draft of this.drafts.values()) {
      const { task, target, frame, reading } = draft.header;
      if (task === state.info.taskId && target.id === state.info.target.id) {
        if (frame === state.info.frame && reading === state.info.reading) return draft;
      }
    }
    return undefined;
  }

  /** Whether a draft kept on this device waits to become slot `state`'s working copy. */
  keeps(state: SlotState): boolean {
    const draft = this.draftFor(state);
    return draft !== undefined && draft !== null;
  }

  /**
   * The video frames whose masks are kept on this device and not restored yet, so the
   * panel gives them their slots.
   */
  keptFrames(): WantedFrame[] {
    return [
      ...[...(this.drafts?.values() ?? [])].flatMap(({ header }) =>
        header.frame === undefined
          ? []
          : [
              {
                taskId: header.task,
                targetId: header.target.id,
                frame: header.frame,
                reading: header.reading ?? (1 as const),
              },
            ],
      ),
      ...this.wanted.values(),
    ];
  }

  /**
   * Gives video frames slots before they have a mask (an interpolation fills them): `keptFrames`
   * lists them while the page is open.
   */
  want(frames: readonly WantedFrame[]): void {
    let added = false;
    for (const frame of frames) {
      const key = `${frame.taskId}|${frame.targetId}|${frame.frame}|${frame.reading}`;
      if (this.wanted.has(key)) continue;
      this.wanted.set(key, frame);
      added = true;
    }
    if (added) this.notify();
  }

  /**
   * The reader's working copy of slot `key` (its value `state.value`) on `geometry`: the copy
   * held, one restored from a draft kept on this device, or one made from the saved mask once
   * it loads. Null while loading or when the slot has no mask yet; an error code when the mask
   * cannot be read.
   */
  workingFor(
    key: string,
    state: SlotState,
    entry: LabelmapTask,
    geometry: VolumeGeometry,
    seriesId: string = state.info.target.id,
  ): Labelmap | null | { error: string } {
    const held = this.working.get(key);
    const body = state.value as never;
    const mask = body === undefined ? undefined : entry.type.labelmap.mask(body);
    // A copy with unsaved strokes, or holding what the slot names, stays.
    if (held && (held.dirty || held.saving || held.saved === mask || mask === undefined)) {
      return held.labelmap;
    }
    if (!held) {
      const draft = this.draftFor(state);
      if (draft === null || this.restoring.has(key)) return null;
      if (draft) {
        void this.restore(key, state, draft, geometry, seriesId);
        return null;
      }
    }
    if (mask === undefined) return null;
    const loaded = this.mask(mask, seriesId, geometry);
    if (!loaded) return null;
    if ("error" in loaded) {
      this.failed.set(key, loaded.error);
      return loaded;
    }
    this.failed.delete(key);
    const copy = this.copyOf(loaded.labelmap, entry, body);
    this.working.set(key, this.fresh(copy, seriesId, mask, state.derivedFrom));
    return copy;
  }

  /** A copy of a read mask with its values mapped to the task's labels (those of `labels` only). */
  private copyOf(
    labelmap: Labelmap,
    entry: LabelmapTask,
    body: unknown,
    labels?: ReadonlySet<string>,
  ): Labelmap {
    const values = new Map(
      entry.type.labelmap
        .segments(body as never)
        .filter(({ label }) => !labels || labels.has(label))
        .map(({ value, label }): [number, number] => [value, valueOfLabel(entry, label)])
        .filter(([, value]) => value > 0),
    );
    return labelmap.mapped(values, entry.labels.length);
  }

  private fresh(
    labelmap: Labelmap,
    seriesId: string,
    saved: string | undefined,
    derivedFrom?: readonly string[],
  ): Working {
    return {
      labelmap,
      seriesId,
      saved,
      empty: labelmap.isEmpty(),
      dirty: false,
      saving: false,
      retries: 0,
      edits: 0,
      drafted: 0,
      pending: uuidv7(),
      ...(derivedFrom && { derivedFrom }),
    };
  }

  /**
   * Makes a draft kept on this device the slot's working copy. A draft whose upload the server
   * already names is done with. One painted on another mask than the slot's now (another tab or
   * device saved meanwhile), or on a slot that can no longer change, puts the slot in conflict:
   * the reader keeps it or takes the saved mask.
   */
  private async restore(
    key: string,
    state: SlotState,
    draft: Draft,
    geometry: VolumeGeometry,
    seriesId: string,
  ): Promise<void> {
    this.restoring.add(key);
    const generation = this.generation;
    this.drafts?.delete(draft.annotationId);
    try {
      const mask = this.maskOf(state, state.value) ?? null;
      if (mask !== null && mask === draft.assetId) {
        await this.io.deleteDraft(draft.annotationId, draft.assetId).catch(() => {});
        return;
      }
      const { voxels } = await this.io.parse(draft.mask, geometry);
      if (generation !== this.generation || this.working.has(key)) return;
      const held: Working = {
        ...this.fresh(
          new Labelmap(geometry, voxels),
          seriesId,
          mask ?? undefined,
          draft.header.derivedFrom,
        ),
        dirty: true,
        edits: 1,
        drafted: 1,
        draftId: draft.annotationId,
        draftAsset: draft.assetId,
      };
      this.working.set(key, held);
      const now = this.session.get(key) ?? state;
      if (!draft.header.bases.includes(mask) || !editable(now)) {
        held.error = "not-editable";
        this.session.conflict(key);
      } else {
        this.schedule(key, this.timing.saveMs);
      }
    } catch (error) {
      // A draft that cannot be read on this geometry is not used.
      console.error(error);
    } finally {
      this.restoring.delete(key);
      if (generation === this.generation) {
        this.notify();
        this.runSteps();
      }
    }
  }

  /**
   * Readies slot `key`, whose mask holds nothing, for the reader's first write: a copy of `from`
   * (the proposal shown: what they see is what is saved), else an empty one. Nothing is kept or
   * saved before that write. False while the copy waits: for the mask copied, or for a draft kept
   * on this device, which comes first. A mask that cannot be read is not shown either: empty.
   */
  create(
    key: string,
    seriesId: string,
    entry: LabelmapTask,
    geometry: VolumeGeometry,
    from?: StartingMask,
  ): boolean {
    if (this.restoring.has(key)) return false;
    const state = this.session.get(key);
    const held = this.working.get(key);
    if (!held && state && this.draftFor(state) !== undefined) return false;
    if (held) {
      if (held.dirty || held.saving || statusOf(held) === "mask") return true;
      // A mask the reader emptied is as good as an empty start.
      if (held.start ? startKey(held.start.from) === startKey(from) : !from) return true;
    }
    if (holdsMask(entry, state?.value)) return true;
    const answered = state !== undefined && answersMask(entry, state.value);
    // Its saved empty mask opens as any saved mask does.
    if (!held && !from && answered) return true;
    let labelmap: Labelmap;
    if (from) {
      const { body } = from.proposal;
      const loaded = this.mask(entry.type.labelmap.mask(body as never), seriesId, geometry);
      if (!loaded) {
        // Nothing to paint on meanwhile: a stroke would miss what is on screen.
        if (held) {
          this.working.delete(key);
          this.notify();
        }
        return false;
      }
      if ("error" in loaded) return this.create(key, seriesId, entry, geometry);
      labelmap = this.copyOf(loaded.labelmap, entry, body, from.labels);
    } else labelmap = Labelmap.empty(geometry, entry.labels.length);
    const copy = this.fresh(
      labelmap,
      seriesId,
      this.maskOf(state, state?.value),
      // No label taken: nothing of it is in the copy.
      from && !labelmap.isEmpty() ? [from.proposal.row.id] : undefined,
    );
    copy.start = {
      from,
      ...(answered && { answer: { value: state.value, derivedFrom: state.derivedFrom } }),
    };
    this.working.set(key, copy);
    this.notify();
    return true;
  }

  /**
   * What slot `key`'s working copy holds of the reader's, if one is held and stands for the slot
   * (another tab or a proposal accepted may have given the slot another mask, not opened yet).
   */
  status(key: string): MaskStatus | undefined {
    const held = this.working.get(key);
    if (!held) return undefined;
    const state = this.session.get(key);
    const current = held.dirty || held.saving || this.maskOf(state, state?.value) === held.saved;
    return current ? statusOf(held) : undefined;
  }

  /** The proposal slot `key`'s copy starts from, while the reader has not written on it. */
  startOf(key: string): OpenedAnnotation | undefined {
    return this.working.get(key)?.start?.from?.proposal;
  }

  /** Lets go of slot `key`'s copy if the reader wrote nothing on it (the tool was put down). */
  release(key: string): void {
    const held = this.working.get(key);
    if (!held?.start || held.dirty || held.saving) return;
    this.working.delete(key);
    this.notify();
  }

  /** The working copy of slot `key`, if one is held. */
  labelmap(key: string): Labelmap | undefined {
    return this.working.get(key)?.labelmap;
  }

  /** Why slot `key`'s saved mask could not be read, if it could not. */
  loadError(key: string): string | undefined {
    return this.failed.get(key);
  }

  state(key: string): WorkingState | undefined {
    const held = this.working.get(key);
    return (
      held && {
        dirty: held.dirty,
        saving: held.saving,
        local: held.dirty && held.draftAsset !== undefined && held.drafted === held.edits,
        error: held.error,
      }
    );
  }

  /** Every working copy's saving state (the workspace's sync cloud). */
  states(): WorkingState[] {
    return [...this.working.keys()].flatMap((key) => this.state(key) ?? []);
  }

  /** Whether some strokes are neither on the device nor on the server (the tab must not go). */
  unkept(): boolean {
    const device = !this.session.device.getSnapshot();
    for (const held of this.working.values()) {
      if (!held.dirty && !held.saving) continue;
      if (!device || held.drafted < held.edits || held.drafting) return true;
    }
    return false;
  }

  /** The reader changed slot `key`'s mask (`diff`, or a whole one): keep it, then save it. */
  edited(key: string, diff?: LabelmapDiff): void {
    const held = this.working.get(key);
    if (!held) return;
    // Painted on a mask emptied before: nothing is left of what that one was made from.
    if (statusOf(held) === "empty") held.derivedFrom = undefined;
    held.start = undefined;
    held.empty = !diff?.after.some((value) => value !== 0) && held.labelmap.isEmpty();
    this.touched(key, held);
  }

  /**
   * The reader changed slot `key`'s mask by `diff`, already applied: it is kept and saved, on top
   * of what the copy started from. Returns the step that takes it back and does it again.
   */
  written(key: string, diff: LabelmapDiff): MaskStep {
    const held = this.working.get(key);
    if (!held) return { undo: () => {}, redo: () => {} };
    const place = { seriesId: held.seriesId, geometry: held.labelmap.geometry };
    const before = markOf(held);
    this.edited(key, diff);
    const after = markOf(held);
    const step = (side: "before" | "after", at: Mark, to: Mark) => () => {
      const run = () => this.step(key, place, diff, side, at, to);
      if (this.steps.length > 0 || !run()) this.steps.push(run);
    };
    return { undo: step("before", after, before), redo: step("after", before, after) };
  }

  private runSteps(): void {
    while (this.steps[0]?.()) this.steps.shift();
  }

  /**
   * Applies one side of a change to slot `key`'s copy, which stands at `at` and goes to `to`. A
   * copy that held nothing of the reader's may have been let go or started from another mask
   * since: it is made again first. False while that waits for a mask to be read.
   */
  private step(
    key: string,
    { seriesId, geometry }: { readonly seriesId: string; readonly geometry: VolumeGeometry },
    diff: LabelmapDiff,
    side: "before" | "after",
    at: Mark,
    to: Mark,
  ): boolean {
    const state = this.session.get(key);
    const entry = state && this.tasks.get(state.info.taskId);
    if (!entry) return true;
    const nothing = at.status !== "mask" && this.status(key) !== "mask";
    if (nothing && !this.create(key, seriesId, entry, geometry, at.start?.from)) return false;
    let held = this.working.get(key);
    if (!held && nothing) {
      // An empty answer not opened yet.
      held = this.fresh(
        Labelmap.empty(geometry, entry.labels.length),
        seriesId,
        this.maskOf(state, state.value),
      );
      this.working.set(key, held);
    }
    if (!held) return true;
    applyDiff(held.labelmap, diff, side);
    if (at.status !== "mask" && !nothing) {
      // Another mask took its place meanwhile (a proposal used): the change alone.
      this.edited(key);
      return true;
    }
    // Where an empty mask is an answer, undoing down to one leaves it.
    held.start = to.start && (to.start.from || !emptyAnswers(entry)) ? to.start : undefined;
    held.derivedFrom = to.derivedFrom;
    held.empty = held.labelmap.isEmpty();
    this.touched(key, held);
    return true;
  }

  /** Slot `key`'s copy changed: kept on the device, then saved, or its annotation goes at once. */
  private touched(key: string, held: Working): void {
    held.dirty = true;
    held.edits++;
    if (!BLOCKED.has(held.error ?? "")) held.error = undefined;
    held.retries = 0;
    if (this.vacant(key, held)) {
      clearTimeout(this.draftTimers.get(key));
      this.draftTimers.delete(key);
      // An upload under way ends first (`write`).
      if (!held.saving) void this.save(key);
    } else {
      this.scheduleDraft(key);
      this.schedule(key, this.timing.saveMs);
    }
    this.notify();
  }

  /**
   * Whether slot `key`'s copy stands for no annotation: nothing of the reader's is on it (any
   * more), and an empty mask is no answer to the task.
   */
  private vacant(key: string, held: Working): boolean {
    const status = statusOf(held);
    if (status !== "empty") return status === "start";
    const state = this.session.get(key);
    const entry = state && this.tasks.get(state.info.taskId);
    return entry !== undefined && !emptyAnswers(entry);
  }

  /**
   * Makes the slot's mask a copy of another annotation's (a processor proposal), with its values
   * mapped to the task's labels, and saves it with `derivedFrom` naming that annotation.
   */
  async start(
    key: string,
    seriesId: string,
    entry: LabelmapTask,
    from: OpenedAnnotation,
    geometry: VolumeGeometry,
  ): Promise<void> {
    await this.begin(key, seriesId, entry, from, geometry);
    await this.save(key);
  }

  /**
   * `start` without waiting for the save: the copy is the slot's working copy once this
   * resolves, kept on the device and saved in the background (the sync cloud shows it). A
   * proposal's mask read only for this is not kept afterwards.
   */
  async begin(
    key: string,
    seriesId: string,
    entry: LabelmapTask,
    from: OpenedAnnotation,
    geometry: VolumeGeometry,
  ): Promise<void> {
    const body = from.body as never;
    const mask = entry.type.labelmap.mask(body);
    const held = this.masks.has(mask);
    const loaded = await new Promise<Loaded>((resolve) => {
      const check = () => {
        const now = this.mask(mask, seriesId, geometry);
        if (!now) return false;
        resolve(now);
        return true;
      };
      if (check()) return;
      const unsubscribe = this.subscribe(() => {
        if (check()) unsubscribe();
      });
    });
    if ("error" in loaded) throw new Error(loaded.error);
    if (!held) this.masks.delete(mask);
    const working = this.working.get(key);
    const copy = this.copyOf(loaded.labelmap, entry, body);
    this.working.set(key, {
      ...this.fresh(copy, seriesId, working?.saved, [from.row.id]),
      dirty: true,
      edits: 1,
      draftId: working?.draftId,
      draftAsset: working?.draftAsset,
    });
    this.notify();
    this.scheduleDraft(key);
    this.schedule(key, this.timing.saveMs);
  }

  /**
   * Drops slot `key`'s working copy and its device draft: the reader took the saved mask over
   * the strokes (a conflict settled with "Use the saved one").
   */
  discard(key: string): void {
    const held = this.working.get(key);
    if (!held) return;
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    clearTimeout(this.draftTimers.get(key));
    this.draftTimers.delete(key);
    this.working.delete(key);
    if (held.draftId) void this.io.deleteDraft(held.draftId).catch(() => {});
    this.notify();
  }

  private scheduleDraft(key: string): void {
    if (this.closed) return;
    clearTimeout(this.draftTimers.get(key));
    this.draftTimers.set(
      key,
      setTimeout(() => {
        this.draftTimers.delete(key);
        void this.draft(key);
      }, this.timing.draftMs),
    );
  }

  /**
   * Seals slot `key`'s copy into its device draft, under the asset ID its next upload takes.
   * Resolves false when the device store failed.
   */
  private draft(key: string): Promise<boolean> {
    const held = this.working.get(key);
    if (!held || this.closed) return Promise.resolve(true);
    if (held.drafting) return held.drafting.then(() => this.draft(key));
    if (held.drafted >= held.edits || (!held.dirty && !held.saving)) return Promise.resolve(true);
    const state = this.session.get(key);
    if (!state) return Promise.resolve(true);
    const generation = this.generation;
    const run = async (): Promise<boolean> => {
      // The copy is taken now, with the asset ID it is kept for.
      const edits = held.edits;
      const assetId = held.pending;
      // Undone while an upload is under way: what is kept is that nothing is left.
      const { labelmap } = held;
      const written = packLabelmap(held.start ? Labelmap.empty(labelmap.geometry) : labelmap);
      held.draftId ??= state.id;
      const header: LabelmapDraftHeader = {
        task: state.info.taskId,
        target: state.info.target,
        bases: [held.saved ?? null, ...(held.uploading ? [held.uploading] : [])],
        savedAt: new Date().toISOString(),
        ...(held.derivedFrom && { derivedFrom: held.derivedFrom }),
        ...(state.info.frame !== undefined && { frame: state.info.frame }),
        ...(state.info.reading === 2 && { reading: 2 as const }),
      };
      try {
        const bytes = await written;
        await this.io.saveDraft(held.draftId, assetId, encodeLabelmapDraft(header, bytes));
        if (generation === this.generation && edits >= (held.draftFile?.edits ?? 0)) {
          held.draftFile = { edits, bytes };
        }
        this.session.device.report(true);
      } catch (error) {
        console.error(error);
        this.session.device.report(false);
        return false;
      }
      if (generation !== this.generation) return true;
      held.drafted = Math.max(held.drafted, edits);
      held.draftAsset = assetId;
      this.notify();
      return true;
    };
    const promise = run();
    held.drafting = promise;
    void promise.then((ok) => {
      held.drafting = undefined;
      if (generation !== this.generation) return;
      if (ok && held.drafted < held.edits) this.scheduleDraft(key);
      this.cleanUp(key, held);
    });
    return promise;
  }

  /**
   * Keeps every copy with strokes not saved yet on the device now (the keys are about to lock,
   * or the tab to go). Resolves false when the device store failed.
   */
  async keepLocal(): Promise<boolean> {
    let ok = true;
    await Promise.all(
      [...this.working].map(async ([key, held]) => {
        clearTimeout(this.draftTimers.get(key));
        this.draftTimers.delete(key);
        while ((held.dirty || held.saving) && held.drafted < held.edits && !this.closed) {
          if (!(await this.draft(key))) {
            ok = false;
            return;
          }
        }
      }),
    );
    return ok;
  }

  private schedule(key: string, delay: number): void {
    if (this.closed) return;
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void this.save(key);
      }, delay),
    );
  }

  /** Saves slot `key`'s strokes now: the mask as a new asset, then the slot's body. */
  save(key: string): Promise<void> {
    const running = this.inflight.get(key);
    if (running) return running.then(() => this.save(key));
    const held = this.working.get(key);
    if (!held?.dirty || this.closed) return Promise.resolve();
    const promise = this.write(key, held).finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  private async write(key: string, held: Working): Promise<void> {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    const state = this.session.get(key);
    const entry = state && this.tasks.get(state.info.taskId);
    if (!state || !entry || !editable(state)) {
      // Waits for the slot to appear or to become editable again (`followSession`).
      held.error = state && !editable(state) ? "not-editable" : "no-slot";
      this.notify();
      return;
    }
    if (this.vacant(key, held)) {
      // Nothing to upload: the annotation goes, or the answer before it comes back.
      const { value, derivedFrom = [] } = held.start?.answer ?? { value: undefined };
      held.dirty = false;
      held.error = undefined;
      held.saved = this.maskOf(state, value);
      held.draftFile = undefined;
      if (!sameValue(state.value, value)) this.session.change(key, value, { derivedFrom });
      this.cleanUp(key, held);
      this.notify();
      return;
    }
    const generation = this.generation;
    const edits = held.edits;
    const assetId = held.pending;
    // Strokes from now on are kept and saved under another asset: this one is being written.
    held.pending = uuidv7();
    held.uploading = assetId;
    held.dirty = false;
    held.saving = true;
    held.error = undefined;
    this.notify();
    try {
      const { labelmap } = held;
      // Its segments and file are taken once it may upload: strokes made while it waited are in.
      let segments: LabelmapSegmentRef[] = [];
      const stored = await this.uploading(async () => {
        segments = [...labelmap.counts()].flatMap(([value, voxels]) => {
          const label = entry.labels[value - 1];
          return label ? [{ value, label: label.id, voxels }] : [];
        });
        // The device draft's file when it holds every edit, else the copy written now.
        const kept = held.draftFile;
        const plaintext = kept?.edits === held.edits ? kept.bytes : await packLabelmap(labelmap);
        return this.io.write(held.seriesId, assetId, plaintext);
      });
      // Dropped or replaced meanwhile (a proposal accepted, a conflict settled): not this one.
      if (generation !== this.generation || this.working.get(key) !== held) return;
      held.retries = 0;
      const now = this.session.get(key);
      if (!now || !editable(now)) {
        // The slot went into conflict during the upload: the strokes stay unsaved, so settling
        // it with "Keep mine" saves this newer mask, not the one the slot names.
        held.dirty = true;
        held.error = now ? "not-editable" : "no-slot";
        return;
      }
      held.saved = stored;
      if (held.edits !== edits) held.dirty = true;
      if (this.vacant(key, held)) return;
      this.session.change(key, entry.type.labelmap.body(stored, segments), {
        derivedFrom: held.derivedFrom ?? [],
      });
    } catch (error) {
      held.dirty = true;
      held.error = errorCode(error);
      held.retries++;
      console.error(error);
    } finally {
      held.saving = false;
      held.uploading = undefined;
      if (generation === this.generation && this.working.get(key) === held) {
        this.notify();
        if (held.dirty && !BLOCKED.has(held.error ?? "")) {
          const delay = held.error
            ? Math.min(RETRY_MS * 2 ** (held.retries - 1), MAX_RETRY_MS)
            : this.vacant(key, held)
              ? 0
              : this.timing.saveMs;
          this.schedule(key, delay);
        }
        this.cleanUp(key, held);
      }
    }
  }

  /** Runs an upload once fewer than `UPLOADS_AT_ONCE` are under way. */
  private async uploading<T>(run: () => Promise<T>): Promise<T> {
    while (this.uploads >= UPLOADS_AT_ONCE) {
      await new Promise<void>((resolve) => this.waitingUploads.push(resolve));
    }
    this.uploads++;
    try {
      return await run();
    } finally {
      this.uploads--;
      this.waitingUploads.shift()?.();
    }
  }

  /**
   * Follows the session: a save that waited for its slot (`no-slot`, `not-editable`) is
   * scheduled again once the slot is there and editable, and a draft whose upload the server now
   * holds is deleted.
   */
  private followSession(): void {
    if (this.closed) return;
    for (const [key, held] of this.working) {
      const state = this.session.get(key);
      if (
        held.dirty &&
        !held.saving &&
        BLOCKED.has(held.error ?? "") &&
        state &&
        editable(state) &&
        this.tasks.has(state.info.taskId) &&
        !this.timers.has(key)
      ) {
        held.error = undefined;
        this.schedule(key, this.timing.saveMs);
        this.notify();
      }
      this.cleanUp(key, held);
    }
  }

  /**
   * Deletes slot `key`'s device draft once the server holds a revision naming its upload, or once
   * nothing is left of the mask it keeps.
   */
  private cleanUp(key: string, held: Working): void {
    if (!held.draftId || held.draftAsset === undefined) return;
    if (held.dirty || held.saving || held.drafting) return;
    const state = this.session.get(key);
    if (
      !this.vacant(key, held) &&
      (!state?.server || this.maskOf(state, state.server.body) !== held.saved)
    ) {
      return;
    }
    const assetId = held.draftAsset;
    held.draftAsset = undefined;
    void this.io.deleteDraft(held.draftId, assetId).catch(() => {});
  }

  /** Saves every working copy with strokes (of `keys`, when given) now. */
  async flush(keys?: readonly string[]): Promise<void> {
    const wanted = keys ? new Set(keys) : undefined;
    const pending = [...this.working]
      .filter(([key, held]) => (!wanted || wanted.has(key)) && (held.dirty || held.saving))
      .map(([key]) => this.save(key));
    await Promise.all(pending);
  }

  /** Drops what other series hold, unless it has strokes not saved yet. */
  prune(seriesId: string | undefined): void {
    for (const [key, held] of this.working) {
      if (held.seriesId !== seriesId && !held.dirty && !held.saving) this.working.delete(key);
    }
    for (const [assetId, { seriesId: of }] of this.masks) {
      if (of !== seriesId) this.masks.delete(assetId);
    }
  }

  /**
   * Forgets every mask (the keys locked): the strokes not saved yet were kept on the device
   * first (`keepLocal`). Nothing is scheduled afterwards.
   */
  clear(): void {
    this.generation++;
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const timer of this.draftTimers.values()) clearTimeout(timer);
    this.draftTimers.clear();
    this.working.clear();
    this.masks.clear();
    for (const { timer } of this.rereads.values()) clearTimeout(timer);
    this.rereads.clear();
    this.failed.clear();
    this.drafts?.clear();
    this.steps = [];
    this.notify();
  }
}

function statusOf(held: Working): MaskStatus {
  return held.start ? "start" : held.empty ? "empty" : "mask";
}

const markOf = (held: Working): Mark => ({
  status: statusOf(held),
  start: held.start,
  derivedFrom: held.derivedFrom,
});

/** The tool the reader armed: a labelmap task, one of its labels, and the brush settings. */
export interface ArmedSegmentation {
  readonly taskId: string;
  readonly labelId: string;
}

export interface BrushSettings {
  readonly mode: BrushMode;
  /** The brush's diameter in millimetres. */
  readonly size: number;
  /** On pictures without a pixel spacing: as a share of their longer side, once chosen. */
  readonly share?: number | undefined;
  /**
   * "Only within a value range": the brush paints, and region growing grows, only over image
   * values in `range` (spec §12). Off, the brush paints every voxel and growing takes the value
   * pressed ± `tolerance`.
   */
  readonly ranged: boolean;
  readonly range: ValueRange;
  /** Growing without a range on a CT: ± this many Hounsfield units around the value pressed. */
  readonly tolerance: number;
  /** Growing without a range on other images: ± this share of the image's value range. */
  readonly toleranceShare: number;
  /** Region growing on volumes in 3D, within `reach` (otherwise in the slice). */
  readonly grow3d: boolean;
  /** How far growing in 3D reaches from the voxel pressed, in millimetres. */
  readonly reach: number;
  /** On volumes, each stroke moves the other planes through it (`SegmentationTool.follow`). */
  readonly follow: boolean;
}

/** How one label of a task is drawn, a choice of this page (`WorkspaceLabelmaps.labelDisplay`). */
export interface LabelDisplay {
  readonly visible: boolean;
  /** A share of the masks' opacity, 0 to 1. */
  readonly opacity: number;
}

export const LABEL_DISPLAY: LabelDisplay = { visible: true, opacity: 1 };

/** Whether the reader showed or hid a mask by hand, and if theirs was already started from it. */
interface ShownChoice {
  readonly on: boolean;
  readonly taken: boolean;
}

/**
 * A value range in order: bounds given the other way round (typed or picked) are swapped, so the
 * range never paints nothing.
 */
export function orderedRange({ lower, upper }: ValueRange): ValueRange {
  return lower !== undefined && upper !== undefined && lower > upper
    ? { lower: upper, upper: lower }
    : { lower, upper };
}

/** What a proposal's classes are ticked under: its job's masks together, or the proposal alone. */
export const proposalGroup = ({ row }: OpenedAnnotation): string => row.provenance.job ?? row.id;

/**
 * What slice interpolation filled: `slices` slices between painted slices `from` and `to`, as the
 * viewer numbers them in the plane the label was last painted in, the lower first.
 */
export interface Interpolated {
  readonly slices: number;
  readonly from: number;
  readonly to: number;
}

/**
 * "Paint over other classes" of a labelmap task (spec §12): `on`, every write of the reader's
 * tools and the results they apply replaces whatever the voxels hold; off, it keeps other classes.
 * The task's config sets where it starts (`paintOver`) and whether readers may change it
 * (`paintOverLocked`).
 */
export interface PaintOver {
  readonly on: boolean;
  readonly locked: boolean;
}

/** A labelmap task's "Paint over other classes" as its config sets it, before the reader's choice. */
export function configuredPaintOver(task: Task | undefined): PaintOver {
  const config = task?.config as { paintOver?: unknown; paintOverLocked?: unknown } | undefined;
  return { on: config?.paintOver === true, locked: config?.paintOverLocked === true };
}

/** What `WorkspaceLabelmaps.paint` did: one undoable stroke, nothing to change, or why not. */
export type PaintResult = "painted" | "unchanged" | "loading" | "locked";

export interface WorkspaceLabelmaps {
  readonly layer: LabelmapLayer;
  /**
   * Resolves once the masks of video frame `frame` that show are read (or failed), so the player
   * shows the frame with them (`VideoLayer.ready`). Frames far from the one on screen resolve at
   * once: their masks are read when the player gets near them.
   */
  ready(frame: number): Promise<void>;
  readonly tasks: ReadonlyMap<string, LabelmapTask>;
  readonly tool: ArmedSegmentation | null;
  readonly brush: BrushSettings;
  /**
   * The bound of the range being picked from the image: the next press on it sets that bound to
   * the value there (`LabelmapLayer.pick`). Null when none; Escape or `setPicking(null)` cancels.
   */
  readonly picking: RangeBound | null;
  setPicking(bound: RangeBound | null): void;
  /** The image value under the pointer while the brush is armed, as the viewers report it. */
  readonly pointer: PointerValue;
  /** What the viewers know of the values of the image the brush is on (its range). */
  readonly values: ShownValues;
  /** The open series' geometry once its viewer laid it out (null: it shows no volume). */
  readonly geometry: VolumeGeometry | null | undefined;
  /**
   * Where a mask of `target` lies, if it can be shown now: the open series' volume geometry, or
   * the pixel grid of one of its images (null: the image's size is not known; undefined: not
   * known yet, or not on the open series).
   */
  geometryOf(target: Target): VolumeGeometry | null | undefined;
  /** The image of the open series whose 2D masks are painted (a video's: its frames'), if any. */
  readonly onImage: string | undefined;
  readonly store: LabelmapStore;
  arm(taskId: string, labelId?: string, mode?: BrushMode): void;
  disarm(): void;
  setBrush(change: Partial<BrushSettings>): void;
  /** "Paint over other classes" of task `taskId`: the reader's choice, else its config's. */
  paintOver(taskId: string): PaintOver;
  /** Turns "Paint over other classes" of task `taskId` on or off (not when its config locks it). */
  setPaintOver(taskId: string, on: boolean): void;
  /** How opaque masks are drawn (0 to 1), a preference of this device. */
  readonly opacity: number;
  setOpacity(opacity: number): void;
  /**
   * Whether a task's label is drawn and how opaque (a share of `opacity`), on every mask of the
   * task shown: the reader's, others', proposals. Kept while the page is open.
   */
  labelDisplay(taskId: string, labelId: string): LabelDisplay;
  setLabelDisplay(taskId: string, labelId: string, change: Partial<LabelDisplay>): void;
  /**
   * Interpolates the armed label between the slices it is painted on, along the slices it was last
   * painted across (one undo step): what it filled, null when there was nothing to fill, or
   * undefined when it cannot (no volume mask armed).
   */
  interpolate(): Interpolated | null | undefined;
  /** Another annotation's mask shown in the viewer, or hidden. */
  readonly shown: ReadonlySet<string>;
  toggle(annotationId: string): void;
  /** Shows or hides several annotations' masks at once (a processor's on every frame). */
  setShown(annotationIds: readonly string[], shown: boolean): void;
  /** Whether the reader's own mask of slot `key` is drawn (it is unless they hid it). */
  visible(key: string): boolean;
  setVisible(key: string, visible: boolean): void;
  /** Why a shown annotation's mask cannot be read (an error code), if it cannot. */
  unreadable(annotationId: string): string | undefined;
  /** Whether the reader's own mask of slot `key` holds anything, their latest strokes included. */
  holds(key: string): boolean;
  /** Whether that mask is an answer: it holds something, or is empty where that counts as one. */
  answered(key: string): boolean;
  /**
   * The labels the reader unticked among a proposal's (`proposalGroup`): neither Accept nor
   * painting on it takes them.
   */
  unticked(group: string): ReadonlySet<string>;
  setTicked(group: string, labelId: string, ticked: boolean): void;
  /** Starts the reader's mask of slot `key` from annotation `from` (an edited proposal). */
  start(key: string, from: OpenedAnnotation): Promise<void>;
  /**
   * Paints voxels `indices` of the open series with label `labelId` on the reader's mask of task
   * `taskId` there, as one undoable stroke named `label`: an AI assist result, kept to the task's
   * "Paint over other classes" (`paintOver`) as the reader's strokes are. A saved
   * mask not opened yet starts loading (`loading`: try again once it has); `locked` when the
   * reader cannot change that mask (a conflict to settle, unreadable, opinions mode).
   */
  paint(taskId: string, labelId: string, indices: Iterable<number>, label: string): PaintResult;
  /**
   * Clears label `labelId` from the reader's mask of slot `key` (every label: null), as one
   * undoable change named `label`: what "Clear this label" and "Clear the task" do. A saved mask
   * not opened yet starts loading (`loading`: try again once it has).
   */
  clear(key: string, labelId: string | null, label: string): PaintResult;
  /**
   * Makes the reader's mask of video frame slot `key` a copy of their mask of another frame's
   * slot `from` (loaded first if it is not open), as one undoable change named `label`.
   */
  copyFrame(key: string, from: string, label: string): Promise<PaintResult>;
  /**
   * Interpolates the armed label on a video's annotated frames between the reader's mask of an
   * earlier frame's slot `from` and of the frame on screen (slot `key`): each frame between gets
   * the shape blended from both (filling only its background unless the task paints over other
   * classes, starting its mask where it has none), all as one undoable change named `label`. `unchanged` when the label is not on both.
   */
  interpolateFrames(key: string, from: string, label: string): Promise<PaintResult>;
  /**
   * Accepts processor proposals as the reader's masks of slots whose mask holds nothing (a
   * video's frames, all at once): each takes its proposal's own mask file, kept to the labels `labelIds` (the
   * others read as background), so nothing is read, copied or uploaded, only the annotations
   * written, a few at a time in the background. One undoable change; returns how many slots
   * took a mask.
   */
  accept(
    items: readonly { readonly key: string; readonly proposal: OpenedAnnotation }[],
    labelIds: ReadonlySet<string>,
  ): number;
  /**
   * Paints label `labelId` on the reader's masks of video `assetId`'s frames for task `taskId` (a
   * per-frame labelmap task), as one undoable change named `label`: smart segment's object through
   * a video. Each of `frames` names a zero-based frame and its pixels (a byte per pixel, column
   * fastest, non-zero inside); frames without a pixel inside and frames the task does not annotate
   * (its `frameRate`) are left out, frames without a mask get one (and their slots), and a frame
   * whose mask the reader cannot change is left as it is. `locked` when no frame could be painted
   * for that reason, `loading` when the slots or masks did not come in time. Like `paint`, it keeps
   * to the task's "Paint over other classes".
   */
  paintFrames(
    taskId: string,
    labelId: string,
    assetId: string,
    frames: readonly { readonly frame: number; readonly mask: Uint8Array }[],
    label: string,
  ): Promise<PaintResult>;
  /**
   * Whether the brush's size on masks of `target` is in millimetres: volumes and images with a
   * pixel spacing; on other images (pictures) it is in pixels.
   */
  millimetres(target: Target): boolean;
  /** The brush's diameter on masks of `target`, in millimetres or pixels (`millimetres`). */
  brushSize(target: Target): BrushSize;
  setBrushSize(target: Target, size: number): void;
}

export interface LabelmapsOptions {
  readonly projectId: string;
  readonly session: AnnotationSession;
  readonly manifest: Manifest | undefined;
  readonly registry: PluginRegistry;
  readonly annotations: readonly OpenedAnnotation[] | undefined;
  readonly userId: string;
  /** Opinions mode: others' masks only, nothing painted. */
  readonly opinions: boolean;
  readonly canWrite: boolean;
  /** The open series: the only one masks are painted on. */
  readonly seriesId: string | undefined;
  /**
   * The image of the open series the task panel answers (its asset-level tasks): 2D masks are
   * painted on it. A series of one image answers them on that image.
   */
  readonly image?: string | undefined;
  readonly undo: UndoStack;
  /** The open video's player: masks of video frames are painted on its annotated frame. */
  readonly media?: MediaServices;
  /** The label colours chosen on this device (`useLabelColours`). */
  readonly colours?: LabelColours;
  /**
   * A session's final state previewed from the item's history (`history.ts`): these masks show
   * read-only in place of the annotations they are states of.
   */
  readonly preview?: readonly OpenedAnnotation[] | undefined;
  /** Where masks are read and written: the API and the worker unless given (a visitor's memory). */
  readonly io?: LabelmapIo;
  /** The second reading on screen (hidden repeat items): its masks alone are the reader's. */
  readonly repeat?: RepeatReading;
}

const NO_LABELS: ReadonlySet<string> = new Set();

/** A write that changed no voxel. */
const NO_CHANGE: LabelmapDiff = {
  indices: new Uint32Array(0),
  before: new Uint8Array(0),
  after: new Uint8Array(0),
};

const nameOf = (text: Name) => (typeof text === "string" ? text : "…");

/** Where this device keeps the brush settings (a preference: no patient data). */
const BRUSH_KEY = "ygg-brush";

/** Every brush mode, as the task panel lists them. */
export const BRUSH_MODES: readonly BrushMode[] = ["brush", "eraser", "grow", ...FILL_MODES];

/** The brush settings this device used last, or the defaults. */
export function storedBrush(): BrushSettings {
  const defaults: BrushSettings = {
    mode: "brush",
    size: BRUSH_SIZES.initial,
    ranged: false,
    range: {},
    tolerance: GROW_TOLERANCE.initial,
    toleranceShare: GROW_TOLERANCE_SHARE.initial,
    grow3d: false,
    reach: GROW_REACH.initial,
    follow: true,
  };
  try {
    const value = JSON.parse(localStorage.getItem(BRUSH_KEY) ?? "null") as Partial<
      Omit<BrushSettings, "mode">
    > & { mode?: string };
    // The threshold brush of earlier versions is the brush with its range on.
    const threshold = value?.mode === "threshold";
    const mode = threshold
      ? "brush"
      : (BRUSH_MODES.find((known) => known === value?.mode) ?? defaults.mode);
    const within = (n: unknown, { min, max }: { min: number; max: number }) =>
      typeof n === "number" && n >= min && n <= max ? n : undefined;
    const number = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : undefined);
    const lower = number(value?.range?.lower);
    const upper = number(value?.range?.upper);
    return {
      mode,
      size: within(value?.size, BRUSH_SIZES) ?? defaults.size,
      share: within(value?.share, { min: 0, max: 1 }),
      ranged: threshold || value?.ranged === true,
      range: orderedRange({ lower, upper }),
      tolerance: within(value?.tolerance, GROW_TOLERANCE) ?? defaults.tolerance,
      toleranceShare:
        within(value?.toleranceShare, GROW_TOLERANCE_SHARE) ?? defaults.toleranceShare,
      grow3d: value?.grow3d === true,
      reach: within(value?.reach, GROW_REACH) ?? defaults.reach,
      follow: value?.follow !== false,
    };
  } catch {
    return defaults;
  }
}

function storeBrush(brush: BrushSettings): void {
  try {
    localStorage.setItem(BRUSH_KEY, JSON.stringify(brush));
  } catch {
    // Storage refused (private mode): the defaults come back next time.
  }
}

/** Where this device keeps the masks' opacity (a preference: no patient data). */
const OPACITY_KEY = "ygg-mask-opacity";
/** The masks' opacity until the reader changes it: the fill the first labelmap editor drew with. */
export const DEFAULT_OPACITY = 0.55;

/** The mask opacity this device used last, or the default. */
export function storedOpacity(): number {
  try {
    const value = Number(localStorage.getItem(OPACITY_KEY) ?? Number.NaN);
    return Number.isFinite(value) && value >= 0 && value <= 1 ? value : DEFAULT_OPACITY;
  } catch {
    return DEFAULT_OPACITY;
  }
}

function storeOpacity(opacity: number): void {
  try {
    localStorage.setItem(OPACITY_KEY, String(opacity));
  } catch {
    // Storage refused (private mode): the default comes back next time.
  }
}

/** How many video frame masks are read ahead of the frame on screen, all frames together. */
const MASKS_AHEAD = 32;

/**
 * The video frames whose masks are read now, `counts` giving each frame's number of masks: the
 * frame on screen and the one before it, then the next frames with masks while they fit in
 * {@link MASKS_AHEAD} (the next one always), so playback finds their masks ready. The read masks
 * kept stay within `MASKS_KEPT`.
 */
export function framesToRead(
  counts: ReadonlyMap<number, number>,
  playhead: number,
): ReadonlySet<number> {
  const near = new Set<number>();
  if (playhead < 0) return near;
  near.add(playhead);
  const before = [...counts.keys()].filter((frame) => frame < playhead);
  if (before.length) near.add(Math.max(...before));
  const after = [...counts.keys()].filter((frame) => frame > playhead).sort((a, b) => a - b);
  let budget = MASKS_AHEAD - (counts.get(playhead) ?? 0);
  for (const [index, frame] of after.entries()) {
    const count = counts.get(frame) ?? 0;
    if (index > 0 && count > budget) break;
    near.add(frame);
    budget -= count;
  }
  return near;
}

export function useWorkspaceLabelmaps({
  projectId,
  session,
  manifest,
  registry,
  annotations,
  userId,
  opinions,
  canWrite,
  seriesId,
  image,
  undo,
  media,
  colours,
  preview,
  io,
  repeat,
}: LabelmapsOptions): WorkspaceLabelmaps {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [store] = useState(() => new LabelmapStore(io ?? apiIo(queryClient, projectId), session));
  const tasks = useMemo(
    () => labelmapTasks(manifest, registry, colours),
    [manifest, registry, colours],
  );
  store.tasks = tasks;
  const version = useSyncExternalStore(store.subscribe, store.getVersion);
  const slots = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  const [geometries, setGeometries] = useState<ReadonlyMap<string, VolumeGeometry | null>>(
    new Map(),
  );
  const [tool, setTool] = useState<ArmedSegmentation | null>(null);
  const [brush, setBrushState] = useState<BrushSettings>(storedBrush);
  // The brush is a preference of this device, not data: it is remembered across reloads.
  useEffect(() => storeBrush(brush), [brush]);
  // "Paint over other classes" the reader chose, by task (kept while the page is open).
  const [paintOverChoices, setPaintOverChoices] = useState<ReadonlyMap<string, boolean>>(new Map());
  const paintOverOf = (taskId: string): PaintOver => {
    const configured = configuredPaintOver(tasks.get(taskId)?.task);
    if (configured.locked) return configured;
    return { on: paintOverChoices.get(taskId) ?? configured.on, locked: false };
  };
  /** The write rule of label `value` of task `taskId`. */
  const ruleFor = (taskId: string, value: number) => ({
    value,
    paintOver: paintOverOf(taskId).on,
  });
  // A bound being picked from the image, until the press that sets it (not remembered).
  const [picking, setPicking] = useState<RangeBound | null>(null);
  const [pointer] = useState(() => new PointerValue());
  const [values] = useState(() => new ShownValues());
  const [opacity, setOpacityState] = useState(storedOpacity);
  useEffect(() => storeOpacity(opacity), [opacity]);
  // Masks the reader showed or hid. Otherwise processors' proposals show, as their shapes do,
  // until the reader's own mask takes their place (in opinions mode, also then); others' do not.
  const [chosen, setChosen] = useState<ReadonlyMap<string, ShownChoice>>(new Map());
  // "Hide processor proposals" (`proposalsHidden.ts`) takes every processor's mask off the viewer;
  // a dismissed one left the task panel, and the viewer with it.
  const proposalsOff = useProposalsHidden();
  const dismissed = useDismissedProposals(projectId, canWrite).ids;
  // The labels unticked among the proposals', by proposal group (`proposalGroup`).
  const [unticked, setUnticked] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  // Labels drawn otherwise than fully, by `taskId|labelId`.
  const [displays, setDisplays] = useState<ReadonlyMap<string, LabelDisplay>>(new Map());
  const displayOf = (taskId: string, labelId: string) =>
    displays.get(`${taskId}|${labelId}`) ?? LABEL_DISPLAY;
  /** A label's share of the masks' opacity (0: hidden). */
  const shareOf = (taskId: string, labelId: string) => {
    const { visible, opacity: share } = displayOf(taskId, labelId);
    return visible ? share : 0;
  };

  // Leaving the workspace saves what is pending (after a Lock there is nothing left to save).
  useEffect(() => () => void store.flush(), [store]);
  // Another series: masks of the others go, once saved.
  useEffect(() => {
    void store.flush().then(() => store.prune(seriesId));
  }, [store, seriesId]);

  const geometry = seriesId === undefined ? undefined : geometries.get(seriesId);
  const painting = canWrite && !opinions;

  // The pixel grids of the open series' images, for 2D masks (asset-level tasks). The
  // viewer lists the same assets (one query).
  const seriesAssets = useQuery({
    ...seriesAssetsQuery(projectId, seriesId ?? ""),
    enabled: seriesId !== undefined,
  });
  const grids = useMemo(() => {
    const map = new Map<string, VolumeGeometry | null>();
    for (const { row, meta } of seriesAssets.data?.assets ?? []) {
      if (row.seriesId === seriesId) map.set(row.id, assetPixelGeometry(meta));
    }
    return map;
  }, [seriesAssets.data, seriesId]);
  // The image the panel answers: the one asked for, or the series' only image.
  const onImage = image ?? (grids.size === 1 ? [...grids.keys()][0] : undefined);
  const spacings = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const { row, meta } of seriesAssets.data?.assets ?? []) {
      if (row.seriesId === seriesId) map.set(row.id, assetPixelSpacing(meta) !== null);
    }
    return map;
  }, [seriesAssets.data, seriesId]);
  const geometryOf = (target: Target): VolumeGeometry | null | undefined => {
    if (target.kind === "series") return target.id === seriesId ? geometry : undefined;
    if (target.kind === "asset") return grids.get(target.id);
    return undefined;
  };
  const millimetres = (target: Target) =>
    target.kind !== "asset" || spacings.get(target.id) === true;
  /** The longer side in pixels of a picture the brush is sized in pixels on. */
  const pictureSide = (target: Target): number | undefined => {
    const grid = millimetres(target) ? undefined : geometryOf(target);
    return grid ? Math.max(grid.dimensions[0], grid.dimensions[1]) : undefined;
  };
  const brushSizeOn = (target: Target): BrushSize => {
    const side = pictureSide(target);
    return side ? brushOnPicture(side, brush.share) : { size: brush.size, max: BRUSH_SIZES.max };
  };
  /** The image a 2D mask lies on, as the layer names it. */
  const placeOf = (target: Target) => (target.kind === "asset" ? { assetId: target.id } : {});

  /** The reader's labelmap slots on the open series and its images, by key. */
  const ownSlots = useMemo(() => {
    const own = new Map<string, { state: SlotState; entry: LabelmapTask }>();
    for (const [key, state] of slots) {
      const entry = tasks.get(state.info.taskId);
      const { target } = state.info;
      const onSeries = target.kind === "series" && target.id === seriesId;
      const onImage = target.kind === "asset" && grids.has(target.id);
      // The page keeps every reading's slots: the one on screen alone shows.
      if (entry && (onSeries || onImage) && slotInReading(state.info, repeat)) {
        own.set(key, { state, entry });
      }
    }
    return own;
  }, [slots, tasks, seriesId, grids, repeat]);

  const segmentsOf = (entry: LabelmapTask): LabelmapSegment[] =>
    entry.labels.map((label, index) => ({
      value: index + 1,
      color: label.color,
      label: nameOf(label.name),
      opacity: shareOf(entry.task.id, label.id),
    }));

  const subscribeMedia = useMemo(
    () => (listener: () => void) => media?.subscribe(listener) ?? (() => {}),
    [media],
  );
  /** Whether the reader paints slot `target`'s mask now: the open series, or the panel's image. */
  const paintedOn = (target: Target) =>
    (target.kind === "series" && target.id === seriesId) ||
    (target.kind === "asset" && target.id === onImage);
  // The armed task's slot on the open series or the panel's image.
  const armed = (painting && tool && tasks.get(tool.taskId)) || undefined;
  // A video's frames' masks: the brush paints the one of the annotated frame on screen.
  const frameRate = armed?.framed ? armed.task.frameRate : undefined;
  const armedFrame = useSyncExternalStore(subscribeMedia, () =>
    armed?.framed && media ? annotatedFrame(media.position(), frameRate) : null,
  );
  const armedKey = armed
    ? [...ownSlots].find(
        ([, { entry, state }]) =>
          entry.task.id === armed.task.id &&
          paintedOn(state.info.target) &&
          (armed.framed ? state.info.frame === armedFrame : state.info.frame === undefined),
      )?.[0]
    : undefined;
  const armedState = armedKey ? ownSlots.get(armedKey)?.state : undefined;
  const armedOn = armedState ? geometryOf(armedState.info.target) : undefined;

  /** Whether the reader's own mask holds anything: the working copy's strokes, else what is saved. */
  const holdsOf = (key: string, state: SlotState, entry: LabelmapTask): boolean => {
    const status = store.status(key);
    return status ? status === "mask" : holdsMask(entry, state.value);
  };
  /** Whether the reader's own mask is an answer (an empty one, where that counts as one). */
  const answeredOf = (key: string, state: SlotState, entry: LabelmapTask): boolean => {
    const status = store.status(key);
    if (status === "mask") return true;
    return status === "empty" ? emptyAnswers(entry) : answersMask(entry, state.value);
  };
  /** The key of the reader's own slot where an annotation's mask lies. */
  const ownKeyOf = ({ task, target, frame }: OpenedAnnotation["row"]): string => {
    const taskId = task.split("@")[0] ?? "";
    const again = repeat?.target === target.id && repeat.tasks.includes(taskId);
    return readingKey(
      typeof frame === "number" ? frameKey(taskId, target.id, frame) : slotKey(taskId, target.id),
      again ? 2 : 1,
    );
  };
  // Proposals left aside when the reader wrote on another one shown with them.
  const passedOver = useRef(new Set<string>());
  // The masks the reader's own takes the place of: what it was made from, and what was there when
  // they started. One written since then shows.
  const taken = useMemo((): ReadonlySet<string> => {
    const ids = new Set<string>();
    for (const { row } of annotations ?? []) {
      const entry = tasks.get(row.task.split("@")[0] ?? "");
      const key = ownKeyOf(row);
      const state = entry && slots.get(key);
      if (!state || state.id === row.id) continue;
      // Emptied by hand, the mask does not bring back what it was made from: the reader would
      // take it for theirs, not cleared. Undone to before their first write, it does.
      const emptied = store.status(key) === "empty" && state.value === undefined;
      if (!emptied && !answeredOf(key, state, entry)) continue;
      if (
        state.derivedFrom?.includes(row.id) ||
        // UUIDv7: the earlier ID is the earlier annotation.
        row.id < state.id ||
        passedOver.current.has(row.id)
      ) {
        ids.add(row.id);
      }
    }
    return ids;
  }, [annotations, slots, tasks, repeat, version]);
  const offered = useMemo((): ReadonlySet<string> => {
    const ids = new Set<string>();
    for (const { row } of annotations ?? []) {
      const choice = chosen.get(row.id);
      // A dataset's imported mask shows as a processor's proposal does (`ygg annotate`); ground
      // truth (`isGroundTruth`) is no proposal, so "Hide processor proposals" leaves it.
      const processor = row.provenance.actor.kind === "processor" || isImported(row);
      if (processor && proposalsOff && !isGroundTruth(row)) continue;
      if (processor && !opinions && dismissed.has(row.id) && !choice?.on) continue;
      const proposal =
        processor && tasks.has(row.task.split("@")[0] ?? "") && (opinions || !taken.has(row.id));
      // Shown by hand, then replaced by the reader's own mask: it is no longer drawn over it,
      // unless the reader shows it again (Undo brings it back).
      const replaced = choice?.on && !choice.taken && taken.has(row.id) && !opinions;
      if (choice && !replaced ? choice.on : proposal) ids.add(row.id);
    }
    return ids;
  }, [annotations, tasks, taken, chosen, opinions, proposalsOff, dismissed]);
  /**
   * The masks a reader's own of slot `state` can start from: the ground truth of the item, the
   * processors' proposals, then the readings to correct, in the task panel's order.
   */
  const startsOf = ({ info }: SlotState, entry: LabelmapTask): OpenedAnnotation[] => {
    const { taskId, target, frame } = info;
    const all = annotations ?? [];
    const stage = queryClient
      .getQueryData(itemStagesQuery(projectId, target.id).queryKey)
      ?.find((item) => item.task === taskId && item.targetId === target.id);
    return [
      ...processorAnswers(all, taskId, target.id, frame).filter(({ row }) => isGroundTruth(row)),
      ...processorProposals(all, taskId, target.id, frame),
      ...correctable(all, entry.task, target.id, userId, frame, stage).filter(
        (item) => !authorUnverified(item),
      ),
    ].filter(({ body }) => body !== undefined);
  };
  /**
   * What the reader's first write on slot `state` goes on top of: the first of those masks that
   * is shown, with the labels ticked for Accept; undefined: an empty mask.
   */
  const startFor = (state: SlotState, entry: LabelmapTask): StartingMask | undefined => {
    const on = geometryOf(state.info.target);
    if (!on || !seriesId) return undefined;
    const proposal = startsOf(state, entry).find(({ row, body }) => {
      if (!offered.has(row.id)) return false;
      const loaded = store.mask(entry.type.labelmap.mask(body as never), seriesId, on);
      return !(loaded && "error" in loaded);
    });
    if (!proposal) return undefined;
    const off = unticked.get(proposalGroup(proposal));
    if (!off?.size) return { proposal };
    return {
      proposal,
      labels: new Set(entry.labels.flatMap(({ id }) => (off.has(id) ? [] : [id]))),
    };
  };
  /** The proposals shown for a slot are left aside: the reader wrote its mask. */
  const passOver = (key: string) => {
    const state = session.get(key);
    const entry = state && tasks.get(state.info.taskId);
    if (!entry) return;
    for (const { row } of startsOf(state, entry)) {
      if (offered.has(row.id)) passedOver.current.add(row.id);
    }
  };
  // Armed on a mask that holds nothing, the tool paints on a copy of the mask shown there (an
  // empty one without): what the reader sees is what their first write saves (copy-on-edit).
  useEffect(() => {
    if (!armed || !armedKey || !armedState || !armedOn || !seriesId) return;
    if (!editable(armedState) || holdsOf(armedKey, armedState, armed)) return;
    store.create(armedKey, seriesId, armed, armedOn, startFor(armedState, armed));
    // `version`: once the device drafts or the mask copied are read.
  }, [armed, armedKey, armedState, armedOn, seriesId, store, version, offered, unticked]);
  useEffect(
    () => (armedKey === undefined ? undefined : () => store.release(armedKey)),
    [armedKey, store],
  );
  // That copy is drawn in place of the mask it is of, and the others shown there go: only one is
  // painted on.
  const starting = armedKey !== undefined && store.status(armedKey) === "start";
  const startId = starting ? store.startOf(armedKey)?.row.id : undefined;
  const shown = useMemo((): ReadonlySet<string> => {
    const entry = armedState && tasks.get(armedState.info.taskId);
    if (startId === undefined || !entry) return offered;
    const ids = new Set(offered);
    for (const { row } of startsOf(armedState, entry)) if (row.id !== startId) ids.delete(row.id);
    return ids;
  }, [offered, startId, armedState, annotations, tasks]);

  // A video's frames' masks are read when their frame is on screen or about to be (or they hold
  // strokes, or a draft kept on the device): a long video has many, and only one frame is drawn at
  // a time. The next frames' masks are read ahead, so playback finds them ready (`ready`).
  const playhead = useSyncExternalStore(subscribeMedia, () => media?.position()?.frame ?? -1);
  /** How many masks each video frame has, by frame (own slots and the masks shown). */
  const framedMasks = useMemo(() => {
    const counts = new Map<number, number>();
    const add = (frame: number) => counts.set(frame, (counts.get(frame) ?? 0) + 1);
    for (const { state } of ownSlots.values()) {
      if (state.info.frame !== undefined && state.value !== undefined) add(state.info.frame);
    }
    for (const { row } of annotations ?? []) {
      const entry = tasks.get(row.task.split("@")[0] ?? "");
      if (entry?.framed && typeof row.frame === "number" && shown.has(row.id)) add(row.frame);
    }
    return counts;
  }, [ownSlots, annotations, shown, tasks]);
  const near = useMemo(() => framesToRead(framedMasks, playhead), [framedMasks, playhead]);
  const { labelmaps, loading } = useMemo((): {
    labelmaps: ShownLabelmap[];
    loading: ReadonlySet<number>;
  } => {
    const loading = new Set<number>();
    if (!seriesId) return { labelmaps: [], loading };
    const list: ShownLabelmap[] = [];
    const held = new Set<string>();
    // A previewed state replaces the annotation's own, read-only.
    for (const { row, body, payload } of preview ?? []) {
      held.add(row.id);
      const on = geometryOf(row.target);
      const entry = tasks.get(row.task.split("@")[0] ?? "");
      if (!on || body === undefined || !entry) continue;
      const loaded = store.mask(entry.type.labelmap.mask(body as never), seriesId, on);
      const selector = payload?.selector;
      if (!loaded && selector?.space === "pixel") loading.add(selector.frame ?? 0);
      list.push({
        key: `preview|${row.id}`,
        seriesId,
        ...placeOf(row.target),
        ...(selector?.space === "pixel" && selector.frame && { frame: selector.frame }),
        labelmap: loaded && "labelmap" in loaded ? loaded.labelmap : null,
        segments: entry.type.labelmap.segments(body as never).map(({ value, label }) => {
          const known = entry.labels.find(({ id }) => id === label);
          return {
            value,
            color: known?.color ?? "#9a9a9a",
            label: known ? nameOf(known.name) : label,
            opacity: shareOf(entry.task.id, label),
          };
        }),
        editable: false,
        own: true,
      });
    }
    for (const [key, { state, entry }] of ownSlots) {
      if (state.server && held.has(state.server.id)) continue;
      if (state.server) held.add(state.server.id);
      const target = state.info.target;
      const on = geometryOf(target);
      if (!on) continue;
      const { frame } = state.info;
      if (frame !== undefined && !near.has(frame) && !store.labelmap(key) && !store.keeps(state)) {
        continue;
      }
      const labelmap = store.workingFor(key, state, entry, on, seriesId);
      if (labelmap === null && state.value === undefined && !store.labelmap(key)) continue;
      // Not written on: only the armed tool needs it.
      if (store.status(key) === "start" && key !== armedKey) continue;
      if (labelmap === null && frame !== undefined) loading.add(frame);
      if (hidden.has(key)) continue;
      list.push({
        key,
        seriesId,
        ...placeOf(target),
        ...(state.info.frame !== undefined && { frame: state.info.frame }),
        labelmap: labelmap instanceof Labelmap ? labelmap : null,
        segments: segmentsOf(entry),
        // 2D masks are painted on the image the panel answers.
        editable:
          painting &&
          editable(state) &&
          (target.kind === "series" || (target.kind === "asset" && target.id === onImage)),
        own: true,
      });
    }
    // A task's several readers' masks show each in its reader's colour.
    const colours = readerColours(annotations ?? []);
    for (const { row, body, payload } of annotations ?? []) {
      if (!shown.has(row.id) || held.has(row.id) || row.deletedAt !== null) continue;
      if (row.id === startId) continue;
      const on = geometryOf(row.target);
      if (!on || body === undefined) continue;
      const entry = tasks.get(row.task.split("@")[0] ?? "");
      if (!entry) continue;
      // A video frame's mask is read only while its frame is on screen or next: a processor's
      // masks of every frame are not all downloaded when the video opens.
      if (entry.framed && typeof row.frame === "number" && !near.has(row.frame)) {
        continue;
      }
      const loaded = store.mask(entry.type.labelmap.mask(body as never), seriesId, on);
      const actor = row.provenance.actor;
      const selector = payload?.selector;
      if (!loaded && entry.framed && typeof row.frame === "number") loading.add(row.frame);
      const readerColour =
        (entry.task.readers ?? 1) > 1 && !isConsensus(row)
          ? colours.get(readerKey(row))
          : undefined;
      list.push({
        key: `saved|${row.id}`,
        seriesId,
        ...placeOf(row.target),
        ...(selector?.space === "pixel" && selector.frame && { frame: selector.frame }),
        labelmap: loaded && "labelmap" in loaded ? loaded.labelmap : null,
        segments: entry.type.labelmap.segments(body as never).map(({ value, label }) => {
          const known = entry.labels.find(({ id }) => id === label);
          return {
            value,
            color: readerColour ?? known?.color ?? "#9a9a9a",
            label: known ? nameOf(known.name) : label,
            opacity: shareOf(entry.task.id, label),
          };
        }),
        editable: false,
        own: actor.kind === "user" && actor.id === userId && !isConsensus(row) && !isImported(row),
      });
    }
    return { labelmaps: list, loading };
  }, [
    ownSlots,
    annotations,
    shown,
    startId,
    armedKey,
    hidden,
    tasks,
    geometry,
    grids,
    onImage,
    seriesId,
    painting,
    userId,
    store,
    version,
    near,
    preview,
    displays,
  ]);

  // Playback waits for a frame's masks (`ready`): the frames still loading, and who waits.
  const loadingNow = useRef(loading);
  const readyWaiters = useRef(new Set<() => void>());
  useEffect(() => {
    loadingNow.current = loading;
    for (const check of [...readyWaiters.current]) check();
  }, [loading]);
  const ready = useCallback(
    (frame: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (loadingNow.current.has(frame)) return;
          readyWaiters.current.delete(check);
          resolve();
        };
        readyWaiters.current.add(check);
        check();
      }),
    [],
  );

  const armedPaintOver = armed ? paintOverOf(armed.task.id).on : false;
  const armedSize = armedState ? brushSizeOn(armedState.info.target).size : brush.size;
  const segmentationTool = useMemo((): SegmentationTool | null => {
    if (!tool || !armed || !armedKey || !painting) return null;
    const value = valueOfLabel(armed, tool.labelId);
    const label = armed.labels[value - 1];
    if (!label) return null;
    return {
      key: armedKey,
      value,
      color: label.color,
      label: nameOf(label.name),
      mode: brush.mode,
      size: armedSize,
      range: brush.ranged && (brush.mode === "brush" || brush.mode === "grow") ? brush.range : null,
      tolerance: brush.tolerance,
      toleranceShare: brush.toleranceShare,
      grow3d: brush.grow3d,
      reach: brush.reach,
      picking: brush.mode === "brush" || brush.mode === "grow" ? picking : null,
      follow: brush.follow,
      paintOver: armedPaintOver,
    };
  }, [tool, armed, armedKey, painting, brush, armedSize, picking, armedPaintOver]);
  // A pick ends with the tool: put down, or another mode.
  const pickable = segmentationTool !== null && (brush.mode === "brush" || brush.mode === "grow");
  useEffect(() => {
    if (!pickable) setPicking(null);
  }, [pickable]);

  /** Records changes of slots' masks, already applied, as one undoable step, and saves them. */
  const recordAll = (
    changes: readonly { readonly key: string; readonly diff: LabelmapDiff }[],
    label: string,
    mode: string,
  ) => {
    const steps = changes.map(({ key, diff }) => {
      if (store.status(key) === "start") passOver(key);
      const step = store.written(key, diff);
      const state = session.get(key);
      const labelmap = store.labelmap(key);
      if (state && labelmap) {
        logProcess({
          type: "stroke",
          task: state.info.taskId,
          annotation: state.id,
          target: state.info.target,
          ...(tool && tool.taskId === state.info.taskId && { label: tool.labelId }),
          mode,
          ...strokeExtent(diff, labelmap.geometry.dimensions),
          ...(mode !== "interpolate" &&
            mode !== "assist" &&
            mode !== "copy" && { durationMs: Math.round(strokeMs() ?? 0) }),
        });
      }
      return step;
    });
    undo.push({
      label,
      undo: () => {
        for (const step of steps) step.undo();
      },
      redo: () => {
        for (const step of steps) step.redo();
      },
    });
  };
  const record = (key: string, label: string, diff: LabelmapDiff, mode: string) =>
    recordAll([{ key, diff }], label, mode);

  /** Resolves once every slot of `keys` is in the session (false after `WAIT_MS`). */
  const slotsFor = (keys: readonly string[]) =>
    new Promise<boolean>((resolve) => {
      const check = () => keys.every((key) => session.get(key) !== undefined);
      if (check()) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(false);
      }, WAIT_MS);
      const unsubscribe = session.subscribe(() => {
        if (!check()) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(true);
      });
    });

  /**
   * The copy a write on slot `key` goes on: the reader's mask, or what it starts from (`startFor`)
   * while it holds nothing. Null while it loads; an error when it cannot be read.
   */
  const copyFor = (
    key: string,
    state: SlotState,
    entry: LabelmapTask,
    on: VolumeGeometry,
    series: string,
  ) => {
    if (!holdsOf(key, state, entry)) {
      if (!store.create(key, series, entry, on, startFor(state, entry))) return null;
    }
    return store.workingFor(key, state, entry, on, series);
  };

  /**
   * An edit's change. One that changes no voxel of a copy of a proposal still makes it the
   * reader's: they accepted what is there already.
   */
  const changeOf = (key: string, edit: LabelmapEdit): LabelmapDiff | null =>
    edit.finish() ?? (store.startOf(key) ? NO_CHANGE : null);

  /**
   * Slot `key`'s working copy (`copyFor`), waited for. Null when it cannot be had (unreadable,
   * still loading after `WAIT_MS`).
   */
  const workingOf = (key: string, entry: LabelmapTask, on: VolumeGeometry, series: string) =>
    new Promise<Labelmap | null>((resolve) => {
      const check = () => {
        const state = session.get(key);
        if (!state) return false;
        const now = copyFor(key, state, entry, on, series);
        if (now === null) return false;
        resolve(now instanceof Labelmap ? now : null);
        return true;
      };
      if (check()) return;
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(null);
      }, WAIT_MS);
      const unsubscribe = store.subscribe(() => {
        if (!check()) return;
        clearTimeout(timer);
        unsubscribe();
      });
    });

  const layer: LabelmapLayer = {
    labelmaps,
    opacity,
    tool: segmentationTool,
    geometry: (series, next) =>
      setGeometries((previous) => {
        const old = previous.get(series);
        if (old === next || (old && next && sameGeometry(old, next))) return previous;
        return new Map(previous).set(series, next);
      }),
    stroke: (key, diff) => {
      const now = segmentationTool;
      const label =
        now?.mode === "eraser"
          ? intl.formatMessage(messages.erase)
          : intl.formatMessage(
              now?.mode === "grow"
                ? growMessage
                : now && isFillMode(now.mode)
                  ? fillMessage
                  : paintMessage,
              { label: now?.label ?? "" },
            );
      // The process log keeps its words: a stroke kept to a range is a threshold stroke.
      const mode = !now
        ? "paint"
        : now.mode === "brush"
          ? bounded(now.range)
            ? "threshold"
            : "paint"
          : now.mode;
      record(key, label, diff, mode);
    },
    disarm: () => setTool(null),
    pick: (bound, value) => {
      // Two decimals at most: what the fields show.
      const rounded = Math.round(value * 100) / 100;
      setBrushState((previous) => ({
        ...previous,
        ranged: true,
        range: orderedRange({ ...previous.range, [bound]: rounded }),
      }));
      setPicking(null);
    },
    pointer,
    values,
  };

  const setVisible = (key: string, visible: boolean) =>
    setHidden((previous) => {
      if (previous.has(key) === !visible) return previous;
      const next = new Set(previous);
      if (visible) next.delete(key);
      else next.add(key);
      return next;
    });

  const setShown = (annotationIds: readonly string[], on: boolean) =>
    setChosen((previous) => {
      const next = new Map(previous);
      const choose = (id: string, show: boolean) =>
        next.set(id, { on: show, taken: taken.has(id) });
      for (const id of annotationIds) choose(id, on);
      if (on && starting) {
        // The tool paints on one of them: showing another for the same mask takes its place.
        const chosenRows = (annotations ?? []).filter(({ row }) => annotationIds.includes(row.id));
        const keys = new Set(chosenRows.map(({ row }) => ownKeyOf(row)));
        for (const { row } of annotations ?? []) {
          if (!keys.has(armedKey) || annotationIds.includes(row.id)) continue;
          if (keys.has(ownKeyOf(row)) && offered.has(row.id)) choose(row.id, false);
        }
      }
      return next;
    });

  return {
    layer,
    ready,
    tasks,
    tool: segmentationTool ? tool : null,
    brush,
    picking: segmentationTool?.picking ?? null,
    setPicking,
    pointer,
    values,
    geometry,
    geometryOf,
    onImage,
    store,
    arm: (taskId, labelId, mode) => {
      const entry = tasks.get(taskId);
      // The label asked for, else the one armed, else the one used last (from item to item).
      const label =
        labelId ??
        (tool?.taskId === taskId ? tool.labelId : (lastLabel(taskId) ?? entry?.labels[0]?.id));
      if (!entry || !label) return;
      setTool({ taskId, labelId: label });
      if (mode) {
        setBrushState((previous) => ({ ...previous, mode }));
        setPicking(null);
      }
      // The label painted is shown.
      setDisplays((previous) => {
        const id = `${taskId}|${label}`;
        const display = previous.get(id);
        if (!display || display.visible) return previous;
        return new Map(previous).set(id, { ...display, visible: true });
      });
      // The mask painted on is shown (a video's: every frame's).
      for (const [key, { entry: own, state }] of ownSlots) {
        if (own.task.id === taskId && paintedOn(state.info.target)) setVisible(key, true);
      }
    },
    disarm: () => setTool(null),
    setBrush: (change) =>
      setBrushState((previous) => {
        const next = { ...previous, ...change };
        return { ...next, range: orderedRange(next.range) };
      }),
    paintOver: paintOverOf,
    setPaintOver: (taskId, on) => {
      if (configuredPaintOver(tasks.get(taskId)?.task).locked) return;
      setPaintOverChoices((previous) =>
        previous.get(taskId) === on ? previous : new Map(previous).set(taskId, on),
      );
    },
    opacity,
    setOpacity: (next) => {
      if (Number.isFinite(next)) setOpacityState(Math.min(1, Math.max(0, next)));
    },
    labelDisplay: displayOf,
    setLabelDisplay: (taskId, labelId, change) =>
      setDisplays((previous) => {
        const id = `${taskId}|${labelId}`;
        const old = previous.get(id) ?? LABEL_DISPLAY;
        const opacity =
          change.opacity !== undefined && Number.isFinite(change.opacity)
            ? Math.min(1, Math.max(0, change.opacity))
            : old.opacity;
        const next = { visible: change.visible ?? old.visible, opacity };
        if (next.visible === old.visible && next.opacity === old.opacity) return previous;
        const map = new Map(previous);
        if (next.visible && next.opacity === 1) map.delete(id);
        else map.set(id, next);
        return map;
      }),
    interpolate: () => {
      if (!segmentationTool) return undefined;
      const labelmap = store.labelmap(segmentationTool.key);
      // A 2D mask has one slice: nothing to interpolate.
      if (!labelmap || labelmap.geometry.dimensions[2] < 2) return undefined;
      // Along the slices the label was last painted across: sagittal strokes are interpolated
      // between sagittal slices; else the series' own slices.
      const { value } = segmentationTool;
      const axis = labelmap.axisOf(value);
      const done = interpolateSlices(labelmap, value, axis, segmentationTool.paintOver === true);
      if (!done) return null;
      record(
        segmentationTool.key,
        intl.formatMessage(interpolateMessage, { label: segmentationTool.label }),
        done.diff,
        "interpolate",
      );
      const [from = 0, to = 0] = [done.from, done.to]
        .map((index) => sliceNumber(labelmap.geometry, axis, index))
        .sort((a, b) => a - b);
      return { slices: done.filled, from, to };
    },
    shown,
    visible: (key) => !hidden.has(key),
    setVisible,
    unreadable: (annotationId) => {
      if (!shown.has(annotationId) || !seriesId) return undefined;
      const opened = annotations?.find(({ row }) => row.id === annotationId);
      const entry = opened && tasks.get(opened.row.task.split("@")[0] ?? "");
      const on = opened && geometryOf(opened.row.target);
      if (!opened?.body || !entry || !on) return undefined;
      const loaded = store.mask(entry.type.labelmap.mask(opened.body as never), seriesId, on);
      return loaded && "error" in loaded ? loaded.error : undefined;
    },
    toggle: (annotationId) => setShown([annotationId], !shown.has(annotationId)),
    setShown,
    holds: (key) => {
      const state = slots.get(key);
      const entry = state && tasks.get(state.info.taskId);
      return state !== undefined && entry !== undefined && holdsOf(key, state, entry);
    },
    answered: (key) => {
      const state = slots.get(key);
      const entry = state && tasks.get(state.info.taskId);
      return state !== undefined && entry !== undefined && answeredOf(key, state, entry);
    },
    unticked: (group) => unticked.get(group) ?? NO_LABELS,
    setTicked: (group, labelId, ticked) =>
      setUnticked((previous) => {
        const next = new Set(previous.get(group));
        if (ticked) next.delete(labelId);
        else next.add(labelId);
        return new Map(previous).set(group, next);
      }),
    start: async (key, from) => {
      const state = session.get(key);
      const entry = state && tasks.get(state.info.taskId);
      const on = state && geometryOf(state.info.target);
      if (!state || !entry || !on || !seriesId || !paintedOn(state.info.target)) return;
      passOver(key);
      await store.start(key, seriesId, entry, from, on);
    },
    millimetres,
    brushSize: brushSizeOn,
    setBrushSize: (target, size) => {
      const side = pictureSide(target);
      setBrushState((previous) => ({ ...previous, ...(side ? { share: size / side } : { size }) }));
    },
    interpolateFrames: async (key, from, label) => {
      const now = segmentationTool;
      const state = session.get(key);
      const source = session.get(from);
      const entry = state && tasks.get(state.info.taskId);
      const on = state && geometryOf(state.info.target);
      const position = media?.position();
      if (!now || now.mode === "eraser" || now.key !== key || !painting || !seriesId) {
        return "locked";
      }
      if (!state || !source || !entry?.framed || !on || !position) return "locked";
      if (!editable(state) || !paintedOn(state.info.target)) return "locked";
      const start = source.info.frame;
      const end = state.info.frame;
      if (start === undefined || end === undefined || start >= end) return "unchanged";
      const between = annotationFrames(position.times, entry.task.frameRate).filter(
        (frame) => frame > start && frame < end,
      );
      if (between.length === 0) return "unchanged";
      // The frames between have slots (empty ones for those without a mask), then copies.
      const reading = state.info.reading ?? 1;
      const targetId = state.info.target.id;
      const keyOf = (frame: number) =>
        readingKey(frameKey(entry.task.id, targetId, frame), reading);
      store.want(between.map((frame) => ({ taskId: entry.task.id, targetId, frame, reading })));
      const keys = between.map(keyOf);
      if (!(await slotsFor(keys))) return "loading";
      const a = await workingOf(from, entry, on, seriesId);
      const b = await workingOf(key, entry, on, seriesId);
      if (!a || !b) return "locked";
      const fills: { key: string; labelmap: Labelmap; weight: number }[] = [];
      for (const [n, frame] of between.entries()) {
        const slot = keys[n] ?? "";
        const there = session.get(slot);
        if (!there || !editable(there)) continue;
        const labelmap = await workingOf(slot, entry, on, seriesId);
        if (labelmap) fills.push({ key: slot, labelmap, weight: (frame - start) / (end - start) });
      }
      const diffs = interpolateMasks(a, b, now.value, fills, now.paintOver === true);
      if (!diffs) return "unchanged";
      const changes = fills.flatMap(({ key: slot }, n) => {
        const diff = diffs[n];
        return diff ? [{ key: slot, diff }] : [];
      });
      if (changes.length === 0) return "unchanged";
      recordAll(changes, label, "interpolate");
      for (const { key: slot } of changes) setVisible(slot, true);
      return "painted";
    },
    accept: (items, labelIds) => {
      type Change = { key: string; value: unknown; derivedFrom: readonly string[] };
      const changes: Change[] = [];
      /** What the slots held: nothing, or an empty mask that is an answer. */
      const before: Change[] = [];
      for (const { key, proposal } of items) {
        const state = session.get(key);
        const entry = state && tasks.get(state.info.taskId);
        const body = proposal.body as never;
        if (!state || !entry || !editable(state) || holdsOf(key, state, entry)) continue;
        if (!paintedOn(state.info.target) || proposal.body === undefined) continue;
        // The proposal's own mask file, kept to the chosen labels the task has: the others'
        // voxels read as background. Nothing is read, copied or uploaded.
        const segments = entry.type.labelmap
          .segments(body)
          .filter(({ label }) => labelIds.has(label) && valueOfLabel(entry, label) > 0);
        if (segments.length === 0) continue;
        changes.push({
          key,
          value: entry.type.labelmap.body(entry.type.labelmap.mask(body), segments),
          derivedFrom: [proposal.row.id],
        });
        before.push({
          key,
          value: answersMask(entry, state.value) ? state.value : undefined,
          derivedFrom: state.derivedFrom ?? [],
        });
        passOver(key);
      }
      if (changes.length === 0) return 0;
      const apply = () => {
        // The empty copies go: the masks accepted are opened in their place.
        for (const { key } of changes) store.discard(key);
        session.changeMany(changes);
        for (const { key } of changes) setVisible(key, true);
      };
      apply();
      undo.push({
        label: intl.formatMessage(acceptMessage, { count: changes.length }),
        undo: () => {
          // The copies made from those masks go with them, so nothing of them stays drawn.
          for (const { key } of changes) store.discard(key);
          session.changeMany(before);
        },
        redo: apply,
      });
      return changes.length;
    },
    paintFrames: async (taskId, labelId, assetId, frames, label) => {
      const entry = tasks.get(taskId);
      const target: Target = { kind: "asset", id: assetId };
      const on = geometryOf(target);
      if (!entry?.framed || !painting || !seriesId || !paintedOn(target)) return "locked";
      if (!on) return "loading";
      const [width = 0, height = 0] = on.dimensions;
      // Only the frames the task annotates, and only those the object is on.
      const times = media?.position()?.times;
      const annotated = times ? new Set(annotationFrames(times, entry.task.frameRate)) : null;
      const painted = frames.filter(
        ({ frame, mask }) =>
          (!annotated || annotated.has(frame)) &&
          mask.length === width * height &&
          mask.some((value) => value !== 0),
      );
      if (painted.length === 0) return "unchanged";
      const reading =
        repeat?.target === assetId && repeat.tasks.includes(taskId) ? (2 as const) : (1 as const);
      const keyOf = (frame: number) => readingKey(frameKey(taskId, assetId, frame), reading);
      store.want(painted.map(({ frame }) => ({ taskId, targetId: assetId, frame, reading })));
      const keys = painted.map(({ frame }) => keyOf(frame));
      if (!(await slotsFor(keys))) return "loading";
      const value = valueOfLabel(entry, labelId);
      const changes: { key: string; diff: LabelmapDiff }[] = [];
      let locked = 0;
      for (const [n, { mask }] of painted.entries()) {
        const key = keys[n] ?? "";
        const state = session.get(key);
        if (!state || !editable(state)) {
          locked++;
          continue;
        }
        const labelmap = await workingOf(key, entry, on, seriesId);
        if (!labelmap || labelmap.voxels.length !== mask.length) {
          locked++;
          continue;
        }
        // AI results keep to the task's overlap rule, as the reader's strokes do.
        const edit = new LabelmapEdit(labelmap, ruleFor(taskId, value));
        for (let index = 0; index < mask.length; index++) {
          if (mask[index]) edit.set(index, value);
        }
        const diff = changeOf(key, edit);
        if (!diff) continue;
        labelmap.changed(true);
        changes.push({ key, diff });
      }
      if (changes.length === 0) return locked > 0 ? "locked" : "unchanged";
      recordAll(changes, label, "assist");
      for (const { key } of changes) setVisible(key, true);
      return "painted";
    },
    copyFrame: async (key, from, label) => {
      const state = session.get(key);
      const source = session.get(from);
      const entry = state && tasks.get(state.info.taskId);
      const on = state && geometryOf(state.info.target);
      if (!state || !source || !entry?.framed || !on || !seriesId || !painting) return "locked";
      if (!editable(state) || !paintedOn(state.info.target)) return "locked";
      // The earlier frame's mask: its working copy, else the saved one, loaded.
      const copied = await new Promise<Labelmap | null>((resolve) => {
        const check = () => {
          const now = store.labelmap(from) ?? store.workingFor(from, source, entry, on, seriesId);
          if (now === null) {
            // Still loading, unless there is nothing to load.
            if (source.value !== undefined) return false;
            resolve(null);
            return true;
          }
          resolve(now instanceof Labelmap ? now : null);
          return true;
        };
        if (check()) return;
        const unsubscribe = store.subscribe(() => {
          if (check()) unsubscribe();
        });
      });
      if (!copied) return "locked";
      // It replaces the whole mask: nothing of a proposal shown stays under it.
      if (!holdsOf(key, state, entry) && !store.create(key, seriesId, entry, on)) return "loading";
      const working = store.labelmap(key) ?? store.workingFor(key, state, entry, on, seriesId);
      if (!(working instanceof Labelmap)) return working === null ? "loading" : "locked";
      if (working.voxels.length !== copied.voxels.length) return "locked";
      const edit = new LabelmapEdit(working);
      for (let index = 0; index < copied.voxels.length; index++) {
        edit.set(index, copied.voxels[index] ?? 0);
      }
      const diff = edit.finish();
      if (!diff) return "unchanged";
      working.changed(true);
      record(key, label, diff, "copy");
      setVisible(key, true);
      return "painted";
    },
    clear: (key, labelId, label) => {
      const state = session.get(key);
      const entry = state && tasks.get(state.info.taskId);
      const on = state && geometryOf(state.info.target);
      if (!state || !entry || !painting || !seriesId) return "locked";
      if (!editable(state)) return "locked";
      if (!holdsOf(key, state, entry)) return "unchanged";
      if (!on) return "loading";
      const working = store.labelmap(key) ?? store.workingFor(key, state, entry, on, seriesId);
      if (working === null) return "loading";
      if (!(working instanceof Labelmap)) return "locked";
      const value = labelId === null ? null : valueOfLabel(entry, labelId);
      const edit = new LabelmapEdit(working);
      const { voxels } = working;
      for (let index = 0; index < voxels.length; index++) {
        const now = voxels[index] ?? 0;
        if (now !== 0 && (value === null || now === value)) edit.set(index, 0);
      }
      const diff = edit.finish();
      if (!diff) return "unchanged";
      working.changed(true);
      record(key, label, diff, "clear");
      return "painted";
    },
    paint: (taskId, labelId, indices, label) => {
      const entry = tasks.get(taskId);
      if (!entry || entry.framed || !painting || !seriesId) return "locked";
      const found = [...ownSlots].find(
        ([, { entry: own, state }]) =>
          own.task.id === taskId &&
          state.info.target.kind === "series" &&
          state.info.target.id === seriesId,
      );
      if (!found) return "loading";
      const [key, { state }] = found;
      const on = geometryOf(state.info.target);
      if (!editable(state)) return "locked";
      if (!on) return "loading";
      // A saved mask not opened yet, or the proposal it starts from, starts loading here (AI
      // assist applies its result once it is: the caller tries again).
      const working = copyFor(key, state, entry, on, seriesId);
      if (working !== null && !(working instanceof Labelmap)) return "locked";
      const labelmap = working ?? undefined;
      if (!labelmap) return "loading";
      const value = valueOfLabel(entry, labelId);
      // AI results keep to the task's overlap rule, as the reader's strokes do.
      const edit = new LabelmapEdit(labelmap, ruleFor(taskId, value));
      for (const index of indices) edit.set(index, value);
      const diff = changeOf(key, edit);
      if (!diff) return "unchanged";
      labelmap.changed(true);
      record(key, label, diff, "assist");
      setVisible(key, true);
      return "painted";
    },
  };
}
