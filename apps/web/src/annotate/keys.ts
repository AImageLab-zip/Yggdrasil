/**
 * The task panel's keys (spec §12: a key for every tool), shared with the in-page guides that
 * name them (`guides/generate.ts`).
 */
import type { ShapeKind } from "@yggdrasil/plugin-api";
import type { BrushMode } from "@yggdrasil/viewer-shell";

/**
 * Arming the drawing tool of the first geometry task on screen of that kind. G is the outline
 * tool (`polygon`), which clicks corners and traces; freehand tasks take it too (`shapeKind`
 * folds their kind into `polygon`), so V, their key until 20 December 2026, arms nothing.
 */
export const TOOL_KEYS: Readonly<Record<ShapeKind, string>> = {
  point: "p",
  box: "o",
  polygon: "g",
  line: "d",
  polyline: "shift+d",
  angle: "k",
  cobb: "shift+k",
  bidirectional: "j",
  ellipse: "y",
  // Never armed on its own (above): listed for the type only, with the outline tool's key.
  freehand: "g",
  probe: "u",
  "oriented-box": "shift+o",
  "mesh-region": "m",
};

/** The kinds with a tool of their own, in the order their keys are listed. */
export const TOOL_KINDS = (Object.keys(TOOL_KEYS) as ShapeKind[]).filter(
  (kind) => kind !== "freehand",
);

/** Arming the hole tool on the selected polygon. */
export const HOLE_KEY = "shift+g";

/** "Magnetic" of the outline tool's redraw strokes, on or off. */
export const MAGNETIC_KEY = "alt+g";

/** The brush modes of labelmap tasks. */
export const MODE_KEYS: Record<BrushMode, string> = {
  brush: "b",
  eraser: "e",
  grow: "l",
  lasso: "shift+l",
  rectangle: "shift+r",
  circle: "shift+c",
};

/** "Paint over other classes" of the labelmap task on screen, on or off. */
export const PAINT_OVER_KEY = "shift+b";

/** The area to annotate: hiding it for a moment (beside Q, every overlay), and zooming to it. */
export const AREA_KEY = "shift+q";
export const AREA_ZOOM_KEY = "shift+z";

/** Slice interpolation of the armed labelmap. */
export const INTERPOLATE_KEY = "i";

/** "Next item" from the reader's queue. */
export const NEXT_KEY = "n";

/** The previous and next task page of the task panel (annotation mode). */
export const PREVIOUS_TASK_KEY = "alt+arrowup";
export const NEXT_TASK_KEY = "alt+arrowdown";

/** Arming smart segment (an interactive processor) on the task on screen bound to one. */
export const SMART_SEGMENT_KEY = "s";
