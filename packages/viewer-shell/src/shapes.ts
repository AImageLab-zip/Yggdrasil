/**
 * Shapes in viewers (spec §6, §12): the host's geometry annotations, which viewers draw over their
 * images and let the reader draw, edit and delete. The host (the workspace) owns the annotations,
 * their autosave and undo; a viewer only converts between the screen and selectors, so the shell
 * stays free of rendering libraries and of the API.
 */
import type { GeometryType, ShapeKind } from "@yggdrasil/plugin-api";
import type { DisplayTransform, Measurements, Selector, Target } from "@yggdrasil/specs";
import { createContext, useContext } from "react";
import type { AnnotationArea } from "./area.ts";
import type { ViewSlices } from "./slices.ts";

/** One shape to draw: a geometry annotation, or one the reader is drawing. */
export interface Shape {
  /** Stable while the shape is on screen. */
  readonly key: string;
  /** The task the shape answers. */
  readonly taskId: string;
  /** What it lies on: the series, or one of its assets. */
  readonly target: Target;
  /** Where: a selector with `geometry` (`specs/annotation/selectors-v1`). */
  readonly selector: Selector;
  /** Its label's colour (`#RRGGBB`) and name. */
  readonly color: string;
  readonly label: string;
  /** The reader may move, reshape and delete it. */
  readonly editable: boolean;
  /** The reader's own, as opposed to another reader's. */
  readonly own: boolean;
  /** It still needs answers to required region-level tasks: viewers mark it. */
  readonly pending?: boolean;
  /** A processor's proposal (dashed, read-only), which the reader may take over. */
  readonly proposal?: boolean;
  /** Drawn as a line alone, dark-edged: what it holds shows as it is (a covered part, black). */
  readonly outline?: boolean;
  /**
   * A tracked object between two keyframes on a video (dotted): moving or reshaping it, where
   * it is `editable`, makes a keyframe there (`ShapeLayer.change` with its key).
   */
  readonly interpolated?: boolean;
  /** How it is edited and measured; its geometry's default kind when absent. */
  readonly kind?: ShapeKind;
  /** What was measured on it, as its body keeps it. */
  readonly measurements?: Measurements;
  /**
   * Text drawn at the shape's centre (its label, as the host shortens it), for tasks whose labels
   * show on the shapes (`labelsOnShapes`); none when they do not.
   */
  readonly caption?: string;
  /**
   * A marker of something shown, not an annotation (an agent replay's prompts): drawn bold to
   * read on a recording, a point as a filled dot in a contrasting ring, a line thick in a dark
   * outline; `recent` ones dimmed beside the `current` one. Never pressed or edited.
   */
  readonly marker?: "current" | "recent";
}

/**
 * A shape the reader is drawing and has not finished (a polygon's vertices, a box's first corner),
 * held by the host so that it survives tool and label changes, other items, reloads and the keys
 * locking. Points are the viewer's world coordinates.
 */
export interface ShapeSketch {
  readonly key: string;
  readonly taskId: string;
  readonly target: Target;
  /**
   * `Box`: the first point of a two-point gesture (a box's corner, a line's or an ellipse's
   * start); `Polygon`: an outline's vertices (a polygon's, a hole's); `Line`: an open line's points
   * (a polyline, an angle, a Cobb angle).
   */
  readonly geometry: SketchGeometry;
  readonly points: readonly (readonly [number, number, number])[];
  /**
   * `Polygon`: the stretches of `points` a trace added (a drag of the outline tool), each as the
   * index of its first point and the index after its last, in order; the other points are
   * corners. Backspace takes a stretch back whole.
   */
  readonly traced?: readonly TracedStretch[];
  readonly color: string;
  readonly label: string;
  /** A hole being cut into this polygon (its shape key), rather than a new shape. */
  readonly hole?: string;
}

/** A stretch of a shape in progress's points: the index of its first and the index after its last. */
export type TracedStretch = readonly [number, number];

/**
 * The traced stretches of a kept shape in progress that still fit its `count` points, in order
 * and apart: a device draft written by an older version has none, and one cut short keeps what
 * it can.
 */
export function tracedWithin(traced: unknown, count: number): TracedStretch[] {
  if (!Array.isArray(traced)) return [];
  const out: TracedStretch[] = [];
  let end = 0;
  for (const stretch of traced) {
    if (!Array.isArray(stretch) || stretch.length !== 2) continue;
    const [from, to] = stretch as unknown[];
    if (typeof from !== "number" || typeof to !== "number") continue;
    if (!Number.isInteger(from) || !Number.isInteger(to)) continue;
    if (from < end || to <= from || to > count) continue;
    out.push([from, to]);
    end = to;
  }
  return out;
}

export type SketchGeometry = "Box" | "Polygon" | "Line";

/** The drawing tool the reader armed: a task and one of its labels. */
export interface DrawingTool {
  readonly taskId: string;
  readonly geometry: GeometryType;
  /** The gesture and measurements of the task's type. */
  readonly kind: ShapeKind;
  /** Whether new shapes go on the series (`series`) or the image drawn on (`asset`). */
  readonly level: "series" | "asset";
  readonly labelId: string;
  readonly color: string;
  readonly label: string;
  /**
   * Set when the tool cuts a hole into this polygon (its shape key): the reader draws an inner
   * ring with the polygon gestures, and the viewer hands the polygon with its new hole to `cut`.
   */
  readonly hole?: string;
  /**
   * The task's annotation frame rate on videos: shapes go only on its annotated frames.
   */
  readonly frameRate?: number;
}

/**
 * The views that can place the armed shape without a pointer (at their centre: the keyboard's
 * way to draw, WCAG 2.1.1 and 2.5.7). Viewers join; the task panel's Place button asks them in turn.
 */
export class ShapePlacers {
  private readonly placers: (() => boolean)[] = [];

  join(place: () => boolean): () => void {
    this.placers.push(place);
    return () => {
      const index = this.placers.indexOf(place);
      if (index >= 0) this.placers.splice(index, 1);
    };
  }

  /** Places the armed shape in the first view that can; false when none could. */
  place(): boolean {
    return this.placers.some((place) => place());
  }
}

/**
 * The views that can move to show a shape (a proposal shown from the task panel): each
 * view joins with a function that brings the selector's slice on screen, true when it did.
 */
export class ShapeRevealers {
  private readonly revealers: ((selector: Selector) => boolean)[] = [];

  join(reveal: (selector: Selector) => boolean): () => void {
    this.revealers.push(reveal);
    return () => {
      const index = this.revealers.indexOf(reveal);
      if (index >= 0) this.revealers.splice(index, 1);
    };
  }

  /** Every view that can moves to show `selector`; false when none could. */
  reveal(selector: Selector): boolean {
    let any = false;
    for (const reveal of this.revealers) any = reveal(selector) || any;
    return any;
  }
}

/**
 * The region brush of a mesh region task: its size along the task panel's slider, from 0 (the
 * smallest) to 1 (the largest), and whether it erases. The panel sets it, the viewer paints with
 * it.
 */
export interface RegionBrush {
  readonly size: number;
  readonly erase: boolean;
}

/** The brush's radius as a part of the mesh's diagonal: smallest and largest. */
const REGION_BRUSH = { min: 0.002, max: 0.25 } as const;

/** Where the slider starts: a radius of 2.5% of the mesh's diagonal. */
export const REGION_BRUSH_SIZE =
  Math.log(0.025 / REGION_BRUSH.min) / Math.log(REGION_BRUSH.max / REGION_BRUSH.min);

/** The brush's radius on a mesh of diagonal `diagonal`: the slider is logarithmic, small to big. */
export function regionBrushRadius(size: number, diagonal: number): number {
  const at = Math.min(1, Math.max(0, size));
  return diagonal * REGION_BRUSH.min * (REGION_BRUSH.max / REGION_BRUSH.min) ** at;
}

/** What a viewer reports when the reader draws or edits. */
export interface ShapeLayer {
  /** The shapes of the series on screen and their assets; viewers keep those they show. */
  readonly shapes: readonly Shape[];
  /** The armed tool; null when the primary button belongs to the viewer's own tools. */
  readonly tool: DrawingTool | null;
  /** The series shapes may be drawn on (the open series); other viewers only show shapes. */
  readonly series: string | null;
  readonly selected: string | null;
  select(key: string | null): void;
  /** Shapes in progress of the reader's, on any series (viewers keep those they show). */
  readonly sketches: readonly ShapeSketch[];
  /**
   * The reader started, extended or cut back the shape in progress of the armed tool's task on
   * `target`, or cancelled it (`null`); `traced` says which of a polygon's points were traced.
   */
  sketch(
    target: Target,
    geometry: ShapeSketch["geometry"],
    points: readonly (readonly [number, number, number])[] | null,
    traced?: readonly TracedStretch[],
  ): void;
  /**
   * The reader drew a shape with the armed tool (finishing its shape in progress, if any), and
   * what the viewer measured on it.
   */
  add(target: Target, selector: Selector, measurements?: Measurements): void;
  /**
   * The reader finished moving or reshaping a shape (measured again). `how` is `"nudge"` for an
   * arrow key's step: steps following each other are one undo entry.
   */
  change(key: string, selector: Selector, measurements?: Measurements, how?: "nudge"): void;
  /** The reader cut a hole into polygon `key` with the hole tool: `selector` has the new ring. */
  cut(key: string, selector: Selector): void;
  remove(key: string): void;
  /** Gives the primary button back to the viewer's tools. */
  disarm(): void;
  /**
   * Whether a stroke redrawing a stretch of the selected polygon with the polygon tool follows the
   * image's strongest nearby edge (a live wire, like a magnetic lasso), where the viewer can; the
   * reader's choice, on when absent.
   */
  readonly magnetic?: boolean;
  /** The region brush's size and mode, if the host offers one (mesh region tasks). */
  readonly brush?: RegionBrush;
  setBrush?(change: Partial<RegionBrush>): void;
  /** Where viewers offer to place the armed shape without a pointer, if the host asks them to. */
  readonly placers?: ShapePlacers;
  /** Where views offer to move to a shape's slice, if the host asks them to. */
  readonly revealers?: ShapeRevealers;
  /** The area to annotate of the task on screen, if it has one (`area.ts`). */
  readonly area?: AnnotationArea;
  /** Where views report the slice they show, if the host follows it (`slices.ts`). */
  readonly slices?: ViewSlices;
  /** The image the host wants shown (an asset of the open series), if any. */
  readonly image?: string;
  /** The viewer of the open series shows another image (asset ID). */
  onImage?(seriesId: string, assetId: string): void;
  /**
   * A picture's known-length calibration: millimetres per pixel of frame `frame` of
   * asset `assetId`, if it has one. Measurements on pictures without one stay in pixels.
   */
  calibration?(assetId: string, frame: number): number | undefined;
  /**
   * Sets (`length` in millimetres of the pixel line `line`) or removes (`null`) an image's
   * calibration; absent when the reader may not (it changes every reader's measurements).
   */
  calibrate?(
    seriesId: string,
    assetId: string,
    frame: number,
    line: readonly (readonly [number, number])[],
    length: number | null,
  ): Promise<void>;
  /**
   * A picture's display transform: crop, mirror and rotation of frame `frame` of asset
   * `assetId`, which viewers apply to the camera. Shapes stay in the stored image's coordinates.
   */
  transform?(assetId: string, frame: number): PictureTransform | undefined;
  /**
   * Sets (or removes, `null`) an image's display transform; absent when the reader may not (it
   * changes what every reader sees).
   */
  setTransform?(
    seriesId: string,
    assetId: string,
    frame: number,
    transform: PictureTransform | null,
  ): Promise<void>;
}

/** What a picture's display transform holds besides the image it belongs to. */
export type PictureTransform = Omit<DisplayTransform, "asset" | "frame">;

export const ShapeLayerContext = createContext<ShapeLayer | null>(null);

/** The workspace's shapes, or null where nothing provides them (viewers then draw none). */
export function useShapeLayer(): ShapeLayer | null {
  return useContext(ShapeLayerContext);
}

/** The geometry of a selector, if it has one. */
export function geometryOf(selector: Selector): GeometryType | undefined {
  return selector.geometry?.type;
}
