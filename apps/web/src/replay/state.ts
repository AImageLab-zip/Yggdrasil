/**
 * What a replay shows at each step (agent-v1 §5): the objects' masks, the open object's recent
 * prompts, the agent's last words and view. Computed once for every step, so scrubbing to any
 * step is a lookup.
 *
 * At step n, a committed object shows the mask of its latest commit, until a later `delete` of it
 * or an `edit` (it is then the open object). The open object (after `new-object` or `edit`, until
 * `commit` or `discard`) shows the mask of its latest step; `discard` drops it, and a re-opened
 * object goes back to its last commit. Later commits are drawn over earlier ones, the open object
 * over them all. An undo takes back the last prompt shown.
 */
import type { ReplayDocument, ReplayMask, ReplayStep } from "./document.ts";

/** An object as shown: which one it is (its colour), its name and the mask on screen. */
export interface ShownObject {
  /** The object's index in the document's `objects`: stable through the run. */
  readonly instance: number;
  readonly name: string;
  readonly mask: ReplayMask;
  /** The mask is its commit's (not the open object's working mask). */
  readonly committed: boolean;
}

export interface ReplayFrame {
  /** The objects with a mask, in drawing order (each over the ones before it). */
  readonly objects: readonly ShownObject[];
  /** The object being segmented, if any. */
  readonly open: number | null;
  /** The open object's prompts since it was opened, the latest last: step indices. */
  readonly prompts: readonly number[];
  /** The latest `say` step at or before this one. */
  readonly say: number | null;
  /** The latest `view` step at or before this one. */
  readonly view: number | null;
  /** The latest view or prompt step: where the viewer goes. */
  readonly focus: number | null;
}

/** The prompts of the open object shown at once, the latest ones. */
export const RECENT_PROMPTS = 8;

interface ObjectState {
  committed: ReplayMask | null;
  /** The step of its latest commit: later commits are drawn over earlier ones. */
  committedAt: number;
  working: ReplayMask | null;
}

const EMPTY: ReplayFrame = {
  objects: [],
  open: null,
  prompts: [],
  say: null,
  view: null,
  focus: null,
};

/** The state before the first step. */
export const NO_FRAME: ReplayFrame = EMPTY;

/**
 * The display state after each step (`frames[n]` once step n has happened), the objects' names
 * and the object each step acts on.
 */
export function replayFrames(doc: ReplayDocument): {
  frames: readonly ReplayFrame[];
  names: readonly string[];
  /** The object each step acts on (null for steps on none). */
  stepObjects: readonly (number | null)[];
} {
  const states: ObjectState[] = doc.objects.map(() => ({
    committed: null,
    committedAt: -1,
    working: null,
  }));
  let open: number | null = null;
  let prompts: number[] = [];
  let say: number | null = null;
  let view: number | null = null;
  let focus: number | null = null;
  const frames: ReplayFrame[] = [];
  const stepObjects: (number | null)[] = [];
  let previous = EMPTY;
  const close = (object: number | null) => {
    if (open !== object) return;
    open = null;
    prompts = [];
  };

  for (const [n, step] of doc.steps.entries()) {
    let masks = true;
    const object = "object" in step ? step.object : null;
    const state = object === null ? undefined : states[object];
    switch (step.kind) {
      case "say":
        say = n;
        masks = false;
        break;
      case "view":
        view = n;
        focus = n;
        masks = false;
        break;
      case "new-object":
      case "edit":
        if (state) {
          open = object;
          prompts = [];
          state.working = step.kind === "edit" ? step.mask : null;
        }
        break;
      case "prompt":
        if (state) {
          if (open !== object) prompts = [];
          open = object;
          state.working = step.mask;
          prompts = [...prompts, n].slice(-RECENT_PROMPTS);
          focus = n;
        }
        break;
      case "undo":
        if (state) {
          if (open !== object) prompts = [];
          open = object;
          state.working = step.mask ?? { voxels: 0, bbox: null, bits: "" };
          prompts = prompts.slice(0, -1);
        }
        break;
      case "discard":
        if (state) state.working = null;
        close(object);
        break;
      case "commit":
        if (state) {
          state.committed = step.mask;
          state.committedAt = n;
          state.working = null;
        }
        close(object);
        break;
      case "delete":
        if (state) {
          state.committed = null;
          state.working = null;
        }
        close(object);
        break;
      default:
        masks = false;
        break;
    }
    const frame: ReplayFrame = {
      objects: masks ? shown(doc, states, open) : previous.objects,
      open,
      prompts,
      say,
      view,
      focus,
    };
    frames.push(frame);
    stepObjects.push(object);
    previous = frame;
  }
  return { frames, names: doc.objects.map(({ name }) => name), stepObjects };
}

function shown(
  doc: ReplayDocument,
  states: readonly ObjectState[],
  open: number | null,
): ShownObject[] {
  const order = states
    .map((state, object) => ({ state, object }))
    .filter(({ state, object }) => object !== open && state.committed !== null)
    .sort((a, b) => a.state.committedAt - b.state.committedAt)
    .map(({ state, object }) => ({ object, mask: state.committed, committed: true }));
  const working = open === null ? null : (states[open]?.working ?? null);
  if (open !== null && working) order.push({ object: open, mask: working, committed: false });
  return order.flatMap(({ object, mask, committed }) =>
    mask && mask.voxels > 0 && mask.bbox !== null
      ? [{ instance: object, name: doc.objects[object]?.name ?? "", mask, committed }]
      : [],
  );
}

/** The step at or before `n` of a kind in `kinds` within `seconds` of display time `time`. */
export function recentStep(
  steps: readonly ReplayStep[],
  times: readonly number[],
  n: number,
  time: number,
  seconds: number,
  kinds: readonly ReplayStep["kind"][],
): number | null {
  for (let at = Math.min(n, steps.length - 1); at >= 0; at--) {
    const when = times[at] ?? 0;
    if (time - when > seconds) return null;
    if (kinds.includes((steps[at] as ReplayStep).kind)) return at;
  }
  return null;
}
