/**
 * Shapes over one view (spec §6, §12): the workspace's geometry annotations drawn as an SVG layer
 * on the viewport, and the drawing tools. With a tool armed, the primary button draws (a point is
 * a click, a box a drag or two clicks on opposite corners, an outline (`polygon`) corners clicked
 * and stretches traced by dragging, mixed as the reader likes (`outline.ts`), closed on its first
 * vertex, a double click or Enter);
 * without one, the reader drags a shape's handles or body to edit it. The workspace saves, undoes
 * and deletes; this layer converts between the screen and selectors (`shapes.ts`).
 *
 * Every edit also has a single-pointer and a keyboard path (WCAG 2.5.7 and 2.1.1): a click
 * on a selected shape's handle (a vertex, a corner, or the centre, which stands for the whole
 * shape) picks it and the next click on the image puts it there; arrow keys nudge the selected
 * shape or its picked handle (Shift: ten times further), `.` and `,` pick the next or previous
 * handle, Delete removes a picked polygon vertex; Enter places the armed shape at the view's
 * centre. The selected shape's handles are also focusable buttons (Tab reaches them, focus picks
 * one, and `.`/`,` move the focus with the pick), and a shape placed from the keyboard takes the
 * focus on its centre. Screen readers hear the shapes on the view as one line of text. The hole tool draws an inner ring into the selected polygon with the polygon gestures.
 *
 * With the outline tool armed, a stroke that starts on the selected polygon's outline redraws a
 * stretch of it (`redraw.ts`) instead of starting a new shape: it must end on the outline too, and
 * replaces the shorter stretch between its ends. Magnetic (`ShapeLayer.magnetic`, on unless the
 * host says otherwise), the stroke follows the image's strongest nearby edge (`livewire.ts`) where
 * the view can read its image's pixels. A click there still places a vertex; Escape drops the
 * stroke. A trace of a new outline follows the hand: magnetic is for fixing an outline.
 *
 * No outline is saved crossing itself (`crossings.ts`): the small loops of a hand trace go when it
 * closes or redraws; one that crosses for real stays open, and an edit that would make it cross is
 * not applied. The view says so in a note.
 *
 * A shape in progress (a polygon's vertices, a box's first corner) is the workspace's too
 * (`ShapeLayer.sketches`), kept on the device like a finished one: it survives tool and
 * label changes, other items, reloads and the keys locking, and arming its task again continues
 * it. A move or reshape in progress is committed when the pointer is cancelled or the page is
 * hidden.
 *
 * The layer is ours rather than Cornerstone's annotation tools: those keep one global state per
 * frame of reference (a shape drawn on one MR sequence would show on the others), compute
 * statistics on every change, and tie contours to segmentations. Here a selector maps to the
 * screen through the viewport's own `worldToCanvas`, and nothing but the workspace holds shapes.
 */
import { Enums, type Types } from "@cornerstonejs/core";
import { DEFAULT_KINDS, type ShapeKind, type ViewerAsset } from "@yggdrasil/plugin-api";
import type { Measurements, Selector, Target, VolumeGeometry } from "@yggdrasil/specs";
import {
  measurementText,
  releaseFocus,
  type Shape,
  type ShapeLayer,
  type ShapeSketch,
  ShellContext,
  type TracedStretch,
  useShapeLayer,
  useShortcut,
} from "@yggdrasil/viewer-shell";
import {
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { edgeCostFor } from "./edgeSource.ts";
import { add, dot, norm, scaled, sub, type Vec3 } from "./geometry.ts";
import { type EdgeCost, type Pixel, Wire, wireOptions } from "./livewire.ts";
import {
  measure,
  measureAll,
  pictureScale,
  regionMeasures,
  type Scale,
  SPACING,
  type ValueSource,
  worldShape,
} from "./measure.ts";
import { type Outline, stepBack, withCorner, withStretch } from "./outline.ts";
import {
  nearestOnRing,
  pointAt,
  REDRAW_SNAP_PX,
  REDRAW_TOLERANCE,
  REDRAW_TOUCH_SNAP_PX,
  replaceStretch,
  simplify,
} from "./redraw.ts";
import { drawAxes, drawBidirectional, drawLine, drawLines, selectorCoords } from "./shapeKinds.ts";
import {
  boxesAligned,
  closedOutline,
  type DrawSpace,
  drawBox,
  drawPoint,
  drawPolygon,
  type HandleRef,
  labelPoint,
  moveTo,
  nudge as nudgeShape,
  type PixelFrame,
  selectorCentre,
  type ViewPlane,
  type ViewShape,
  viewShape,
} from "./shapes.ts";
import { useTouchGuard } from "./touch.ts";

const messages = defineMessages({
  group: { id: "shapes.group", defaultMessage: "Drawing" },
  finish: {
    id: "shapes.finish",
    defaultMessage: "Close outline or place shape",
  },
  cancel: {
    id: "shapes.cancel",
    defaultMessage: "Cancel or deselect",
  },
  delete: {
    id: "shapes.delete",
    defaultMessage: "Delete vertex or shape",
  },
  back: {
    id: "shapes.back",
    defaultMessage: "Remove last corner, traced stretch or selection",
  },
  left: { id: "shapes.left", defaultMessage: "Move left" },
  right: { id: "shapes.right", defaultMessage: "Move right" },
  up: { id: "shapes.up", defaultMessage: "Move up" },
  down: { id: "shapes.down", defaultMessage: "Move down" },
  leftFar: { id: "shapes.leftFar", defaultMessage: "Move it 10 pixels left" },
  rightFar: { id: "shapes.rightFar", defaultMessage: "Move it 10 pixels right" },
  upFar: { id: "shapes.upFar", defaultMessage: "Move it 10 pixels up" },
  downFar: { id: "shapes.downFar", defaultMessage: "Move it 10 pixels down" },
  nextHandle: {
    id: "shapes.nextHandle",
    defaultMessage: "Next handle",
  },
  previousHandle: {
    id: "shapes.previousHandle",
    defaultMessage: "Previous handle",
  },
  holeInvalid: {
    id: "shapes.holeInvalid",
    defaultMessage: "Hole must be inside the shape, apart from other holes.",
  },
  noBoxes: {
    id: "shapes.noBoxes",
    defaultMessage: "Boxes need an axis-aligned view.",
  },
  imageOnly: {
    id: "shapes.imageOnly",
    defaultMessage: "Single images only: use the stack layout.",
  },
  notAnnotated: {
    id: "shapes.notAnnotated",
    defaultMessage:
      "Not an annotation frame: Shift+F goes to the nearest, Page Up or Page Down to the next.",
  },
  noSpace: {
    id: "shapes.noSpace",
    defaultMessage:
      "Several images without shared coordinates: a project admin has to set this task’s level to “Image”.",
  },
  redrawMissed: {
    id: "shapes.redrawMissed",
    defaultMessage: "To redraw the outline, end the stroke on it: this stroke was not used.",
  },
  redrawCrossing: {
    id: "shapes.redrawCrossing",
    defaultMessage: "This stroke would make the outline cross itself: it was not used.",
  },
  editCrossing: {
    id: "shapes.editCrossing",
    defaultMessage: "This would make the outline cross itself: it was left as it was.",
  },
  outlineCrossing: {
    id: "shapes.outlineCrossing",
    defaultMessage:
      "The outline crosses itself, so it stays open. Backspace takes the last part back.",
  },
});

const handlePoint = defineMessage<{ number: number; shape: string }>({
  id: "shapes.handlePoint",
  defaultMessage: "Point {number} of {shape}",
});
const handleCentre = defineMessage<{ shape: string }>({
  id: "shapes.handleCentre",
  defaultMessage: "Centre of {shape}",
});
const onView = defineMessage<{ count: number; names: string }>({
  id: "shapes.onView",
  defaultMessage: "{count, plural, one {# shape} other {# shapes}}: {names}",
});

/** Within this many CSS pixels, a press closes a polygon on its first vertex. */
const CLOSE_PX = 8;
/** A drag shorter than this is a click. */
const DRAG_PX = 3;
/** The same for a finger, which lands less precisely and slides a little on a tap. */
const TOUCH_CLOSE_PX = 20;
const TOUCH_DRAG_PX = 10;
const closePx = (event: PointerEvent) =>
  event.pointerType === "touch" ? TOUCH_CLOSE_PX : CLOSE_PX;
const dragPx = (event: PointerEvent) => (event.pointerType === "touch" ? TOUCH_DRAG_PX : DRAG_PX);
/**
 * A press of the outline tool becomes a trace once it moves this far from where it went down;
 * shorter, it is a click that places a corner. A pen's tip slides on glass as a finger does on a
 * tap, so it gets the finger's margin: a corner tapped with a pen does not turn into a tiny trace.
 */
const tracePx = (event: PointerEvent) =>
  event.pointerType === "touch" || event.pointerType === "pen" ? TOUCH_DRAG_PX : DRAG_PX;

/** The image a stack view shows, with its pixel frame. */
export interface ViewImage {
  readonly assetId: string;
  readonly frame: number;
  readonly pixels: PixelFrame;
  /** Its columns and rows. */
  readonly size?: readonly [number, number];
  /** The pixels of the reduced copy drawn of a large image (`largeImage.ts`): its edges' grid. */
  readonly drawn?: PixelFrame;
}

/** What the overlay uses of a Cornerstone viewport, stack or volume. */
export interface ViewportLike {
  readonly element: HTMLDivElement;
  getCamera(): Types.ICamera;
  canvasToWorld(canvas: Types.Point2): Types.Point3;
  worldToCanvas(world: Types.Point3): Types.Point2;
  /** The decoded image on screen (stack viewports), whose edges a magnetic stroke follows. */
  getCornerstoneImage?(): Types.IImage | undefined;
  /** Its window (stack viewports): grey images' edges are those of the image as shown. */
  getProperties?(): { readonly voiRange?: { lower: number; upper: number } } | null | undefined;
}

/** What the overlay needs from one view. */
export interface ShapeView {
  /** Identifies the view in tests (`axial`, `stack`, …). */
  readonly name: string;
  readonly viewport: ViewportLike;
  /** The image on screen (stack views); volume views have none. */
  readonly image: () => ViewImage | null;
  /** Half the slice spacing along the view's normal (mm, world units). */
  readonly half: () => number;
  /** Whether world space here is the patient's (LPS millimetres). */
  readonly patient: boolean;
  /** The series' canonical geometry, which voxel selectors need; none for pictures. */
  readonly volume?: () => VolumeGeometry | null;
  /**
   * Whether world units are millimetres here: patient space or an image with a pixel
   * spacing. Pictures measure in pixels, or through their calibration. True when absent.
   */
  readonly millimetres?: () => boolean;
  /** Where probes and ROI statistics read image values; none when it cannot. */
  readonly values?: () => ValueSource | null;
  /**
   * Whether a video's frame is one a task annotates at `rate` frames per second; absent
   * on images that are not a video's frames.
   */
  readonly annotationFrame?: (frame: number, rate: number) => boolean;
  /**
   * Whether the series is one image in this view whatever its assets (a whole-slide image, whose
   * DICOM levels are assets of their own): its series-level shapes are pixel selectors of
   * the view's image, the frame being the image's (a slide's plane).
   */
  readonly seriesImage?: boolean;
  /**
   * Moves the view so that world position `world` is on screen (its slice), true when it
   * did. Views without slices of the patient (pictures) have none.
   */
  readonly goTo?: (world: Vec3) => boolean;
  /**
   * Brings a point of the canvas (CSS pixels) to the view's centre, zoomed by `factor`: how the view
   * frames the area to annotate. Views of single images only.
   */
  readonly centreOn?: (point: readonly [number, number], factor: number) => void;
  /**
   * Whether the view moves through slices (a volume's plane, a stack of several images), so the
   * task panel's lists may follow the one shown (`ViewSlices`). False when absent.
   */
  readonly sliced?: boolean;
}

/** The gesture a shape kind is drawn with. */
type Gesture = "click" | "span" | "polygon" | "line";

/** How each kind is drawn: a click, two points (drag or two clicks), a polygon, or an open line. */
export function gestureOf(kind: ShapeKind): Gesture {
  switch (kind) {
    case "point":
    case "probe":
      return "click";
    case "polygon":
    case "freehand":
      return "polygon";
    case "polyline":
    case "angle":
    case "cobb":
      return "line";
    default:
      return "span";
  }
}

/** The points an open line of a kind takes before it is finished on its own (polylines: none). */
const LINE_POINTS: Partial<Record<ShapeKind, number>> = { angle: 3, cobb: 4 };

/** The selector of a two-point gesture from `from` to `to`. */
function spanSelector(
  kind: ShapeKind,
  space: DrawSpace,
  plane: ViewPlane,
  from: Vec3,
  to: Vec3,
): Selector {
  switch (kind) {
    case "ellipse":
      return drawAxes(space, plane, "Ellipse", from, to);
    case "oriented-box":
      return drawAxes(space, plane, "OrientedBox", from, to);
    case "line":
      return drawLine(space, [from, to]);
    case "bidirectional":
      return drawBidirectional(space, plane, from, to);
    default:
      return drawBox(space, plane, from, to);
  }
}

/** The selector of an open line's points (a polyline, an angle, a Cobb angle's two lines). */
function lineSelector(kind: ShapeKind, space: DrawSpace, vertices: readonly Vec3[]): Selector {
  if (kind === "cobb") {
    return drawLines(space, [vertices.slice(0, 2), vertices.slice(2, 4)]);
  }
  return drawLine(space, vertices);
}

/** The shape key handlers of one view: drawing keys, and the keyboard's edits. */
export interface DraftHandle {
  drafting(): boolean;
  finish(): void;
  cancel(): void;
  back(): void;
  /** Places the armed tool's shape at the view's centre; false when it cannot here. */
  place(): boolean;
  /** Whether a handle of the selected shape is picked in this view. */
  picking(): boolean;
  release(): void;
  /** Moves the selected shape, or its picked handle, by canvas pixels. */
  nudge(dx: number, dy: number): void;
  /** Removes the picked handle's vertex; false when no vertex is picked (the shape then goes). */
  removePicked(): boolean;
  /** Picks the next (1) or previous (-1) handle of the selected shape. */
  cycle(step: 1 | -1): void;
}

/**
 * The overlays of one viewer, so its keys reach the one with a shape in progress, a picked handle
 * or the selected shape on screen. Whether one shows the selected shape, editable with no tool
 * armed, is state: the viewer's arrow keys then nudge it instead of turning slices.
 */
export class Drafts {
  private readonly handles = new Map<DraftHandle, boolean>();
  private readonly listeners = new Set<() => void>();
  private editing = false;

  join(handle: DraftHandle): () => void {
    this.handles.set(handle, false);
    return () => {
      this.handles.delete(handle);
      this.update();
    };
  }

  /** Reports whether `handle`'s view shows the selected shape, editable, with no tool armed. */
  report(handle: DraftHandle, editing: boolean): void {
    if (!this.handles.has(handle) || this.handles.get(handle) === editing) return;
    this.handles.set(handle, editing);
    this.update();
  }

  private update() {
    const editing = [...this.handles.values()].some(Boolean);
    if (editing === this.editing) return;
    this.editing = editing;
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Whether arrow keys edit the selected shape. */
  isEditing = (): boolean => this.editing;

  active(): DraftHandle | undefined {
    return [...this.handles.keys()].find((handle) => handle.drafting());
  }

  /** The view holding a picked handle, else the first showing the selected shape. */
  editor(): DraftHandle | undefined {
    const handles = [...this.handles.keys()];
    return (
      handles.find((handle) => handle.picking()) ??
      handles.find((handle) => this.handles.get(handle))
    );
  }

  picker(): DraftHandle | undefined {
    return [...this.handles.keys()].find((handle) => handle.picking());
  }

  /** Places the armed shape in the first view that can. */
  place(): boolean {
    return [...this.handles.keys()].some((handle) => handle.place());
  }
}

/** Whether the arrow keys of the viewer owning `drafts` edit its selected shape (see `Drafts`). */
export function useShapeEditing(drafts: Drafts): boolean {
  return useSyncExternalStore(drafts.subscribe, drafts.isEditing);
}

/** Shapes whose target is the series or one of its assets. */
export function seriesShapes<T extends Pick<Shape, "target">>(
  shapes: readonly T[],
  seriesId: string,
  assets: readonly ViewerAsset[],
): T[] {
  const ids = new Set(assets.map(({ id }) => id));
  return shapes.filter(
    ({ target }) =>
      (target.kind === "series" && target.id === seriesId) ||
      (target.kind === "asset" && ids.has(target.id)),
  );
}

const vec = (p: Types.Point3 | readonly number[]): Vec3 => [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];

/** The view's plane and screen axes, from the camera and the canvas. */
function planeOf(view: ShapeView): ViewPlane | undefined {
  const { viewport } = view;
  const camera = viewport.getCamera();
  if (!camera.focalPoint || !camera.viewPlaneNormal) return undefined;
  const origin = vec(viewport.canvasToWorld([0, 0]));
  const right = sub(vec(viewport.canvasToWorld([1, 0])), origin);
  const down = sub(vec(viewport.canvasToWorld([0, 1])), origin);
  if (norm(right) === 0 || norm(down) === 0) return undefined;
  return {
    origin: vec(camera.focalPoint),
    normal: vec(camera.viewPlaneNormal),
    right: scaled(right, 1 / norm(right)),
    up: scaled(down, -1 / norm(down)),
    half: view.half(),
  };
}

interface Visible {
  readonly shape: Shape;
  readonly view: ViewShape;
}

type Draft =
  | {
      /** Two points: a box's corners, a line's or an ellipse's. */
      readonly kind: "box";
      readonly from: Vec3;
      readonly to: Vec3;
      /** Started by a click: the next click sets the opposite corner (no drag needed). */
      readonly pending?: boolean;
    }
  | {
      readonly kind: "polygon";
      readonly vertices: readonly Vec3[];
      readonly hover?: Vec3;
      /** Which of the vertices were traced (`outline.ts`). */
      readonly traced?: readonly TracedStretch[];
      /** A trace in progress after the vertices: where the pointer went since it was pressed. */
      readonly trail?: readonly Vec3[];
    }
  | { readonly kind: "line"; readonly vertices: readonly Vec3[]; readonly hover?: Vec3 };

interface Drag {
  readonly key: string;
  readonly view: ViewShape;
  /** The handle dragged; the shape's body (a move) when undefined. */
  readonly handle?: HandleRef;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly start: readonly [number, number];
  readonly moved: boolean;
  /** The shape was selected before this press (a click on a selected point picks it). */
  readonly wasSelected: boolean;
}

/** A press of the outline tool: a corner when it lifts where it went down, else a trace. */
interface Trace {
  /** Where it went down, in canvas pixels, and in world positions. */
  readonly start: [number, number];
  readonly from: Vec3;
  readonly event: PointerEvent;
  /** Where the pointer went (world), from the press on. */
  readonly points: Vec3[];
  /** The last point taken, in canvas pixels. */
  end: readonly [number, number];
  /** Whether it went past `tracePx`: a trace, no longer a click. */
  tracing: boolean;
}

/** A redraw stroke in progress over the selected polygon (`redraw.ts`). */
interface RedrawStroke {
  readonly key: string;
  /** The ring it started on: 0 the outer one, then the holes. */
  readonly ring: number;
  /** Where it started, in canvas pixels. */
  readonly start: readonly [number, number];
  readonly touch: boolean;
  /** Whether the pointer went far enough for a stroke rather than a click. */
  far: boolean;
  /** Where the pointer went (world). */
  raw: Vec3[];
  /** The stroke as it will join (world): from the start on the outline, snapped when magnetic. */
  path: Vec3[];
  /** The magnetic stroke, once the image's edges are known, and what came before it. */
  wire: { readonly wire: Wire; readonly pixels: PixelFrame; readonly before: Vec3[] } | null;
  /** The pointer's latest position the magnetic stroke has not followed yet, and its frame. */
  pending: Vec3 | null;
  frame: number;
}

/** What a redraw stroke shows: the pointer's path (faint, when magnetic), the stroke, anchors. */
interface RedrawShown {
  readonly raw: readonly Vec3[];
  readonly path: readonly Vec3[];
  readonly anchors: readonly Vec3[];
  readonly magnetic: boolean;
}

/** Why an edit of a finished shape was not applied. */
type EditRefusal = "redrawMissed" | "redrawCrossing" | "editCrossing";
/** How long the note on it stays. */
const EDIT_NOTICE_MS = 4000;

/** Why the outline in progress did not close, and how many points it had. */
interface CloseRefusal {
  readonly reason: "holeInvalid" | "outlineCrossing";
  readonly points: number;
}

/** A handle of the selected shape picked by a click: the next click on the image moves it. */
interface Picked {
  readonly key: string;
  readonly handle: HandleRef;
}

/** Where the armed tool draws in this view, or why it cannot. */
type Drawing =
  | {
      readonly ok: true;
      readonly target: Target;
      readonly space: DrawSpace;
      /** The polygon a hole is cut into, as this view shows it. */
      readonly hole?: { readonly key: string; readonly view: ViewShape };
    }
  | { readonly ok: false; readonly reason: keyof typeof messages };

function drawingIn(
  layer: ShapeLayer,
  view: ShapeView,
  plane: ViewPlane,
  seriesId: string,
  assets: readonly ViewerAsset[],
  visible: readonly Visible[],
): Drawing | null {
  const { tool } = layer;
  if (!tool || layer.series !== seriesId) return null;
  if (tool.hole !== undefined) {
    // A hole is drawn where its polygon shows; other views keep their own tools.
    const item = visible.find(({ shape }) => shape.key === tool.hole);
    if (!item?.shape.editable || item.view.geometry !== "Polygon") return null;
    return {
      ok: true,
      target: item.shape.target,
      space: { space: "patient-LPS", frameOfReference: "series" },
      hole: { key: item.shape.key, view: item.view },
    };
  }
  const image = view.image();
  let drawing: Drawing;
  if (tool.level === "asset") {
    drawing = image
      ? {
          ok: true,
          target: { kind: "asset", id: image.assetId },
          space: { space: "pixel", frame: image.frame, pixels: image.pixels },
        }
      : { ok: false, reason: "imageOnly" };
  } else if (view.patient) {
    drawing = {
      ok: true,
      target: { kind: "series", id: seriesId },
      space: { space: "patient-LPS", frameOfReference: "series" },
    };
  } else if (image && view.seriesImage) {
    drawing = {
      ok: true,
      target: { kind: "series", id: seriesId },
      space: { space: "pixel", frame: image.frame, pixels: image.pixels },
    };
  } else if (image && assets.length === 1) {
    // One picture, or one video or multi-frame instance (an ultrasound cine loop)
    // whose frames the selector names.
    drawing = {
      ok: true,
      target: { kind: "series", id: seriesId },
      space: { space: "pixel", frame: image.frame, pixels: image.pixels },
    };
  } else {
    drawing = { ok: false, reason: "noSpace" };
  }
  if (drawing.ok && tool.kind === "box" && !boxesAligned(drawing.space, plane)) {
    return { ok: false, reason: "noBoxes" };
  }
  // A task with an annotation frame rate draws on its annotated frames only.
  if (
    drawing.ok &&
    image &&
    tool.frameRate &&
    view.annotationFrame &&
    !view.annotationFrame(image.frame, tool.frameRate)
  ) {
    return { ok: false, reason: "notAnnotated" };
  }
  return drawing;
}

/** Whether a shape in progress lies in this view: on its series or image, in the view's plane. */
function sketchShown(
  sketch: ShapeSketch,
  plane: ViewPlane,
  seriesId: string,
  image: ViewImage | null,
): boolean {
  const { target } = sketch;
  if (target.kind === "series" ? target.id !== seriesId : target.id !== image?.assetId) {
    return false;
  }
  const tolerance = Math.max(plane.half, 0.5);
  return sketch.points.every(
    (point) => Math.abs(dot(sub(vec(point), plane.origin), plane.normal)) <= tolerance,
  );
}

/** The pixel frame a shape's pixel selector needs in this view, if its image is on screen. */
function pixelsFor(
  shape: Pick<Shape, "selector" | "target">,
  image: ViewImage | null,
  assets: readonly ViewerAsset[],
  seriesImage = false,
) {
  if (shape.selector.space !== "pixel" || !image) return null;
  const frame = shape.selector.frame ?? 0;
  if (frame !== image.frame) return null;
  const { target } = shape;
  if (target.kind === "asset") return target.id === image.assetId ? image.pixels : null;
  if (seriesImage) return image.pixels;
  return assets.length === 1 && assets[0]?.id === image.assetId ? image.pixels : null;
}

/** A wheel event's legacy `wheelDeltaX`/`wheelDeltaY` (not in the DOM typings), where it has them. */
function legacyWheelDeltas(event: WheelEvent): { wheelDeltaX?: number; wheelDeltaY?: number } {
  const x: unknown = Reflect.get(event, "wheelDeltaX");
  const y: unknown = Reflect.get(event, "wheelDeltaY");
  return {
    ...(typeof x === "number" && { wheelDeltaX: x }),
    ...(typeof y === "number" && { wheelDeltaY: y }),
  };
}

/** How much of the view the area to annotate fills once framed. */
const AREA_FILL = 0.92;

/**
 * The area to annotate (`ShapeLayer.area`): what lies outside it is dimmed, and its border, drawn
 * outside it too, stands out on light and dark images. Nothing covers the pixels inside: the mask
 * cuts them out of both, and several shapes make one area.
 */
function AreaShade({ outlines }: { outlines: readonly string[] }) {
  const id = useId();
  const border = { fill: "none", strokeLinejoin: "round" } as const;
  return (
    <g aria-hidden data-guide="area-shade" data-shapes={outlines.length}>
      <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="100%" height="100%">
        <rect width="100%" height="100%" fill="white" />
        {outlines.map((d, i) => (
          <path key={i} d={d} fill="black" fillRule="evenodd" />
        ))}
      </mask>
      <g mask={`url(#${id})`}>
        <rect width="100%" height="100%" fill="black" fillOpacity={0.45} />
        {outlines.map((d, i) => (
          <path key={i} d={d} {...border} stroke="black" strokeOpacity={0.7} strokeWidth={7} />
        ))}
        {outlines.map((d, i) => (
          <path key={i} d={d} {...border} stroke="white" strokeWidth={4} />
        ))}
      </g>
    </g>
  );
}

export function ShapeOverlay({
  view,
  seriesId,
  assets,
  drafts,
}: {
  view: ShapeView | null;
  seriesId: string;
  assets: readonly ViewerAsset[];
  drafts: Drafts;
}) {
  const layer = useShapeLayer();
  if (!layer || !view) return null;
  return <Overlay layer={layer} view={view} seriesId={seriesId} assets={assets} drafts={drafts} />;
}

function Overlay({
  layer,
  view,
  seriesId,
  assets,
  drafts,
}: {
  layer: ShapeLayer;
  view: ShapeView;
  seriesId: string;
  assets: readonly ViewerAsset[];
  drafts: Drafts;
}) {
  const intl = useIntl();
  const [, setTick] = useState(0);
  // A box being dragged out, and where the pointer is: the rest of a shape in progress is the
  // workspace's (`layer.sketches`).
  const [boxDrag, setBoxDrag] = useState<{ from: Vec3; to: Vec3 } | null>(null);
  const [hover, setHover] = useState<Vec3 | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [closeRefused, setCloseRefused] = useState<CloseRefusal | null>(null);
  /** A trace of the outline tool (world points), drawn until the button goes up. */
  const [trail, setTrail] = useState<readonly Vec3[] | null>(null);
  const trace = useRef<Trace | null>(null);
  /** A redraw stroke over the selected polygon as drawn. */
  const [redraw, setRedraw] = useState<RedrawShown | null>(null);
  /** The last edit that was not applied: a new object each time, so its note starts over. */
  const [editRefused, setEditRefused] = useState<{ readonly reason: EditRefusal } | null>(null);
  const redrawStroke = useRef<RedrawStroke | null>(null);
  const element = view.viewport.element;

  // Redraw whenever the viewport does: the camera, the slice or the image changed.
  useEffect(() => {
    const redraw = () => setTick((tick) => tick + 1);
    element.addEventListener(Enums.Events.IMAGE_RENDERED, redraw);
    return () => element.removeEventListener(Enums.Events.IMAGE_RENDERED, redraw);
  }, [element]);

  const plane = planeOf(view);
  const image = view.image();
  const volume = view.volume?.() ?? null;
  const toCanvas = (world: Vec3): [number, number] => {
    const [x = 0, y = 0] = view.viewport.worldToCanvas([...world] as Types.Point3);
    return [x, y];
  };
  const points = (ring: readonly Vec3[]) => ring.map((p) => toCanvas(p).join(",")).join(" ");

  const visible: Visible[] = [];
  if (plane) {
    for (const shape of seriesShapes(layer.shapes, seriesId, assets)) {
      const selector = drag?.key === shape.key ? (dragged(drag) ?? shape.selector) : shape.selector;
      const shown = viewShape(
        selector,
        plane,
        pixelsFor(shape, image, assets, view.seriesImage),
        volume,
        shape.kind,
      );
      // A cross-section shows the shape; it is edited in a view its axes line up with.
      if (shown)
        visible.push({ shape: shown.fixed ? { ...shape, editable: false } : shape, view: shown });
    }
  }

  // The area to annotate on the image shown. A slide's holds on each of its planes.
  const area = layer.area;
  const areaRings: Vec3[][] = [];
  const areaOutlines: string[] = [];
  for (const { target, selector } of seriesShapes(area?.shapes ?? [], seriesId, assets)) {
    const here =
      view.seriesImage && image && selector.space === "pixel"
        ? { ...selector, frame: image.frame }
        : selector;
    const pixels = pixelsFor({ target, selector: here }, image, assets, view.seriesImage);
    const shown = pixels && plane ? viewShape(here, plane, pixels) : undefined;
    if (!shown) continue;
    areaRings.push(...shown.rings.map((ring) => [...ring]));
    areaOutlines.push(shown.rings.map((ring) => `M${points(ring).replaceAll(" ", "L")}Z`).join(""));
  }
  const frameArea = (): boolean => {
    const corners = areaRings.flat().map(toCanvas);
    if (!view.centreOn || corners.length === 0) return false;
    const [xs, ys] = [corners.map(([x]) => x), corners.map(([, y]) => y)];
    const [left, top] = [Math.min(...xs), Math.min(...ys)];
    const [width, height] = [Math.max(...xs) - left, Math.max(...ys) - top];
    const factor = AREA_FILL * Math.min(element.clientWidth / width, element.clientHeight / height);
    view.centreOn([left + width / 2, top + height / 2], Number.isFinite(factor) ? factor : 1);
    return true;
  };
  const framing = useRef(frameArea);
  framing.current = frameArea;
  const areaViews = area?.views;
  useEffect(() => areaViews?.join(() => framing.current()), [areaViews]);

  // The task panel's lists follow the slice of the view the reader last pressed, scrolled or
  // touched: this view reports what it shows after each render (`ViewSlices` throttles them).
  const slices = layer.slices;
  const [token] = useState(() => ({}));
  useEffect(() => {
    if (!slices) return;
    const claim = () => slices.claim(token);
    const options = { capture: true, passive: true } as const;
    for (const type of ["pointerdown", "wheel", "touchstart"] as const) {
      element.addEventListener(type, claim, options);
    }
    return () => {
      for (const type of ["pointerdown", "wheel", "touchstart"] as const) {
        element.removeEventListener(type, claim, options);
      }
      slices.leave(token);
    };
  }, [slices, element, token]);

  // Shapes take presses, so a wheel over one lands on this overlay, a sibling of the viewport's
  // element, and never reached the viewer's tools: hand it to the element, so the wheel scrolls
  // (and Ctrl+wheel zooms) over a shape as anywhere else on the image.
  const overlay = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const svg = overlay.current;
    if (!svg) return;
    const forward = (event: WheelEvent) => {
      const copy = new WheelEvent("wheel", {
        // Cornerstone reads the direction from the legacy `wheelDeltaY`, which a constructed
        // event otherwise derives with the opposite sign of a real one (Chrome's init accepts it).
        ...legacyWheelDeltas(event),
        cancelable: true,
        detail: event.detail,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaZ: event.deltaZ,
        deltaMode: event.deltaMode,
        clientX: event.clientX,
        clientY: event.clientY,
        screenX: event.screenX,
        screenY: event.screenY,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
      });
      if (!element.dispatchEvent(copy)) event.preventDefault();
    };
    svg.addEventListener("wheel", forward, { passive: false });
    return () => svg.removeEventListener("wheel", forward);
  }, [element]);

  useEffect(() => {
    slices?.report(token, {
      seriesId,
      view: view.name,
      sliced: view.sliced ?? false,
      ...(plane && {
        plane: {
          origin: plane.origin,
          normal: plane.normal,
          half: plane.half,
          patient: view.patient,
        },
      }),
      ...(image && { image: { assetId: image.assetId, frame: image.frame } }),
      shapes: visible.map(({ shape }) => shape.key),
    });
  });

  const drawing = plane ? drawingIn(layer, view, plane, seriesId, assets, visible) : null;
  const armed = drawing?.ok ? drawing : null;
  // Another of the page's tools holds the primary button (a brush, smart segment): no shape takes
  // the pointer, so a stroke over a shape paints instead of moving it.
  const annotationTool = useContext(ShellContext)?.annotationTool ?? null;
  const otherTool = annotationTool !== null && layer.tool === null;
  // The armed task's shape in progress here (a hole's for the hole tool), which presses continue.
  const active =
    armed && layer.tool
      ? layer.sketches.find(
          (sketch) =>
            sketch.taskId === layer.tool?.taskId &&
            sketch.target.id === armed.target.id &&
            sketch.hole === layer.tool.hole,
        )
      : undefined;
  const first = active?.points[0];
  const outline =
    active?.geometry === "Polygon"
      ? { vertices: active.points.map(vec), ...(active.traced && { traced: active.traced }) }
      : undefined;
  const draft: Draft | null = boxDrag
    ? { kind: "box", from: boxDrag.from, to: boxDrag.to }
    : trail
      ? { kind: "polygon", vertices: [], ...outline, trail }
      : active?.geometry === "Box" && first
        ? { kind: "box", from: vec(first), to: hover ?? vec(first), pending: true }
        : outline
          ? { kind: "polygon", ...outline, hover: hover ?? undefined }
          : active?.geometry === "Line"
            ? { kind: "line", vertices: active.points.map(vec), hover: hover ?? undefined }
            : null;
  /** The selected shape, as this view shows it, when the reader may edit it now. */
  const editable =
    !armed && !draft
      ? visible.find(({ shape }) => shape.key === layer.selected && shape.editable)
      : undefined;
  const pick = picked && editable?.shape.key === picked.key ? picked : null;
  /** The selected polygon, as this view shows it, when a stroke from its outline redraws it. */
  const redrawable =
    armed && !armed.hole && layer.tool?.kind === "polygon" && !draft
      ? visible.find(
          ({ shape, view: shown }) =>
            shape.key === layer.selected &&
            shape.editable &&
            shown.geometry === "Polygon" &&
            !shown.open &&
            shown.withRing !== undefined,
        )
      : undefined;
  const magnetic = layer.magnetic ?? true;
  /** The outline tool is armed with no shape in progress: a click on another shape selects it. */
  const switches = armed !== null && !armed.hole && layer.tool?.kind === "polygon" && !draft;
  // While the keyboard is on a handle, it follows the pick (`.` and `,`); a shape placed from the
  // keyboard takes it on its centre.
  const placedAt = useRef<number | null>(null);
  const pickKey = pick?.key;
  const pickHandle = pick?.handle;
  useEffect(() => {
    const svg = overlay.current;
    if (!svg) return;
    const active = svg.ownerDocument.activeElement;
    const placed = placedAt.current !== null && performance.now() - placedAt.current < 2000;
    const wanted =
      pickKey !== undefined && active instanceof SVGElement && svg.contains(active)
        ? { key: pickKey, handle: String(pickHandle) }
        : placed && layer.selected !== null
          ? { key: layer.selected, handle: "centre" }
          : null;
    if (!wanted) return;
    const target = [...svg.querySelectorAll<SVGElement>("[data-handle]")].find(
      (node) =>
        node.dataset.handle === wanted.handle &&
        node.closest("[data-key]")?.getAttribute("data-key") === wanted.key,
    );
    if (!target) return;
    if (placed) placedAt.current = null;
    if (target !== active) target.focus();
  });

  const canvasPoint = (event: { clientX: number; clientY: number }): [number, number] => {
    const box = element.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top];
  };
  const worldAt = (event: { clientX: number; clientY: number }): Vec3 =>
    vec(view.viewport.canvasToWorld(canvasPoint(event)));
  const canvasWorld = (x: number, y: number): Vec3 => vec(view.viewport.canvasToWorld([x, y]));

  /**
   * What `selector` measures as a shape of `kind` on `target` in this view: lengths in
   * millimetres, or in pixels on a picture without calibration; image values where the view
   * reads them. Undefined for kinds that measure nothing (points).
   */
  const measured = (
    selector: Selector,
    kind: ShapeKind,
    target: Target,
    values = true,
  ): Measurements | undefined => {
    if (kind === "point") return undefined;
    const now = planeOf(view);
    const shown = view.image();
    const pixels =
      selector.space === "pixel" && shown && (selector.frame ?? 0) === shown.frame
        ? shown.pixels
        : null;
    const coords = selectorCoords(selector, pixels, view.volume?.() ?? null);
    const shape = coords && worldShape(selector, coords);
    if (!now || !shape) return undefined;
    let scale: Scale = SPACING;
    if (selector.space === "pixel" && view.millimetres?.() === false) {
      const assetId = target.kind === "asset" ? target.id : shown?.assetId;
      scale = pictureScale(
        assetId === undefined ? undefined : layer.calibration?.(assetId, selector.frame ?? 0),
      );
    }
    const source = values ? (view.values?.() ?? null) : null;
    let result = source ? measureAll(kind, shape, scale, source, now) : measure(kind, shape, scale);
    // Inside an ultrasound image's calibrated region, lengths and areas are the region's
    // millimetres; image values stay the view's.
    if (coords && selector.space === "pixel" && view.millimetres?.() === false) {
      const assetId = target.kind === "asset" ? target.id : shown?.assetId;
      const regions = assets.find(({ id }) => id === assetId)?.meta.dicom?.ultrasoundRegions;
      const inRegion = regionMeasures(kind, selector, regions, coords);
      if (inRegion) result = { ...result, ...inRegion };
    }
    return Object.keys(result).length > 0 ? result : undefined;
  };
  const kindOf = (shape: Shape): ShapeKind =>
    shape.kind ?? DEFAULT_KINDS[shape.selector.geometry?.type ?? "Point"];
  /**
   * Saves a shape's new selector, measured again; without one (`ViewShape.moveHandle`,
   * `withRing`, `removeVertex` found that its outline would cross itself), says why not.
   */
  const changeShape = (
    shape: Shape,
    selector: Selector | undefined,
    refusal: EditRefusal = "editCrossing",
    how?: "nudge",
  ) => {
    if (!selector) {
      setEditRefused({ reason: refusal });
      return;
    }
    setEditRefused(null);
    layer.change(shape.key, selector, measured(selector, kindOf(shape), shape.target), how);
  };

  // The latest values for the native listeners and key handlers below.
  const current = useRef({
    armed,
    draft,
    layer,
    toCanvas,
    worldAt,
    editable,
    pick,
    canvasWorld,
    measured,
    changeShape,
    visible,
    redrawable,
    magnetic,
  });
  current.current = {
    armed,
    draft,
    layer,
    toCanvas,
    worldAt,
    editable,
    pick,
    canvasWorld,
    measured,
    changeShape,
    visible,
    redrawable,
    magnetic,
  };

  /**
   * The edge cost of the image on screen, for magnetic strokes: undefined until it is computed
   * (`ready` is called then), or where the view cannot read its image's pixels (volumes, slides).
   */
  const edgesNow = (ready: () => void): EdgeCost | undefined => {
    const { viewport } = view;
    const decoded = viewport.getCornerstoneImage?.();
    const image = view.image();
    const whole = decoded?.columns === image?.size?.[0] && decoded?.rows === image?.size?.[1];
    if (!decoded || !image || !(whole || image.drawn)) {
      return undefined;
    }
    return edgeCostFor(decoded, viewport.getProperties?.()?.voiRange, ready);
  };
  // The edges are computed ahead, once a magnetic stroke could start: a large photo's take a moment.
  const redrawKey = redrawable && magnetic ? redrawable.shape.key : undefined;
  useEffect(() => {
    if (redrawKey !== undefined) edgesNow(() => {});
  });

  /** One image pixel in world units (for the redraw's simplification), and in screen pixels. */
  const pixelSizes = (pixels = view.image()?.pixels): { world: number; screen: number } => {
    if (pixels) {
      const o = pixels.toWorld([0, 0]);
      const steps = [pixels.toWorld([1, 0]), pixels.toWorld([0, 1])];
      const world = Math.min(...steps.map((p) => norm(sub(p, o))));
      const [ox, oy] = current.current.toCanvas(o);
      const screen = Math.min(
        ...steps.map((p) => {
          const [x, y] = current.current.toCanvas(p);
          return Math.hypot(x - ox, y - oy);
        }),
      );
      return { world, screen };
    }
    const spacing = view.volume?.()?.spacing;
    const world = spacing ? Math.min(...spacing) : 1;
    return { world, screen: 1 };
  };

  /** Shows the redraw stroke in progress. */
  const showRedraw = (stroke: RedrawStroke) =>
    setRedraw({
      raw: [...stroke.raw],
      path: [...stroke.path],
      anchors: stroke.wire
        ? stroke.wire.wire.anchors.map((p) => stroke.wire?.pixels.toWorld(p) ?? [0, 0, 0])
        : [],
      magnetic: stroke.wire !== null,
    });

  /** Follows the pointer's latest position with the magnetic stroke. */
  const followWire = (stroke: RedrawStroke) => {
    if (stroke.frame) cancelAnimationFrame(stroke.frame);
    stroke.frame = 0;
    const { wire, pending } = stroke;
    if (!wire || !pending) return;
    stroke.pending = null;
    const path = wire.wire.extend(wire.pixels.fromWorld(pending));
    stroke.path = [...wire.before, ...path.map((p: Pixel) => wire.pixels.toWorld(p))];
  };

  /**
   * Starts a redraw stroke where the pointer went down, if that is on the outline of the
   * selected polygon (with the outline tool armed); false when it is not.
   */
  const startRedraw = (event: PointerEvent, start: [number, number]): boolean => {
    const { redrawable: item, toCanvas: project, worldAt: at } = current.current;
    if (!item) return false;
    const touch = event.pointerType === "touch";
    let best: { index: number; spot: NonNullable<ReturnType<typeof nearestOnRing>> } | undefined;
    item.view.rings.forEach((ring, index) => {
      const spot = nearestOnRing(ring.map(project), start);
      if (spot && (!best || spot.distance < best.spot.distance)) best = { index, spot };
    });
    if (!best || best.spot.distance > (touch ? REDRAW_TOUCH_SNAP_PX : REDRAW_SNAP_PX)) {
      return false;
    }
    const ring = item.view.rings[best.index] ?? [];
    redrawStroke.current = {
      key: item.shape.key,
      ring: best.index,
      start,
      touch,
      far: false,
      raw: [at(event)],
      path: [pointAt(ring, best.spot)],
      wire: null,
      pending: null,
      frame: 0,
    };
    setEditRefused(null);
    return true;
  };

  /** The redraw stroke follows the pointer. */
  const extendRedraw = (event: PointerEvent) => {
    const stroke = redrawStroke.current;
    if (!stroke) return;
    const point = canvasPoint(event);
    const [x0, y0] = stroke.start;
    if (Math.hypot(point[0] - x0, point[1] - y0) >= dragPx(event)) stroke.far = true;
    const world = current.current.worldAt(event);
    const last = stroke.raw[stroke.raw.length - 1];
    if (last) {
      const [lx, ly] = current.current.toCanvas(last);
      if (Math.hypot(point[0] - lx, point[1] - ly) < 1) return;
    }
    stroke.raw.push(world);
    if (!stroke.wire && current.current.magnetic) {
      // Magnetic from the moment the image's edges are known.
      const edges = edgesNow(() => {});
      const image = view.image();
      const pixels = image?.drawn ?? image?.pixels;
      const from = stroke.path[stroke.path.length - 1];
      if (edges && pixels && from) {
        stroke.wire = {
          wire: new Wire(edges, pixels.fromWorld(from), wireOptions(pixelSizes(pixels).screen)),
          pixels,
          before: stroke.path.slice(0, -1).concat([from]),
        };
      }
    }
    if (stroke.wire) {
      stroke.pending = world;
      // One search per frame, however fast the pointer reports.
      if (!stroke.frame) {
        stroke.frame = requestAnimationFrame(() => {
          stroke.frame = 0;
          if (redrawStroke.current !== stroke) return;
          followWire(stroke);
          showRedraw(stroke);
        });
      }
      return;
    }
    stroke.path.push(world);
    showRedraw(stroke);
  };

  /** Drops the redraw stroke in progress (Escape, a second finger, a cancelled pointer). */
  const dropRedraw = () => {
    const stroke = redrawStroke.current;
    if (stroke?.frame) cancelAnimationFrame(stroke.frame);
    redrawStroke.current = null;
    setRedraw(null);
  };

  /**
   * Ends the redraw stroke: the stretch it redraws is replaced, or the reader is told why not.
   * False when the pointer did not go far enough for a stroke (a click: it places a vertex).
   */
  const finishRedraw = (): boolean => {
    const stroke = redrawStroke.current;
    if (!stroke) return false;
    followWire(stroke);
    redrawStroke.current = null;
    setRedraw(null);
    if (!stroke.far) return false;
    const { visible: shown, toCanvas: project, changeShape: change } = current.current;
    const item = shown.find(({ shape }) => shape.key === stroke.key);
    const ring = item?.view.rings[stroke.ring];
    const first = stroke.path[0];
    const last = stroke.path[stroke.path.length - 1];
    if (!item?.view.withRing || !ring || !first || !last || stroke.path.length < 2) return true;
    const canvasRing = ring.map(project);
    const a = nearestOnRing(canvasRing, project(first));
    const b = nearestOnRing(canvasRing, project(last));
    if (!a || !b || b.distance > (stroke.touch ? REDRAW_TOUCH_SNAP_PX : REDRAW_SNAP_PX)) {
      setEditRefused({ reason: "redrawMissed" });
      return true;
    }
    const from = pointAt(ring, a);
    const to = pointAt(ring, b);
    const inner = simplify(
      [from, ...stroke.path.slice(1, -1), to],
      REDRAW_TOLERANCE * pixelSizes().world,
    ).slice(1, -1);
    change(
      item.shape,
      item.view.withRing(stroke.ring, replaceStretch(ring, a, b, inner)),
      "redrawCrossing",
    );
    return true;
  };
  const redrawing = useRef({ startRedraw, extendRedraw, finishRedraw, dropRedraw });
  redrawing.current = { startRedraw, extendRedraw, finishRedraw, dropRedraw };
  // The note on an edit that was not applied goes after a while.
  useEffect(() => {
    if (!editRefused) return;
    const timer = setTimeout(() => setEditRefused(null), EDIT_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [editRefused]);

  // A new calibration of the image on screen measures the reader's shapes on it again.
  const calibration = image ? layer.calibration?.(image.assetId, image.frame) : undefined;
  const calibrated = useRef<{ key: string; value: number | undefined } | null>(null);
  useEffect(() => {
    const key = image ? `${image.assetId}|${image.frame}` : "";
    const before = calibrated.current;
    calibrated.current = { key, value: calibration };
    if (!before || before.key !== key || before.value === calibration) return;
    for (const { shape } of visible) {
      if (shape.own && shape.editable && shape.selector.space === "pixel") {
        changeShape(shape, shape.selector);
      }
    }
  });

  // A pick ends when its shape is no longer the selected, editable one here.
  useEffect(() => {
    if (picked && !pick) setPicked(null);
  }, [picked, pick]);
  // Why an outline did not close goes once it, or the tool, changes. (A trace that closed it in
  // vain joins it in the same step: `CloseRefusal.points` counts it already.)
  const sketchPoints = active ? active.points.length : 0;
  const toolKey = layer.tool ? `${layer.tool.taskId}|${layer.tool.labelId}|${layer.tool.hole}` : "";
  useEffect(() => {
    setCloseRefused((now) => (now?.points === sketchPoints ? now : null));
  }, [sketchPoints]);
  useEffect(() => setCloseRefused(null), [toolKey]);

  /**
   * Closes the outline `vertices` into a shape (or a hole), without the small loops of a hand
   * trace; false when it cannot, and the outline goes on with its `kept` points.
   */
  const finishPolygon = (vertices: readonly Vec3[], kept = vertices.length): boolean => {
    const { armed: now, layer: shapes } = current.current;
    const plane = planeOf(view);
    if (!now || !plane || vertices.length < 3) return false;
    const ring = closedOutline(plane, vertices);
    if (!ring) {
      setCloseRefused({ reason: "outlineCrossing", points: kept });
      return false;
    }
    if (now.hole) {
      const cut = now.hole.view.withHole(ring);
      if (!cut) {
        setCloseRefused({ reason: "holeInvalid", points: kept });
        return false;
      }
      setHover(null);
      shapes.cut(now.hole.key, cut);
      return true;
    }
    setHover(null);
    const selector = drawPolygon(now.space, ring);
    const kind = shapes.tool?.kind ?? "polygon";
    shapes.add(now.target, selector, current.current.measured(selector, kind, now.target));
    return true;
  };

  /**
   * Ends a trace of the outline tool: the pointer's path, simplified as a redraw stroke is, joins
   * the outline in progress as one stretch. Ending near the outline's first point closes it, as a
   * press there does; anywhere else the outline stays open, for more corners or traces.
   */
  const finishTrace = (path: readonly Vec3[], event: PointerEvent) => {
    const { armed: now, draft: inProgress, layer: shapes, toCanvas: project } = current.current;
    if (!now) return;
    const before: Outline<Vec3> =
      inProgress?.kind === "polygon"
        ? { vertices: inProgress.vertices, traced: inProgress.traced ?? [] }
        : { vertices: [], traced: [] };
    const near = (a: Vec3 | undefined, b: Vec3 | undefined, px: number) => {
      if (!a || !b) return false;
      const [ax, ay] = project(a);
      const [bx, by] = project(b);
      return Math.hypot(ax - bx, ay - by) <= px;
    };
    let stretch = simplify(path, REDRAW_TOLERANCE * pixelSizes().world);
    // A trace from the last corner goes on from it rather than doubling it.
    if (near(stretch[0], before.vertices.at(-1), dragPx(event))) stretch = stretch.slice(1);
    const after = withStretch(before, stretch);
    const first = after.vertices[0];
    const end = after.vertices.at(-1);
    if (after.vertices.length > 3 && near(end, first, closePx(event))) {
      // Its end lies on the first point, which closes the ring: the end itself is not kept.
      if (finishPolygon(after.vertices.slice(0, -1), after.vertices.length)) return;
    }
    shapes.sketch(now.target, "Polygon", after.vertices, after.traced);
  };

  /** Adds the armed tool's shape `selector`, measured. */
  const addShape = (selector: Selector) => {
    const { armed: now, layer: shapes, measured: measure } = current.current;
    if (!now || !shapes.tool) return;
    shapes.add(now.target, selector, measure(selector, shapes.tool.kind, now.target));
  };

  /** Finishes an open line (a polyline needs two points, an angle three, a Cobb angle four). */
  const finishLine = (vertices: readonly Vec3[]) => {
    const { armed: now, layer: shapes } = current.current;
    const kind = shapes.tool?.kind;
    if (!now || !kind) return;
    if (vertices.length < (LINE_POINTS[kind] ?? 2)) return;
    setHover(null);
    addShape(lineSelector(kind, now.space, vertices));
  };

  /** Moves the picked handle to a clicked world position. */
  const putPicked = (world: Vec3): boolean => {
    const { pick: now, editable: item, changeShape: change } = current.current;
    if (!now || !item) return false;
    setPicked(null);
    change(item.shape, moveTo(item.view, now.handle, world));
    return true;
  };

  /** The armed shape at the view's centre (the keyboard's way to draw). */
  const place = (): boolean => {
    const { armed: now, draft: inProgress, layer: shapes, toCanvas: project } = current.current;
    const plane = planeOf(view);
    const width = element.clientWidth;
    const height = element.clientHeight;
    if (!now || inProgress || !plane || !shapes.tool || width === 0 || height === 0) return false;
    const at = current.current.canvasWorld;
    const square = (x: number, y: number, side: number): Vec3[] => [
      at(x - side / 2, y - side / 2),
      at(x + side / 2, y - side / 2),
      at(x + side / 2, y + side / 2),
      at(x - side / 2, y + side / 2),
    ];
    const side = Math.min(width, height) / 5;
    if (now.hole) {
      // A square around the polygon's centre, smaller until it fits inside.
      const [x, y] = project(now.hole.view.centre);
      for (let size = side / 2; size >= 2; size /= 2) {
        const cut = now.hole.view.withHole(square(x, y, size));
        if (cut) {
          shapes.cut(now.hole.key, cut);
          return true;
        }
      }
      setCloseRefused({ reason: "holeInvalid", points: 0 });
      return true;
    }
    const [x, y] = [width / 2, height / 2];
    const { kind } = shapes.tool;
    const half = side / 2;
    const gesture = gestureOf(kind);
    const selector =
      gesture === "click"
        ? drawPoint(now.space, at(x, y))
        : gesture === "span"
          ? spanSelector(
              kind,
              now.space,
              plane,
              at(x - half, kind === "line" || kind === "bidirectional" ? y : y - half),
              at(x + half, kind === "line" || kind === "bidirectional" ? y : y + half),
            )
          : gesture === "line"
            ? lineSelector(
                kind,
                now.space,
                kind === "cobb"
                  ? [
                      at(x - half, y - half / 2),
                      at(x + half, y - half / 2),
                      at(x - half, y + half / 2),
                      at(x + half, y + half),
                    ]
                  : kind === "angle"
                    ? [at(x + half, y), at(x, y), at(x, y - half)]
                    : [at(x - half, y + half / 2), at(x, y - half / 2), at(x + half, y + half / 2)],
              )
            : drawPolygon(now.space, square(x, y, side));
    shapes.add(now.target, selector, current.current.measured(selector, kind, now.target));
    // The new shape is selected: with the tool down, arrow keys move it, and it takes the focus.
    shapes.disarm();
    placedAt.current = performance.now();
    return true;
  };

  const [handle] = useState<DraftHandle>(() => ({
    drafting: () =>
      current.current.draft !== null || redrawStroke.current !== null || trace.current !== null,
    finish: () => {
      const now = current.current.draft;
      if (now?.kind === "polygon") finishPolygon(now.vertices);
      if (now?.kind === "line") finishLine(now.vertices);
    },
    cancel: () => {
      if (redrawStroke.current) {
        redrawing.current.dropRedraw();
        return;
      }
      // Escape during a trace drops that trace only, as it drops a redraw stroke.
      if (trace.current) {
        trace.current = null;
        setTrail(null);
        return;
      }
      const { armed: now, draft: inProgress, layer: shapes } = current.current;
      setBoxDrag(null);
      setHover(null);
      setTrail(null);
      if (now && inProgress) {
        const geometry =
          inProgress.kind === "box" ? "Box" : inProgress.kind === "line" ? "Line" : "Polygon";
        shapes.sketch(now.target, geometry, null);
      }
    },
    back: () => {
      const { armed: now, draft: inProgress, layer: shapes } = current.current;
      if (!now || (inProgress?.kind !== "polygon" && inProgress?.kind !== "line")) return;
      if (inProgress.kind === "line") {
        shapes.sketch(now.target, "Line", inProgress.vertices.slice(0, -1));
        return;
      }
      // The last corner, or the whole stretch the last trace added.
      const back = stepBack({ vertices: inProgress.vertices, traced: inProgress.traced ?? [] });
      shapes.sketch(now.target, "Polygon", back.vertices, back.traced);
    },
    place: () => place(),
    picking: () => current.current.pick !== null,
    release: () => setPicked(null),
    nudge: (dx, dy) => {
      const { editable: item, pick: now, changeShape: change, toCanvas: project } = current.current;
      if (!item) return;
      const target = now?.handle ?? "centre";
      const from =
        target === "centre" ? item.view.centre : (item.view.handles[target] ?? item.view.centre);
      const [x, y] = project(from);
      const at = current.current.canvasWorld;
      const selector = nudgeShape(item.view, target, sub(at(x + dx, y + dy), at(x, y)));
      // Nudges coalesce into one undo entry while they follow each other.
      change(item.shape, selector, "editCrossing", "nudge");
    },
    removePicked: () => {
      const { editable: item, pick: now, changeShape: change } = current.current;
      if (!item || !now || now.handle === "centre") return false;
      const rest = item.view.removeVertex(now.handle);
      // Refused, the vertex stays picked: Delete again must not remove the whole shape.
      if (!rest && spare(item.view, now.handle)) {
        change(item.shape, undefined);
        return true;
      }
      // A box's corner cannot go, nor a vertex its ring needs: nothing is removed.
      setPicked(null);
      if (rest) change(item.shape, rest);
      return true;
    },
    cycle: (step) => {
      const { editable: item, pick: now } = current.current;
      if (!item) return;
      const order: HandleRef[] =
        item.view.geometry === "Point" ? ["centre"] : [...item.view.handles.keys(), "centre"];
      const at = now ? order.indexOf(now.handle) : -1;
      const next = order[(at + step + order.length) % order.length] ?? "centre";
      setPicked({ key: item.shape.key, handle: next });
    },
  }));
  useEffect(() => drafts.join(handle), [drafts, handle]);
  const editing = editable !== undefined;
  useEffect(() => drafts.report(handle, editing), [drafts, handle, editing]);
  useEffect(() => layer.placers?.join(() => handle.place()), [layer.placers, handle]);
  // The host asks the views to show a shape (a proposal from the task panel).
  useEffect(
    () =>
      layer.revealers?.join((selector) => {
        const centre = selectorCentre(selector, view.volume?.() ?? null);
        return centre !== undefined && (view.goTo?.(centre) ?? false);
      }),
    [layer.revealers, view],
  );

  // Drawing takes the primary button before Cornerstone's tools see it; the other buttons and
  // the wheel stay theirs, so the reader can pan, zoom and scroll while drawing. A finger draws as
  // the primary button does, except that a polygon's vertex and a box's second corner go down when
  // it lifts: a second finger first makes the touch Cornerstone's pinch (pan and zoom) instead.
  useTouchGuard(element, () => current.current.armed !== null || current.current.pick !== null);
  useEffect(() => {
    let pressed: { start: [number, number]; from: Vec3 } | null = null;
    /** A finger's press that places a vertex or a corner when it lifts. */
    let tap: { start: [number, number]; from: Vec3; event: PointerEvent } | null = null;
    const touches = new Set<number>();
    let gesture = false;
    const gestureNow = (): Gesture | undefined => {
      const { armed: now, layer: shapes } = current.current;
      if (!now) return undefined;
      return now.hole ? "polygon" : shapes.tool ? gestureOf(shapes.tool.kind) : undefined;
    };
    /** A vertex, a point of an open line or a span's second point at `world`; false if none. */
    const place = (world: Vec3, start: [number, number], event: PointerEvent): boolean => {
      const { armed: now, draft: inProgress, layer: shapes, toCanvas: project } = current.current;
      if (!now) return false;
      const kind = gestureNow();
      if (kind === "span" && inProgress?.kind === "box" && inProgress.pending) {
        // The second click of a shape drawn without dragging: its opposite corner or end.
        const [x, y] = project(inProgress.from);
        const plane = planeOf(view);
        if (Math.hypot(x - start[0], y - start[1]) < dragPx(event) || !plane) return true;
        setHover(null);
        addShape(
          spanSelector(shapes.tool?.kind ?? "box", now.space, plane, inProgress.from, world),
        );
        return true;
      }
      const near = (point: Vec3 | undefined, px: number) => {
        if (!point) return false;
        const [x, y] = project(point);
        return Math.hypot(x - start[0], y - start[1]) <= px;
      };
      if (kind === "polygon") {
        const outline: Outline<Vec3> =
          inProgress?.kind === "polygon"
            ? { vertices: inProgress.vertices, traced: inProgress.traced ?? [] }
            : { vertices: [], traced: [] };
        const { vertices } = outline;
        const first = vertices[0];
        if (vertices.length >= 3 && near(first, closePx(event))) {
          finishPolygon(vertices);
          return true;
        }
        if (near(vertices.at(-1), dragPx(event))) return true;
        const next = withCorner(outline, world);
        shapes.sketch(now.target, "Polygon", next.vertices, next.traced);
        return true;
      }
      if (kind === "line") {
        const vertices = inProgress?.kind === "line" ? inProgress.vertices : [];
        // A polyline ends with a click on its last point (or Enter, or a double click).
        if (near(vertices.at(-1), closePx(event))) {
          if (vertices.length >= 2 && LINE_POINTS[shapes.tool?.kind ?? "polyline"] === undefined) {
            finishLine(vertices);
          }
          return true;
        }
        const next = [...vertices, world];
        const needed = LINE_POINTS[shapes.tool?.kind ?? "polyline"];
        if (needed !== undefined && next.length >= needed) {
          finishLine(next);
          return true;
        }
        shapes.sketch(now.target, "Line", next);
        return true;
      }
      return false;
    };
    const down = (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        touches.add(event.pointerId);
        if (touches.size > 1) {
          // A second finger: the gesture is Cornerstone's pinch; the first one's press is dropped.
          gesture = true;
          tap = null;
          pressed = null;
          trace.current = null;
          setTrail(null);
          setBoxDrag(null);
          redrawing.current.dropRedraw();
          return;
        }
      }
      const { armed: now, draft: inProgress, layer: shapes } = current.current;
      if (event.button !== 0 || event.isPrimary === false || gesture) return;
      if (!now) {
        // A picked handle goes where the image is clicked (the single-pointer move).
        if (current.current.pick) {
          event.preventDefault();
          event.stopPropagation();
          putPicked(current.current.worldAt(event));
          return;
        }
        if (shapes.selected !== null) shapes.select(null);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      releaseFocus(event.target as Node);
      element.setPointerCapture?.(event.pointerId);
      const world = current.current.worldAt(event);
      const start = canvasPoint(event);
      const kind = gestureNow();
      if (kind === "polygon") {
        // A stroke from the selected polygon's outline redraws it (a click there still places).
        if (redrawing.current.startRedraw(event, start)) {
          pressed = { start, from: world };
          return;
        }
        // Anywhere else the outline tool waits for the pointer: a corner where it lifts, or a
        // trace once it moves (`tracePx`). A finger's corner thus goes down when it lifts, too.
        trace.current = { start, from: world, event, points: [world], end: start, tracing: false };
        return;
      }
      const placing =
        kind === "line" || (kind === "span" && inProgress?.kind === "box" && inProgress.pending);
      if (placing) {
        if (event.pointerType === "touch") tap = { start, from: world, event };
        else place(world, start, event);
        return;
      }
      pressed = { start, from: world };
      if (kind === "span") setBoxDrag({ from: world, to: world });
    };
    const move = (event: PointerEvent) => {
      if (event.isPrimary === false || gesture) return;
      const { draft: inProgress } = current.current;
      if (redrawStroke.current) {
        redrawing.current.extendRedraw(event);
        return;
      }
      const now = trace.current;
      if (now) {
        const point = canvasPoint(event);
        // A point per canvas pixel or so: the simplification keeps the ones the shape needs.
        if (Math.hypot(point[0] - now.end[0], point[1] - now.end[1]) < 1) return;
        now.points.push(current.current.worldAt(event));
        now.end = point;
        if (!now.tracing) {
          now.tracing =
            Math.hypot(point[0] - now.start[0], point[1] - now.start[1]) >= tracePx(event);
        }
        if (now.tracing) setTrail([...now.points]);
        return;
      }
      if (inProgress?.kind === "box" && pressed) {
        setBoxDrag({ from: inProgress.from, to: current.current.worldAt(event) });
      } else if (inProgress && event.pointerType !== "touch") {
        setHover(current.current.worldAt(event));
      }
    };
    const up = (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        touches.delete(event.pointerId);
        if (touches.size === 0) gesture = false;
      }
      if (event.isPrimary === false) return;
      if (event.type === "pointercancel") {
        // A press the browser took over (a system gesture) places nothing.
        tap = null;
        pressed = null;
        trace.current = null;
        setTrail(null);
        setBoxDrag(null);
        redrawing.current.dropRedraw();
        return;
      }
      if (event.button !== 0) return;
      const traced = trace.current;
      if (traced) {
        trace.current = null;
        setTrail(null);
        event.stopPropagation();
        if (!traced.tracing) {
          place(traced.from, traced.start, traced.event);
          return;
        }
        const point = canvasPoint(event);
        const path = [...traced.points];
        if (Math.hypot(point[0] - traced.end[0], point[1] - traced.end[1]) >= 1) {
          path.push(current.current.worldAt(event));
        }
        finishTrace(path, traced.event);
        return;
      }
      if (tap) {
        const { start, from, event: press } = tap;
        tap = null;
        event.stopPropagation();
        place(from, start, press);
        return;
      }
      const { armed: now, layer: shapes } = current.current;
      if (!pressed) return;
      const { start, from } = pressed;
      pressed = null;
      if (!now) {
        redrawing.current.dropRedraw();
        return;
      }
      event.stopPropagation();
      if (redrawStroke.current) {
        // A click on the outline places a vertex, as anywhere else.
        if (!redrawing.current.finishRedraw()) place(from, start, event);
        return;
      }
      const end = canvasPoint(event);
      const far = Math.hypot(end[0] - start[0], end[1] - start[1]) >= dragPx(event);
      const kind = shapes.tool?.kind;
      if (kind && gestureOf(kind) === "click") {
        addShape(drawPoint(now.space, from));
      } else if (kind && gestureOf(kind) === "span") {
        const plane = planeOf(view);
        setBoxDrag(null);
        if (!far) {
          // A click starts a shape whose other corner or end the next click sets (WCAG 2.5.7).
          shapes.sketch(now.target, "Box", [from]);
          return;
        }
        if (plane) {
          addShape(spanSelector(kind, now.space, plane, from, current.current.worldAt(event)));
        }
      }
    };
    // A double click closes a polygon (its first press added the last vertex) or ends a polyline.
    const double = () => {
      const { draft: inProgress } = current.current;
      if (inProgress?.kind === "polygon" && inProgress.vertices.length >= 3) {
        finishPolygon(inProgress.vertices);
      }
      if (inProgress?.kind === "line") finishLine(inProgress.vertices);
    };
    element.addEventListener("pointerdown", down, { capture: true });
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerup", up, { capture: true });
    element.addEventListener("pointercancel", up, { capture: true });
    element.addEventListener("dblclick", double);
    return () => {
      element.removeEventListener("pointerdown", down, { capture: true });
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", up, { capture: true });
      element.removeEventListener("pointercancel", up, { capture: true });
      element.removeEventListener("dblclick", double);
    };
  }, [element, view]);

  // A tool disarmed or changed ends a drag and a pick; a shape in progress stays the workspace's.
  useEffect(() => {
    setBoxDrag(null);
    setHover(null);
    setPicked(null);
    setTrail(null);
    trace.current = null;
    redrawing.current.dropRedraw();
  }, [toolKey]);

  /** A handle reached from the keyboard picks it (a click's focus does not: the click does). */
  const focusPick = (item: Visible, target: HandleRef) => (event: React.FocusEvent<SVGElement>) => {
    if (!keyboardFocus(event.currentTarget)) return;
    const now = current.current.pick;
    if (now?.key === item.shape.key && now.handle === target) return;
    setPicked({ key: item.shape.key, handle: target });
  };
  /** The props of a handle as a focusable button named `label`. */
  const handleProps = (item: Visible, target: HandleRef, label: string, on: boolean) => ({
    tabIndex: 0,
    role: "button" as const,
    "aria-label": label,
    "aria-pressed": on,
    "data-handle": target,
    onFocus: focusPick(item, target),
  });

  /** Starts dragging a shape, or one of its handles; with a handle picked, puts it here. */
  const press = (item: Visible, target: HandleRef | undefined) => (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    releaseFocus(event.target as Node);
    const world = worldAt(event);
    const onPicked =
      pick !== null &&
      pick.key === item.shape.key &&
      (target === pick.handle || (target === undefined && item.view.geometry === "Point"));
    if (pick && !onPicked) {
      putPicked(world);
      return;
    }
    const wasSelected = layer.selected === item.shape.key;
    layer.select(item.shape.key);
    if (!item.shape.editable) return;
    // With a tool armed, a press on another shape only selects it (`switches`).
    if (current.current.armed && target === undefined) return;
    (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
    setDrag({
      key: item.shape.key,
      view: item.view,
      handle: target,
      from: world,
      to: world,
      start: canvasPoint(event),
      moved: false,
      wasSelected,
    });
  };
  const dragMove = (event: React.PointerEvent) => {
    if (!drag) return;
    const point = canvasPoint(event);
    const moved =
      drag.moved || Math.hypot(point[0] - drag.start[0], point[1] - drag.start[1]) >= DRAG_PX;
    setDrag({ ...drag, to: worldAt(event), moved });
  };
  const dragEnd = () => {
    if (!drag) return;
    setDrag(null);
    if (drag.moved) {
      setPicked(null);
      const selector = dragged(drag);
      const shape = visible.find((item) => item.shape.key === drag.key)?.shape;
      if (shape) changeShape(shape, selector);
      else if (selector) layer.change(drag.key, selector);
      return;
    }
    // A click on a handle (or on a selected point) picks it; on the picked one, drops it.
    const target =
      drag.handle ?? (drag.view.geometry === "Point" && drag.wasSelected ? "centre" : undefined);
    if (target === undefined) return;
    setPicked((now) =>
      now?.key === drag.key && now.handle === target ? null : { key: drag.key, handle: target },
    );
  };
  // A move or reshape in progress is kept when the page is hidden or goes away.
  const ending = useRef(dragEnd);
  ending.current = dragEnd;
  useEffect(() => {
    const end = () => ending.current();
    const hidden = () => {
      if (document.visibilityState === "hidden") end();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", end);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", end);
    };
  }, []);

  const testing = globalThis.__yggViewers !== undefined;
  /** A shape in progress as drawn: a box's outline, a polygon's path and vertices. */
  const previewOf = (shape: Draft, color: string, kind?: ShapeKind): ReactNode => {
    if (shape.kind === "box") {
      if (!plane) return null;
      if (kind === "line" || kind === "bidirectional") {
        return (
          <polyline
            points={points([shape.from, shape.to])}
            fill="none"
            stroke={color}
            strokeDasharray="4 3"
          />
        );
      }
      const corners = boxCorners(shape.from, shape.to, plane);
      if (kind === "ellipse") {
        const [x0, y0] = toCanvas(shape.from);
        const [x1, y1] = toCanvas(shape.to);
        return (
          <ellipse
            cx={(x0 + x1) / 2}
            cy={(y0 + y1) / 2}
            rx={Math.abs(x1 - x0) / 2}
            ry={Math.abs(y1 - y0) / 2}
            fill="none"
            stroke={color}
            strokeDasharray="4 3"
          />
        );
      }
      return <polygon points={points(corners)} fill="none" stroke={color} strokeDasharray="4 3" />;
    }
    const trail = shape.kind === "polygon" ? shape.trail : undefined;
    const path = trail
      ? [...shape.vertices, ...trail]
      : shape.hover
        ? [...shape.vertices, shape.hover]
        : shape.vertices;
    // Corners show as dots; a traced stretch only at its ends, or the trace would be a string of
    // beads.
    const traced = shape.kind === "polygon" ? (shape.traced ?? []) : [];
    const inside = (i: number) => traced.some(([from, to]) => i > from && i < to - 1);
    return (
      <>
        <polyline
          points={points(path)}
          fill="none"
          stroke={color}
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
        {shape.vertices.map((vertex, i) => {
          if (inside(i)) return null;
          const [x, y] = toCanvas(vertex);
          return <circle key={i} cx={x} cy={y} r={3} fill={color} />;
        })}
      </>
    );
  };
  // Shapes in progress here: the armed task's with the pointer, the others as they were left.
  const sketches = plane
    ? layer.sketches.filter((sketch) => sketchShown(sketch, plane, seriesId, image))
    : [];
  const preview: ReactNode = (
    <>
      {redraw && (
        <g
          data-guide="shape-redraw"
          data-magnetic={redraw.magnetic || undefined}
          data-points={redraw.path.map((point) => toCanvas(point).join(",")).join(" ")}
        >
          {redraw.magnetic && (
            // Where the hand went, faintly; the stroke is where it snapped.
            <polyline
              points={points(redraw.raw)}
              fill="none"
              stroke="white"
              strokeOpacity={0.6}
              strokeWidth={1}
              strokeDasharray="4 3"
            />
          )}
          <polyline
            points={points(redraw.path)}
            fill="none"
            stroke={layer.tool?.color ?? "#ffffff"}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {redraw.anchors.map((anchor, i) => {
            const [x, y] = toCanvas(anchor);
            return <circle key={i} cx={x} cy={y} r={2.5} fill={layer.tool?.color ?? "#ffffff"} />;
          })}
        </g>
      )}
      {(boxDrag || (trail && !(active && sketches.includes(active)))) &&
        previewOf(draft as Draft, layer.tool?.color ?? "#ffffff", layer.tool?.kind)}
      {sketches.map((sketch) => {
        const own = sketch === active && !boxDrag;
        const shape: Draft =
          own && draft
            ? draft
            : sketch.geometry === "Box"
              ? {
                  kind: "box",
                  from: vec(sketch.points[0] ?? [0, 0, 0]),
                  to: vec(sketch.points[0] ?? [0, 0, 0]),
                  pending: true,
                }
              : sketch.geometry === "Line"
                ? { kind: "line", vertices: sketch.points.map(vec) }
                : {
                    kind: "polygon",
                    vertices: sketch.points.map(vec),
                    ...(sketch.traced && { traced: sketch.traced }),
                  };
        return (
          <g
            key={sketch.key}
            data-guide="shape-sketch"
            data-task={sketch.taskId}
            data-hole={sketch.hole}
            data-points={sketch.points.map((point) => toCanvas(vec(point)).join(",")).join(" ")}
            opacity={own ? 1 : 0.7}
          >
            <title>{sketch.label}</title>
            {previewOf(shape, sketch.color, own ? layer.tool?.kind : undefined)}
            {sketch.geometry === "Box" && (
              <circle
                cx={toCanvas(vec(sketch.points[0] ?? [0, 0, 0]))[0]}
                cy={toCanvas(vec(sketch.points[0] ?? [0, 0, 0]))[1]}
                r={3}
                fill={sketch.color}
              />
            )}
          </g>
        );
      })}
    </>
  );

  // The selected shape's handles are focusable: its group is named, every other drawing hidden.
  const focusableKey = visible.find(
    ({ shape }) => layer.selected === shape.key && shape.editable && !otherTool,
  )?.shape.key;
  return (
    <>
      {visible.length > 0 && (
        <p className="sr-only" data-guide="shapes-on-view">
          {intl.formatMessage(onView, {
            count: visible.length,
            names: intl.formatList(visible.map(({ shape }) => shape.label)),
          })}
        </p>
      )}
      <svg
        ref={overlay}
        aria-hidden={focusableKey === undefined || undefined}
        role={focusableKey === undefined ? undefined : "group"}
        aria-label={focusableKey === undefined ? undefined : intl.formatMessage(messages.group)}
        className="pointer-events-none absolute inset-0 size-full overflow-visible"
        data-guide="shape-overlay"
        data-view={view.name}
        onPointerMove={dragMove}
        onPointerUp={dragEnd}
        // A cancelled pointer (a stylus lifted out of range, a system gesture) keeps the edit.
        onPointerCancel={dragEnd}
      >
        {area?.shown && areaOutlines.length > 0 && <AreaShade outlines={areaOutlines} />}
        {visible.map((item) => {
          const { shape } = item;
          const selected = layer.selected === shape.key;
          // With a tool armed, presses draw; only the selected shape's handles stay live. The
          // polygon tool with nothing in progress also selects another shape on a click
          // (`switches`): selecting an outline arms it, so going from one to the next stays a click.
          const live = shape.editable && !otherTool && (!armed || (switches && !selected));
          // Under a tool, a press only selects: no move cursor.
          const cursor = armed ? "pointer" : "move";
          const width = selected ? 2.5 : 1.5;
          const dash = shape.interpolated ? "2 3" : shape.own ? undefined : "5 3";
          const ring = item.view.rings[0] ?? [];
          const handles =
            selected && shape.editable && !otherTool && item.view.geometry !== "Point";
          const pickedHere = pick?.key === shape.key ? pick.handle : undefined;
          const [cx, cy] = toCanvas(item.view.centre);
          const focusable = focusableKey === shape.key;
          return (
            <g
              key={shape.key}
              aria-hidden={!focusable || undefined}
              role={focusable ? "group" : undefined}
              aria-label={focusable ? shape.label : undefined}
              data-guide="shape"
              data-key={shape.key}
              data-task={shape.taskId}
              data-geometry={item.view.geometry}
              data-kind={shape.kind}
              data-measurements={
                testing && shape.measurements ? JSON.stringify(shape.measurements) : undefined
              }
              data-label={shape.label}
              data-selected={selected || undefined}
              data-pending={shape.pending || undefined}
              data-proposal={shape.proposal || undefined}
              data-interpolated={shape.interpolated || undefined}
              data-picked={pickedHere}
              data-rings={item.view.rings.length}
              data-points={item.view.handles.map((p) => toCanvas(p).join(",")).join(" ")}
              data-centre={`${cx},${cy}`}
              data-selector={testing ? JSON.stringify(shape.selector) : undefined}
            >
              <title>{shape.label}</title>
              {shape.marker ? (
                <ShapeMarker
                  geometry={item.view.geometry}
                  rings={item.view.rings.map((r) => r.map(toCanvas))}
                  open={item.view.open === true}
                  color={shape.color}
                  current={shape.marker === "current"}
                />
              ) : item.view.open ? (
                <>
                  <path
                    // A wide transparent stroke takes the presses a thin line would miss.
                    d={item.view.rings.map((r) => `M${points(r).replaceAll(" ", "L")}`).join("")}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={12}
                    style={{ pointerEvents: live ? "stroke" : "none", cursor }}
                    onPointerDown={press(item, undefined)}
                  />
                  <path
                    d={item.view.rings.map((r) => `M${points(r).replaceAll(" ", "L")}`).join("")}
                    fill="none"
                    stroke={shape.color}
                    strokeWidth={width}
                    strokeDasharray={dash}
                    style={{ pointerEvents: "none" }}
                  />
                  {item.view.handles.map((point, i) => {
                    const [x, y] = toCanvas(point);
                    return <circle key={i} cx={x} cy={y} r={2.5} fill={shape.color} />;
                  })}
                </>
              ) : item.view.geometry === "Point" ? (
                <circle
                  cx={toCanvas(ring[0] ?? [0, 0, 0])[0]}
                  cy={toCanvas(ring[0] ?? [0, 0, 0])[1]}
                  r={selected ? 6 : 5}
                  fill={shape.color}
                  fillOpacity={pickedHere !== undefined ? 0.9 : 0.45}
                  stroke={pickedHere !== undefined ? "white" : shape.color}
                  strokeWidth={width}
                  strokeDasharray={dash}
                  style={{ pointerEvents: live ? "visiblePainted" : "none", cursor }}
                  onPointerDown={press(item, undefined)}
                  {...(focusable &&
                    handleProps(item, "centre", shape.label, pickedHere !== undefined))}
                />
              ) : (
                <>
                  {shape.outline && (
                    // Dark under the line, which has one colour for every picture.
                    <path
                      d={item.view.rings.map((r) => `M${points(r).replaceAll(" ", "L")}Z`).join("")}
                      fill="none"
                      stroke="#000000"
                      strokeOpacity={0.7}
                      strokeWidth={width + 2}
                      style={{ pointerEvents: "none" }}
                    />
                  )}
                  <path
                    // Every ring in one path, filled even-odd: holes show (and take no presses).
                    d={item.view.rings.map((r) => `M${points(r).replaceAll(" ", "L")}Z`).join("")}
                    fillRule="evenodd"
                    fill={shape.color}
                    fillOpacity={shape.outline ? 0 : selected ? 0.18 : 0.08}
                    stroke={shape.color}
                    strokeWidth={width}
                    strokeDasharray={dash}
                    style={{ pointerEvents: live ? "visiblePainted" : "none", cursor }}
                    onPointerDown={press(item, undefined)}
                  />
                </>
              )}
              {shape.caption && !item.view.open && item.view.geometry !== "Point" && (
                <LabelOnShape
                  ring={(item.view.rings[0] ?? []).map(toCanvas)}
                  text={shape.caption}
                  {...(handles && { clear: [cx, cy] as const })}
                />
              )}
              {shape.pending && <PendingMark at={item.view.rings.flat().map(toCanvas)} />}
              {/* Measurements are the measuring tools' captions; a region's area and statistics
                  would only cover the image (its task's statistics count them). */}
              {!shape.marker && MEASURING.has(kindOf(shape)) && (
                <Caption
                  at={
                    item.view.handles.length > 0
                      ? item.view.handles.map(toCanvas)
                      : item.view.rings.flat().map(toCanvas)
                  }
                  text={measurementText(
                    intl,
                    kindOf(shape),
                    drag?.key === shape.key && drag.moved
                      ? measured(
                          item.view === drag.view
                            ? (dragged(drag) ?? shape.selector)
                            : shape.selector,
                          kindOf(shape),
                          shape.target,
                          false,
                        )
                      : shape.measurements,
                  )}
                />
              )}
              {handles &&
                item.view.handles.map((point, i) => {
                  const [x, y] = toCanvas(point);
                  const on = pickedHere === i;
                  return (
                    <rect
                      key={i}
                      x={x - (on ? 5 : 4)}
                      y={y - (on ? 5 : 4)}
                      width={on ? 10 : 8}
                      height={on ? 10 : 8}
                      fill={on ? shape.color : "white"}
                      stroke={on ? "white" : shape.color}
                      strokeWidth={1.5}
                      data-guide="shape-handle"
                      data-picked={on || undefined}
                      {...handleProps(
                        item,
                        i,
                        intl.formatMessage(handlePoint, {
                          number: i + 1,
                          shape: shape.label,
                        }),
                        on,
                      )}
                      style={{ pointerEvents: "visiblePainted", cursor: "crosshair" }}
                      onPointerDown={press(item, i)}
                    />
                  );
                })}
              {handles && (
                <rect
                  // The centre handle: a diamond that moves the whole shape.
                  x={cx - 4.5}
                  y={cy - 4.5}
                  width={9}
                  height={9}
                  transform={`rotate(45 ${cx} ${cy})`}
                  fill={pickedHere === "centre" ? shape.color : "white"}
                  stroke={pickedHere === "centre" ? "white" : shape.color}
                  strokeWidth={1.5}
                  data-guide="shape-centre"
                  data-picked={pickedHere === "centre" || undefined}
                  {...handleProps(
                    item,
                    "centre",
                    intl.formatMessage(handleCentre, { shape: shape.label }),
                    pickedHere === "centre",
                  )}
                  style={{ pointerEvents: "visiblePainted", cursor: "move" }}
                  onPointerDown={press(item, "centre")}
                />
              )}
            </g>
          );
        })}
        <g aria-hidden>{preview}</g>
      </svg>
      {drawing && !drawing.ok && (
        <Note guide="shape-cannot-draw">{intl.formatMessage(messages[drawing.reason])}</Note>
      )}
      {editRefused && (
        <Note guide="shape-edit-refused" reason={editRefused.reason}>
          {intl.formatMessage(messages[editRefused.reason])}
        </Note>
      )}
      {armed && closeRefused && (
        <Note guide="shape-close-refused" reason={closeRefused.reason}>
          {intl.formatMessage(messages[closeRefused.reason])}
        </Note>
      )}
    </>
  );
}

/** A line over the image, at its top: why the reader cannot draw, or what was not used. */
export function Note({
  guide,
  reason,
  children,
}: {
  guide: string;
  reason?: string;
  children: ReactNode;
}) {
  return (
    <p
      role="status"
      className="pointer-events-none absolute inset-x-0 top-8 px-3 text-center text-xs text-white/85 [text-shadow:0_0_2px_black]"
      data-guide={guide}
      data-reason={reason}
    >
      {children}
    </p>
  );
}

/** Whether `element` took the focus from the keyboard (a click's focus is not "visible"). */
function keyboardFocus(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    // An engine without the selector (jsdom): the focus counts.
    return true;
  }
}

/**
 * A marker (`Shape.marker`, an agent replay's prompt), bold enough to read on a recording: a
 * point is a filled dot of 13 px in a white ring and a dark one; a line (or a box's outline) is
 * 3 px wide in a dark outline. The current one is opaque, recent ones dimmed. It takes no presses.
 */
export function ShapeMarker({
  geometry,
  rings,
  open,
  color,
  current,
}: {
  geometry: string;
  rings: readonly (readonly [number, number])[][];
  open: boolean;
  color: string;
  current: boolean;
}) {
  const opacity = current ? 1 : 0.45;
  if (geometry === "Point") {
    const [x, y] = rings[0]?.[0] ?? [0, 0];
    return (
      <g opacity={opacity} style={{ pointerEvents: "none" }} data-guide="shape-marker">
        <circle
          cx={x}
          cy={y}
          r={8.5}
          fill="none"
          stroke="#000000"
          strokeOpacity={0.7}
          strokeWidth={2}
        />
        <circle cx={x} cy={y} r={6.5} fill={color} stroke="#ffffff" strokeWidth={2} />
      </g>
    );
  }
  const d = rings
    .map((r) => `M${r.map(([x, y]) => `${x} ${y}`).join("L")}${open ? "" : "Z"}`)
    .join("");
  return (
    <g opacity={opacity} style={{ pointerEvents: "none" }} data-guide="shape-marker">
      <path
        d={d}
        fill="none"
        stroke="#000000"
        strokeOpacity={0.7}
        strokeWidth={5.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d={d}
        fill="none"
        stroke={color}
        strokeWidth={3}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </g>
  );
}

/** A shape's measurements, written right of its rightmost point. */
/** The kinds whose caption on the image is their measurement: lengths, angles, a probe's value. */
const MEASURING: ReadonlySet<string> = new Set([
  "line",
  "polyline",
  "angle",
  "cobb",
  "bidirectional",
  "probe",
]);

function Caption({ at, text }: { at: readonly [number, number][]; text: string }) {
  if (text === "" || at.length === 0) return null;
  const right = at.reduce((best, point) => (point[0] > best[0] ? point : best));
  return (
    <text
      x={right[0] + 8}
      y={right[1] - 6}
      fill="white"
      stroke="black"
      strokeWidth={3}
      paintOrder="stroke"
      fontSize={12}
      data-guide="shape-measurement"
      style={{ pointerEvents: "none" }}
    >
      {text}
    </text>
  );
}

/** How far a handle reaches from its middle, with some air, in screen pixels. */
const HANDLE_REACH = 9;

/** The smallest and largest size of a label drawn on a shape, in screen pixels. */
const LABEL_SIZE = { min: 9, max: 14 } as const;

/**
 * A shape's label at its centre (`labelPoint`: the centroid, else the bounding box's centre),
 * white with a dark halo so that it reads on photographs and grey images alike. Its size follows
 * the shape on screen within `LABEL_SIZE`, so zooming out leaves small shapes legible and zooming
 * in does not blow the text up; it takes no presses. The selected shape's move handle keeps its
 * place (`clear`): the label goes below it, or, in a shape without that room, below the shape.
 */
function LabelOnShape({
  ring,
  text,
  clear,
}: {
  ring: readonly [number, number][];
  text: string;
  /** Where the shape's move handle is drawn, if it is. */
  clear?: readonly [number, number];
}) {
  if (ring.length === 0) return null;
  const [x, centre] = labelPoint(ring);
  const xs = ring.map((p) => p[0]);
  const ys = ring.map((p) => p[1]);
  const side = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const size = Math.min(LABEL_SIZE.max, Math.max(LABEL_SIZE.min, side * 0.4));
  // How far apart the label's middle and a handle's must be, not to touch.
  const apart = HANDLE_REACH + size * 0.6;
  let y = centre;
  if (clear && Math.abs(centre - clear[1]) < apart) {
    const bottom = Math.max(...ys);
    y = clear[1] + apart;
    if (y + apart > bottom) y = bottom + apart;
  }
  return (
    <text
      x={x}
      y={y}
      textAnchor="middle"
      dominantBaseline="central"
      fill="white"
      stroke="rgb(0 0 0 / 0.85)"
      strokeWidth={3}
      strokeLinejoin="round"
      paintOrder="stroke"
      fontSize={size}
      fontWeight={600}
      data-guide="shape-label"
      style={{ pointerEvents: "none", userSelect: "none" }}
    >
      {text}
    </text>
  );
}

/**
 * The mark of a shape still missing required region-level answers: a small warning dot above its
 * topmost point (the task panel's shape list says the same in words).
 */
function PendingMark({ at }: { at: readonly [number, number][] }) {
  const top = at.reduce<[number, number] | undefined>(
    (best, point) => (!best || point[1] < best[1] ? point : best),
    undefined,
  );
  if (!top) return null;
  return (
    <circle
      cx={top[0]}
      cy={top[1] - 10}
      r={4}
      fill="var(--color-warn, #ffb224)"
      stroke="black"
      strokeWidth={1}
      data-guide="shape-pending"
      style={{ pointerEvents: "none" }}
    />
  );
}

/** Whether a polygon's ring keeps enough vertices without vertex `index` (over every ring). */
function spare({ geometry, rings }: ViewShape, index: number): boolean {
  let start = 0;
  const ring = rings.find((points) => {
    start += points.length;
    return index < start;
  });
  return geometry === "Polygon" && ring !== undefined && ring.length > 3;
}

/**
 * The selector a drag in progress would save; undefined when it would make an outline cross
 * itself.
 */
function dragged(drag: Drag): Selector | undefined {
  if (!drag.moved) return undefined;
  return drag.handle === undefined || drag.handle === "centre"
    ? drag.view.translate(drag.from, drag.to)
    : drag.view.moveHandle(drag.handle, drag.to);
}

/** The corners of the screen-aligned rectangle from `a` to `b` on a plane. */
function boxCorners(a: Vec3, b: Vec3, plane: ViewPlane): Vec3[] {
  const d = sub(b, a);
  const along = (axis: Vec3) => scaled(axis, d[0] * axis[0] + d[1] * axis[1] + d[2] * axis[2]);
  return [a, add(a, along(plane.right)), b, add(a, along(plane.up))];
}

/**
 * The drawing keys of one viewer, while it is the open series' viewer and holds the keys: Enter
 * closes an outline or places the armed shape at the view's centre (else it goes on), Escape
 * cancels, drops the picked handle, puts the tool down or deselects, Delete removes the picked
 * vertex or the selected shape, Backspace an outline's last corner or the whole stretch its last
 * trace added (or as Delete). While the selected shape is on screen
 * with no tool armed, the arrow keys move it or its picked handle (Shift: ten pixels), and `.` and
 * `,` pick its handles in turn; the viewer's own arrow keys step slices otherwise.
 */
export function ShapeKeys({
  seriesId,
  drafts,
  enabled,
}: {
  seriesId: string;
  drafts: Drafts;
  enabled: boolean;
}) {
  const intl = useIntl();
  const layer = useShapeLayer();
  const editing = useShapeEditing(drafts);
  const on = enabled && layer !== null && layer.series === seriesId;
  const group = intl.formatMessage(messages.group);
  /** Removes the picked vertex or the selected shape; false when there is neither. */
  const removeSelected = (): boolean => {
    if (drafts.picker()?.removePicked()) return true;
    const selected = layer?.shapes.find(({ key }) => key === layer.selected);
    if (!selected?.editable || !layer) return false;
    layer.remove(selected.key);
    return true;
  };
  const shortcut = (id: string, keys: string, label: string, run: () => unknown) =>
    on ? { id: `shapes.${id}`, keys, label, group, run } : null;
  useShortcut(
    shortcut("finish", "enter", intl.formatMessage(messages.finish), () => {
      const active = drafts.active();
      if (active) active.finish();
      // Nothing to finish or place: Enter goes on (it accepts a smart segment result).
      else if (!drafts.place()) return false;
    }),
  );
  useShortcut(
    shortcut("cancel", "escape", intl.formatMessage(messages.cancel), () => {
      const active = drafts.active();
      const picker = drafts.picker();
      if (active) active.cancel();
      else if (picker) picker.release();
      else if (layer?.tool) layer.disarm();
      else if (layer && layer.selected !== null) layer.select(null);
      // Nothing to cancel: Escape goes on (it leaves annotation mode).
      else return false;
    }),
  );
  useShortcut(shortcut("delete", "delete", intl.formatMessage(messages.delete), removeSelected));
  useShortcut(
    shortcut("back", "backspace", intl.formatMessage(messages.back), () => {
      const active = drafts.active();
      if (active) active.back();
      // Nothing to take back or remove: Backspace goes on (it undoes a smart segment prompt).
      else return removeSelected();
    }),
  );
  const move = (id: string, keys: string, label: keyof typeof messages, dx: number, dy: number) =>
    editing
      ? shortcut(id, keys, intl.formatMessage(messages[label]), () =>
          drafts.editor()?.nudge(dx, dy),
        )
      : null;
  useShortcut(move("left", "arrowleft", "left", -1, 0));
  useShortcut(move("right", "arrowright", "right", 1, 0));
  useShortcut(move("up", "arrowup", "up", 0, -1));
  useShortcut(move("down", "arrowdown", "down", 0, 1));
  useShortcut(move("left-far", "shift+arrowleft", "leftFar", -10, 0));
  useShortcut(move("right-far", "shift+arrowright", "rightFar", 10, 0));
  useShortcut(move("up-far", "shift+arrowup", "upFar", 0, -10));
  useShortcut(move("down-far", "shift+arrowdown", "downFar", 0, 10));
  useShortcut(
    editing
      ? shortcut("next-handle", ".", intl.formatMessage(messages.nextHandle), () =>
          drafts.editor()?.cycle(1),
        )
      : null,
  );
  useShortcut(
    editing
      ? shortcut("previous-handle", ",", intl.formatMessage(messages.previousHandle), () =>
          drafts.editor()?.cycle(-1),
        )
      : null,
  );
  return null;
}
