/**
 * Labelmaps over one volume view (spec §6, §12): the workspace's masks drawn on a canvas over the
 * viewport, and the brush; and 2D masks over the image of a stack view, painted the same way. Each
 * canvas pixel shows the voxel of the mask's canonical geometry (`specs/geometry/volume-v1.md`)
 * or the image pixel it falls in, so what is drawn is exactly what is stored. With a segmentation
 * tool armed, the primary button paints a disc of the tool's diameter (millimetres; pixels on an
 * image without a pixel spacing) in the view's plane: the label (only where the image's value lies
 * in the tool's range, when it has one) or background (eraser); grows a region; or fills an
 * outline. Every write keeps to the tool's overlap rule (`ruleOf`): unless it paints over other
 * classes, it changes only empty voxels and those of its label. With a bound being picked, a press reads the image's value instead, and while a tool is
 * armed the value under the pointer goes to the layer. The workspace keeps the masks, saves and
 * undoes each stroke.
 *
 * Our own layer rather than Cornerstone's segmentation tools: those keep their own labelmap
 * volumes, colour tables and a global undo history, while the mask here must be the host's buffer
 * on our geometry, which it serializes, and every stroke an entry of the workspace's undo stack.
 */
import { Enums, type Types } from "@cornerstonejs/core";
import type { VolumeGeometry } from "@yggdrasil/specs";
import {
  BLOCK,
  bounded,
  type CanvasPoint,
  type FillMode,
  type FillShape,
  fillShape,
  growRange,
  growTolerance,
  type ImageValues,
  type IndexBox,
  isFillMode,
  type Labelmap,
  type LabelmapDiff,
  LabelmapEdit,
  type LabelmapLayer,
  regionGrow,
  releaseFocus,
  ruleOf,
  type SegmentationTool,
  type ShownLabelmap,
  SizeObserver,
  useLabelmapLayer,
  type ValueRange,
} from "@yggdrasil/viewer-shell";
import { type RefObject, useEffect, useRef } from "react";
import { defineMessages, useIntl } from "react-intl";
import { add, dot, indexToWorld, norm, scaled, sub, type Vec3, worldToIndex } from "./geometry.ts";
import { Note, type ShapeView, type ViewImage } from "./ShapeOverlay.tsx";
import { exposeLabelmapCanvas } from "./testHooks.ts";
import { StrokePressure, useTouchGuard } from "./touch.ts";

const messages = defineMessages({
  imageOnly: {
    id: "labelmap.imageOnly",
    defaultMessage: "Masks of single images: use the stack layout.",
  },
});

/** Why the armed brush paints nothing on this view. */
function ImageOnly() {
  const intl = useIntl();
  return <Note guide="labelmap-cannot-paint">{intl.formatMessage(messages.imageOnly)}</Note>;
}

/** Others' masks (review, proposals) are drawn this much less opaque than the reader's own. */
const OTHERS = 0.8;

/** The image value at a world position (LPS mm), for value ranges and region growing. */
export type Sampler = (world: Vec3) => number | undefined;

const vec = (p: Types.Point3 | readonly number[]): Vec3 => [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];

/** `#RRGGBB` as a little-endian RGBA word of `ImageData`. */
function rgba(color: string, alpha: number): number {
  const value = Number.parseInt(color.slice(1, 7), 16);
  const [r, g, b] = [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
  return ((alpha << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

/** The alpha (0–255) a mask's fill is drawn with at the layer's opacity. */
export function maskAlpha(opacity: number, own: boolean): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 0));
  return Math.round(255 * clamped * (own ? 1 : OTHERS));
}

/**
 * The RGBA word of each segment's value at mask alpha `alpha` (0–255), times the segment's own
 * opacity (a hidden label's is clear).
 */
function segmentColors(segments: ShownLabelmap["segments"], alpha: number): Map<number, number> {
  const colors = new Map<number, number>();
  for (const { value, color, opacity = 1 } of segments) {
    const share = Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 1));
    colors.set(value, share === 0 ? 0 : rgba(color, Math.round(alpha * share)));
  }
  return colors;
}

/** A mask as one view draws it: where a world position falls in its voxels. */
export interface DrawnMask {
  readonly labelmap: Labelmap;
  readonly segments: ShownLabelmap["segments"];
  readonly own: boolean;
  /** The continuous voxel index `[i, j, k]` of a world position; must be affine. */
  readonly toIndex: (world: Vec3) => Vec3;
}

/**
 * The fill of a `w`×`h` canvas showing `masks`, as little-endian RGBA words: each pixel shows the
 * voxel its centre falls in (`at(x, y)` is the world position of canvas point `[x, y]`), so what
 * is drawn is exactly what is stored. Where a pixel spans more than one voxel (a plane across thin
 * slices, a view zoomed out), it shows the first painted voxel of those it covers: no painted
 * voxel falls between two pixels, so a stroke on one slice shows in every plane through it.
 */
export function maskPixels(
  w: number,
  h: number,
  at: (x: number, y: number) => Vec3,
  masks: readonly DrawnMask[],
  opacity: number,
): Uint32Array {
  const pixels = new Uint32Array(w * h);
  const [w00, w10, w01] = [at(0.5, 0.5), at(1.5, 0.5), at(0.5, 1.5)];
  for (const { labelmap, segments, own, toIndex } of masks) {
    const { geometry, voxels } = labelmap;
    const [I, J, K] = geometry.dimensions;
    const alpha = maskAlpha(opacity, own);
    if (alpha === 0) continue;
    const colors = segmentColors(segments, alpha);
    const unknown = rgba("#9a9a9a", alpha);
    const i0 = toIndex(w00);
    const dx = sub(toIndex(w10), i0);
    const dy = sub(toIndex(w01), i0);
    // Samples per pixel along each canvas axis, at most one voxel apart: consecutive samples,
    // within a pixel and across neighbours, round to the same or to adjacent voxels.
    const nx = Math.max(1, Math.ceil(Math.max(...dx.map(Math.abs)) - 1e-9));
    const ny = Math.max(1, Math.ceil(Math.max(...dy.map(Math.abs)) - 1e-9));
    const sx = scaled(dx, 1 / nx);
    const sy = scaled(dy, 1 / ny);
    // The first sample of pixel [0, 0]: its centre less half a pixel plus half a step.
    const first = add(i0, add(scaled(sub(sx, dx), 0.5), scaled(sub(sy, dy), 0.5)));
    const valueAt = (fi: number, fj: number, fk: number): number => {
      const i = Math.round(fi);
      const j = Math.round(fj);
      const k = Math.round(fk);
      if (i < 0 || j < 0 || k < 0 || i >= I || j >= J || k >= K) return 0;
      return voxels[i + I * (j + J * k)] ?? 0;
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const bi = first[0] + x * dx[0] + y * dy[0];
        const bj = first[1] + x * dx[1] + y * dy[1];
        const bk = first[2] + x * dx[2] + y * dy[2];
        let value = 0;
        for (let b = 0; b < ny && value === 0; b++) {
          for (let a = 0; a < nx && value === 0; a++) {
            value = valueAt(
              bi + a * sx[0] + b * sy[0],
              bj + a * sx[1] + b * sy[1],
              bk + a * sx[2] + b * sy[2],
            );
          }
        }
        if (value !== 0) pixels[x + w * y] = colors.get(value) ?? unknown;
      }
    }
  }
  return pixels;
}

/** Masks drawn as one image whose cell `[x, y]` covers canvas `[ox + x·sx, oy + y·sy]` onwards. */
export interface MaskImage {
  readonly width: number;
  readonly height: number;
  /** Little-endian RGBA words, row by row. */
  readonly pixels: Uint32Array;
  /** Canvas pixels per cell along x and y (negative: mirrored) and the canvas point of cell 0. */
  readonly transform: readonly [sx: number, sy: number, ox: number, oy: number];
}

/** One canvas axis of a plane along an index axis: its cells and the voxels each one covers. */
interface AxisCells {
  readonly count: number;
  /** The voxel indices along the axis that cell `n` covers (in range, adjacent ones). */
  readonly first: Int32Array;
  readonly last: Int32Array;
  readonly scale: number;
  readonly offset: number;
}

/**
 * The cells of a canvas axis of `size` device pixels whose index along the voxel axis is
 * `start + x·step` at canvas `x`, over `extent` voxels: one cell per voxel where a pixel spans
 * at most one (zoomed in: drawn scaled up, edges exactly the voxels'), one per pixel otherwise,
 * covering every voxel the pixel spans (no voxel falls between two pixels).
 */
function axisCells(start: number, step: number, size: number, extent: number): AxisCells | null {
  if (Math.abs(step) <= 1) {
    const end = start + size * step;
    const lo = Math.max(0, Math.floor(Math.min(start, end) + 0.5));
    const hi = Math.min(extent - 1, Math.ceil(Math.max(start, end) + 0.5) - 1);
    if (hi < lo) return null;
    const count = hi - lo + 1;
    const first = new Int32Array(count);
    for (let n = 0; n < count; n++) first[n] = lo + n;
    return { count, first, last: first, scale: 1 / step, offset: (lo - 0.5 - start) / step };
  }
  const first = new Int32Array(size);
  const last = new Int32Array(size);
  let any = false;
  for (let x = 0; x < size; x++) {
    // The voxels whose spans [v - 0.5, v + 0.5) meet the pixel's span of indices.
    const a = start + x * step;
    const b = a + step;
    const lo = Math.max(0, Math.floor(Math.min(a, b) + 0.5));
    const hi = Math.min(extent - 1, Math.ceil(Math.max(a, b) + 0.5) - 1);
    first[x] = lo;
    last[x] = hi;
    if (hi >= lo) any = true;
  }
  return any ? { count: size, first, last, scale: 1, offset: 0 } : null;
}

/**
 * Which blocks of a picture's mask hold paint: a zoomed-out view, whose cells each cover many
 * pixels, reads only those. `a` is the index axis (0 or 1) along the cells' rows.
 */
class PaintedBlocks {
  private readonly painted: Uint16Array;
  /** Blocks from one to the next along `a`, and across it. */
  private readonly along: number;
  private readonly over: number;
  /** For the cells' row asked for last (`rows`): the blocks along `a` that hold paint. */
  private readonly used: Uint8Array;
  private from = -1;
  private to = -1;
  private any = false;

  constructor(labelmap: Labelmap, a: 0 | 1) {
    const [I, J] = labelmap.geometry.dimensions;
    const across = Math.ceil(I / BLOCK);
    this.painted = labelmap.paintedBlocks();
    [this.along, this.over] = a === 0 ? [1, across] : [across, 1];
    this.used = new Uint8Array(a === 0 ? across : Math.ceil(J / BLOCK));
  }

  /** The next cells cover voxels `first` to `last` across `a`: whether any may hold paint. */
  rows(first: number, last: number): boolean {
    const [from, to] = [Math.floor(first / BLOCK), Math.floor(last / BLOCK)];
    if (from === this.from && to === this.to) return this.any;
    [this.from, this.to] = [from, to];
    this.used.fill(0);
    this.any = false;
    for (let row = from; row <= to; row++) {
      for (let n = 0; n < this.used.length; n++) {
        if (!this.painted[row * this.over + n * this.along]) continue;
        this.used[n] = 1;
        this.any = true;
      }
    }
    return this.any;
  }

  /** Whether voxels `first` to `last` along `a` lie in blocks without paint. */
  clear(first: number, last: number): boolean {
    for (let n = Math.floor(first / BLOCK); n <= Math.floor(last / BLOCK); n++) {
      if (this.used[n]) return false;
    }
    return true;
  }
}

/** How far apart in the voxel array neighbours along each index axis are. */
const strides = ([I, J]: readonly number[]): Vec3 => [1, I ?? 0, (I ?? 0) * (J ?? 0)];

/** The index axis a canvas step `d` runs along, if it runs along one only. */
function alongOne(d: Vec3): 0 | 1 | 2 | null {
  const sizes = d.map(Math.abs);
  const top = Math.max(...sizes);
  if (top === 0) return null;
  const axis = sizes.indexOf(top) as 0 | 1 | 2;
  return sizes.every((size, other) => other === axis || size <= top * 1e-6) ? axis : null;
}

/**
 * The images that show `masks` on a `w`×`h` canvas (`at(x, y)` is the world position of canvas
 * point `[x, y]`, device pixels). A plane along the masks' index axes is drawn at voxel
 * resolution where voxels are bigger than pixels (so their edges are exact at any zoom, and the
 * work is the voxels shown, not the canvas) and pixel by pixel where they are smaller, each pixel
 * showing the first painted voxel of those it covers: a stroke on one thin slice shows in every
 * plane through it. Masks on the same voxel grid share one image, later ones over earlier ones;
 * an oblique plane is sampled pixel by pixel (`maskPixels`).
 */
export function maskImages(
  w: number,
  h: number,
  at: (x: number, y: number) => Vec3,
  masks: readonly DrawnMask[],
  opacity: number,
): MaskImage[] {
  if (w === 0 || h === 0) return [];
  const [w00, w10, w01] = [at(0, 0), at(1, 0), at(0, 1)];
  const groups: {
    key: string;
    cells: [AxisCells, AxisCells, 0 | 1 | 2, 0 | 1 | 2, number] | null;
    masks: DrawnMask[];
  }[] = [];
  const oblique: DrawnMask[] = [];
  for (const mask of masks) {
    if (maskAlpha(opacity, mask.own) === 0) continue;
    const i0 = mask.toIndex(w00);
    const dx = sub(mask.toIndex(w10), i0);
    const dy = sub(mask.toIndex(w01), i0);
    const a = alongOne(dx);
    const b = alongOne(dy);
    if (a === null || b === null || a === b) {
      oblique.push(mask);
      continue;
    }
    const c = (3 - a - b) as 0 | 1 | 2;
    const { dimensions } = mask.labelmap.geometry;
    const key = [...i0, ...dx, ...dy, ...dimensions].map((n) => n.toFixed(6)).join();
    const group = groups.find((item) => item.key === key);
    if (group) {
      group.masks.push(mask);
      continue;
    }
    const k = Math.round(i0[c]);
    const across = axisCells(i0[a], dx[a], w, dimensions[a]);
    const down = axisCells(i0[b], dy[b], h, dimensions[b]);
    const cells: [AxisCells, AxisCells, 0 | 1 | 2, 0 | 1 | 2, number] | null =
      k >= 0 && k < dimensions[c] && across && down
        ? [across, down, a, b, k * strides(dimensions)[c]]
        : null;
    groups.push({ key, cells, masks: [mask] });
  }
  const images: MaskImage[] = [];
  for (const { cells, masks: shared } of groups) {
    if (!cells) continue;
    const [across, down, a, b, base] = cells;
    const pixels = new Uint32Array(across.count * down.count);
    for (const { labelmap, segments, own } of shared) {
      const { voxels } = labelmap;
      const stride = strides(labelmap.geometry.dimensions);
      const [sa, sb] = [stride[a], stride[b]];
      const alpha = maskAlpha(opacity, own);
      const colors = segmentColors(segments, alpha);
      const unknown = rgba("#9a9a9a", alpha);
      const { count: columns, first: a0, last: a1 } = across;
      const single = a0 === a1 && down.first === down.last;
      const picture = labelmap.geometry.dimensions[2] === 1 && a !== 2 && b !== 2;
      const blocks = picture && !single ? new PaintedBlocks(labelmap, a) : null;
      for (let y = 0; y < down.count; y++) {
        const b0 = base + (down.first[y] ?? 0) * sb;
        const b1 = base + (down.last[y] ?? -1) * sb;
        const at = columns * y;
        if (blocks && !blocks.rows(down.first[y] ?? 0, down.last[y] ?? -1)) continue;
        for (let x = 0; x < columns; x++) {
          if (blocks?.clear(a0[x] ?? 0, a1[x] ?? -1)) continue;
          let value = 0;
          if (single) {
            value = voxels[b0 + (a0[x] ?? 0) * sa] ?? 0;
          } else {
            const from = (a0[x] ?? 0) * sa;
            const to = (a1[x] ?? -1) * sa;
            for (let row = b0; row <= b1 && value === 0; row += sb) {
              for (let n = row + from; n <= row + to && value === 0; n += sa) {
                value = voxels[n] ?? 0;
              }
            }
          }
          if (value !== 0) pixels[at + x] = colors.get(value) ?? unknown;
        }
      }
    }
    images.push({
      width: across.count,
      height: down.count,
      pixels,
      transform: [across.scale, down.scale, across.offset, down.offset],
    });
  }
  if (oblique.length > 0) {
    images.push({
      width: w,
      height: h,
      pixels: maskPixels(w, h, at, oblique, opacity),
      transform: [1, 1, 0, 0],
    });
  }
  return images;
}

/** A canvas to put mask images on before they are drawn scaled (reused). */
let scratch: HTMLCanvasElement | null = null;

/**
 * Draws `masks` on `canvas` as the view shows its plane or image now, at the screen's resolution
 * (device pixels) without smoothing, so a voxel's edges fall where the image's do.
 */
function render(
  canvas: HTMLCanvasElement,
  view: ShapeView,
  masks: readonly DrawnMask[],
  opacity: number,
) {
  const element = view.viewport.element;
  // The window that shows it: the page's, or the pop-out window's (another screen, maybe).
  const ratio = canvas.ownerDocument.defaultView?.devicePixelRatio || 1;
  const [w, h] = [
    Math.round(element.clientWidth * ratio),
    Math.round(element.clientHeight * ratio),
  ];
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const context = canvas.getContext("2d");
  if (!context || w === 0 || h === 0) return;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, w, h);
  if (masks.length === 0) return;
  const [rx, ry] = [element.clientWidth / w, element.clientHeight / h];
  const images = maskImages(
    w,
    h,
    (x, y) => vec(view.viewport.canvasToWorld([x * rx, y * ry])),
    masks,
    opacity,
  );
  scratch ??= document.createElement("canvas");
  const staging = scratch.getContext("2d");
  if (!staging) return;
  context.imageSmoothingEnabled = false;
  for (const { width, height, pixels, transform } of images) {
    if (scratch.width < width || scratch.height < height) {
      scratch.width = Math.max(scratch.width, width);
      scratch.height = Math.max(scratch.height, height);
    }
    const data = staging.createImageData(width, height);
    new Uint32Array(data.data.buffer).set(pixels);
    staging.putImageData(data, 0, 0);
    const [sx, sy, ox, oy] = transform;
    context.setTransform(sx, 0, 0, sy, ox, oy);
    context.drawImage(scratch, 0, 0, width, height, 0, 0, width, height);
  }
  context.setTransform(1, 0, 0, 1, 0, 0);
}

/** The volume masks of a volume view: voxels of their canonical geometry. */
function volumeMasks(shown: readonly ShownLabelmap[]): DrawnMask[] {
  return shown.flatMap(({ labelmap, segments, own, assetId }) =>
    labelmap && assetId === undefined
      ? [
          {
            labelmap,
            segments,
            own,
            toIndex: (world: Vec3) => worldToIndex(labelmap.geometry, world),
          },
        ]
      : [],
  );
}

/**
 * The 2D masks of the image a stack view shows: those on its asset and frame whose pixel grid is
 * the image's (`volume-v1.md` §6, 2D targets), voxel `[x, y, 0]` at pixel `[x, y]`.
 */
export function imageMasks(shown: readonly ShownLabelmap[], image: ViewImage | null): DrawnMask[] {
  if (!image) return [];
  return shown.flatMap(({ labelmap, segments, own, assetId, frame = 0 }) => {
    if (!labelmap || assetId !== image.assetId || frame !== image.frame) return [];
    const [I, J, K] = labelmap.geometry.dimensions;
    if (image.size && (image.size[0] !== I || image.size[1] !== J || K !== 1)) return [];
    const toIndex = (world: Vec3): Vec3 => {
      const [x, y] = image.pixels.fromWorld(world);
      return [x, y, 0];
    };
    return [{ labelmap, segments, own, toIndex }];
  });
}

/**
 * Keeps `canvas` drawn with what `masks()` returns: again (once per frame at most) when the camera,
 * the image, the element's size or the masks' voxels change.
 */
function useMaskCanvas(
  canvas: RefObject<HTMLCanvasElement | null>,
  view: ShapeView,
  shown: readonly ShownLabelmap[],
  masks: () => readonly DrawnMask[],
  opacity: number,
) {
  const element = view.viewport.element;
  const current = useRef({ masks, opacity, shown });
  current.current = { masks, opacity, shown };
  const frame = useRef(0);
  const schedule = useRef(() => {});
  schedule.current = () => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      if (canvas.current)
        render(canvas.current, view, current.current.masks(), current.current.opacity);
    });
  };
  useEffect(() => {
    const redraw = () => schedule.current();
    element.addEventListener(Enums.Events.CAMERA_MODIFIED, redraw);
    element.addEventListener(Enums.Events.IMAGE_RENDERED, redraw);
    const resize = new SizeObserver(redraw);
    resize.observe(element);
    return () => {
      element.removeEventListener(Enums.Events.CAMERA_MODIFIED, redraw);
      element.removeEventListener(Enums.Events.IMAGE_RENDERED, redraw);
      resize.disconnect();
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [element]);
  // A different set of masks, of their colours or of the opacity draws again and follows their
  // changes.
  const signature = shown
    .map(
      (item) =>
        `${item.labelmap?.id ?? 0}:${item.assetId ?? ""}:${item.own}:${item.segments.map((s) => `${s.color}/${s.opacity ?? 1}`).join()}`,
    )
    .join("|");
  useEffect(() => {
    schedule.current();
    const leave = current.current.shown.map((item) =>
      item.labelmap?.subscribe(() => schedule.current()),
    );
    return () => {
      for (const unsubscribe of leave) unsubscribe?.();
    };
  }, [signature, opacity]);
}

/** A stroke's tool and mask, and how it paints them in one view. */
interface Brush {
  readonly tool: SegmentationTool;
  readonly target: ShownLabelmap & { readonly labelmap: Labelmap };
  readonly layer: LabelmapLayer;
  /** Paints one disc of the tool, of diameter `size`, centred on world position `centre`. */
  readonly dab: (edit: LabelmapEdit, centre: Vec3, size: number) => void;
  /** In `grow` mode: grows the region from the voxel at world position `centre`. */
  readonly grow: (edit: LabelmapEdit, centre: Vec3) => void;
  /** In a fill mode: fills `shape`, drawn on the view's canvas, with the tool's label. */
  readonly fill: (edit: LabelmapEdit, shape: FillShape) => void;
  /** The image's value at world position `centre` (undefined: outside it, or not readable). */
  readonly probe: (centre: Vec3) => number | undefined;
  /** Whether the image's values are Hounsfield units, and their range. */
  readonly values: () => ImageValues;
  /** A stroke starts on `labelmap`. */
  readonly begin?: (labelmap: Labelmap) => void;
  /** A stroke changed `diff` on `labelmap`, recorded on the layer already. */
  readonly end?: (labelmap: Labelmap, diff: LabelmapDiff) => void;
}

/** The view's plane axes (unit, world) and world units (millimetres) per CSS pixel. */
function axesOf(view: ShapeView) {
  const origin = vec(view.viewport.canvasToWorld([0, 0]));
  const right = sub(vec(view.viewport.canvasToWorld([1, 0])), origin);
  const down = sub(vec(view.viewport.canvasToWorld([0, 1])), origin);
  const mm = norm(down) || 1;
  return { u: scaled(right, 1 / (norm(right) || 1)), v: scaled(down, 1 / mm), mm };
}

/**
 * World positions of a view's canvas: canvas point `(x, y)` is `origin + x·right + y·down`
 * (Cornerstone's canvas is an affine image of the view's plane), and back.
 */
export interface ViewPlane {
  readonly origin: Vec3;
  /** World millimetres per CSS pixel along the canvas' x and y axes. */
  readonly right: Vec3;
  readonly down: Vec3;
}

export function planeOf(view: ShapeView): ViewPlane {
  const origin = vec(view.viewport.canvasToWorld([0, 0]));
  return {
    origin,
    right: sub(vec(view.viewport.canvasToWorld([1, 0])), origin),
    down: sub(vec(view.viewport.canvasToWorld([0, 1])), origin),
  };
}

/** The canvas point of world position `world` projected on the view's plane. */
function toCanvas({ origin, right, down }: ViewPlane, world: Vec3): [number, number] {
  const d = sub(world, origin);
  return [dot(d, right) / (dot(right, right) || 1), dot(d, down) / (dot(down, down) || 1)];
}

/**
 * Fills `shape` (canvas coordinates of a volume view) on a volume mask with `value`: every voxel
 * of the plane shown whose centre, projected on it, lies inside. Voxels are found by sampling the
 * shape at half the smallest voxel spacing.
 */
export function volumeFill(edit: LabelmapEdit, shape: FillShape, plane: ViewPlane, value: number) {
  const { geometry } = edit.labelmap;
  const [I, J, K] = geometry.dimensions;
  const mm = Math.min(norm(plane.right), norm(plane.down)) || 1;
  const step = Math.min(...geometry.spacing) / 2 / mm;
  const [x0, y0, x1, y1] = shape.bounds;
  const seen = new Set<number>();
  for (let y = y0; y <= y1 + step / 2; y += step) {
    for (let x = x0; x <= x1 + step / 2; x += step) {
      const world = add(plane.origin, add(scaled(plane.right, x), scaled(plane.down, y)));
      const [i, j, k] = worldToIndex(geometry, world).map(Math.round) as [number, number, number];
      if (i < 0 || j < 0 || k < 0 || i >= I || j >= J || k >= K) continue;
      const index = i + I * (j + J * k);
      if (seen.has(index)) continue;
      seen.add(index);
      const [cx, cy] = toCanvas(plane, indexToWorld(geometry, [i, j, k]));
      if (shape.inside(cx, cy)) edit.set(index, value);
    }
  }
}

/**
 * Fills `shape` (canvas coordinates of a stack view) on a 2D mask of `image` with `value`: every
 * pixel whose centre lies inside.
 */
export function imageFill(
  image: ViewImage,
  edit: LabelmapEdit,
  shape: FillShape,
  plane: ViewPlane,
  value: number,
) {
  const [I, J] = edit.labelmap.geometry.dimensions;
  const { pixels } = image;
  const [x0, y0, x1, y1] = shape.bounds;
  const corners = [
    [x0, y0],
    [x1, y0],
    [x0, y1],
    [x1, y1],
  ].map(([x, y]) =>
    pixels.fromWorld(
      add(plane.origin, add(scaled(plane.right, x ?? 0), scaled(plane.down, y ?? 0))),
    ),
  );
  const columns = corners.map(([i]) => i);
  const rows = corners.map(([, j]) => j);
  const i0 = Math.max(0, Math.floor(Math.min(...columns)));
  const i1 = Math.min(I - 1, Math.ceil(Math.max(...columns)));
  const j0 = Math.max(0, Math.floor(Math.min(...rows)));
  const j1 = Math.min(J - 1, Math.ceil(Math.max(...rows)));
  // Pixel centres are an affine image of their indices.
  const p00 = toCanvas(plane, pixels.toWorld([0, 0]));
  const p10 = toCanvas(plane, pixels.toWorld([1, 0]));
  const p01 = toCanvas(plane, pixels.toWorld([0, 1]));
  if (shape.polygon) {
    // Row by row between the outline's crossings (even–odd): a large fill has millions of pixels.
    const vertices = shape.polygon.map(([x, y]) =>
      pixels.fromWorld(add(plane.origin, add(scaled(plane.right, x), scaled(plane.down, y)))),
    );
    for (let j = j0; j <= j1; j++) {
      const crossings: number[] = [];
      vertices.forEach(([xa, ya], n) => {
        const [xb, yb] = vertices.at(n - 1) ?? [xa, ya];
        if (ya > j !== yb > j) crossings.push(((xb - xa) * (j - ya)) / (yb - ya) + xa);
      });
      crossings.sort((p, q) => p - q);
      for (let n = 0; n + 1 < crossings.length; n += 2) {
        const from = Math.max(i0, Math.ceil(crossings[n] as number));
        const to = Math.min(i1, Math.ceil(crossings[n + 1] as number) - 1);
        if (to >= from) edit.setRun(from + I * j, to + 1 + I * j, value);
      }
    }
    return;
  }
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const x = p00[0] + i * (p10[0] - p00[0]) + j * (p01[0] - p00[0]);
      const y = p00[1] + i * (p10[1] - p00[1]) + j * (p01[1] - p00[1]);
      if (shape.inside(x, y)) edit.set(i + I * j, value);
    }
  }
}

/**
 * The brush over one view: with a tool armed (`brush()` is not null) the primary button paints
 * strokes, which go to the layer once finished, and the cursor circle shows the brush's diameter.
 * In a fill mode a drag draws the outline (`outline` shows it) and releasing fills it, one stroke.
 * It takes the primary button before Cornerstone's tools see it; the other buttons and the wheel
 * stay theirs, so the reader can pan, zoom and scroll while painting. A finger paints as the
 * primary button does, and a second finger hands both to Cornerstone's pinch (pan and zoom),
 * dropping what the first one painted; a pen's pressure scales the discs (`StrokePressure`). In
 * `grow` mode a press grows the region from the voxel pressed, one stroke, and the cursor is a
 * point. With a bound being picked (`SegmentationTool.picking`) a press reads the image's value
 * under it for the layer and paints nothing. While the tool paints or grows, the image's value
 * under the pointer goes to the layer's `pointer`, and what the view knows of its image's values
 * (`ImageValues`) to the layer's `values`.
 */
function useBrush(
  view: ShapeView,
  brush: () => Brush | null,
  cursor: RefObject<SVGCircleElement | null>,
  outline: RefObject<SVGPathElement | null>,
) {
  const element = view.viewport.element;
  const current = useRef(brush);
  current.current = brush;
  // The task panel's tolerance follows the values of the image the armed tool is on.
  useEffect(() => {
    const now = current.current();
    if (now) now.layer.values?.set(now.values());
  });
  useTouchGuard(element, () => current.current() !== null);
  useEffect(() => {
    let stroke: {
      edit: LabelmapEdit;
      last: Vec3;
      key: string;
      brush: Brush;
      pressure: StrokePressure;
    } | null = null;
    /** A fill mode's outline being drawn: the pointer's canvas positions, the press first. */
    let drawn: { points: CanvasPoint[]; mode: FillMode; brush: Brush } | null = null;
    const showOutline = () => {
      const path = outline.current;
      if (!path) return;
      const shape = drawn && fillShape(drawn.mode, drawn.points);
      if (!drawn || !shape) {
        path.setAttribute("visibility", "hidden");
        return;
      }
      path.setAttribute("d", shape.path);
      path.setAttribute("stroke", drawn.brush.tool.color);
      path.setAttribute("visibility", "visible");
    };
    /** Touch pointers down on the view, and whether they make a gesture of several fingers. */
    const touches = new Set<number>();
    let gesture = false;
    const canvasPoint = (event: PointerEvent): [number, number] => {
      const box = element.getBoundingClientRect();
      return [event.clientX - box.left, event.clientY - box.top];
    };
    const worldAt = (event: PointerEvent) => vec(view.viewport.canvasToWorld(canvasPoint(event)));
    const showCursor = (event: PointerEvent | null) => {
      const circle = cursor.current;
      if (!circle) return;
      const now = current.current();
      if (!now || !event || event.pointerType === "touch") {
        circle.setAttribute("visibility", "hidden");
        return;
      }
      const { mode, picking } = now.tool;
      if (isFillMode(mode) && !picking) {
        circle.setAttribute("visibility", "hidden");
        return;
      }
      const [x, y] = canvasPoint(event);
      // A press that grows a region or picks a value acts on one voxel: a point, not a disc.
      const point = mode === "grow" || Boolean(picking);
      circle.setAttribute("cx", String(x));
      circle.setAttribute("cy", String(y));
      circle.setAttribute("r", String(point ? 3 : now.tool.size / 2 / axesOf(view).mm));
      circle.setAttribute("stroke", mode === "eraser" || picking ? "#ffffff" : now.tool.color);
      circle.setAttribute("fill", point && !picking ? now.tool.color : "none");
      circle.setAttribute("stroke-dasharray", mode === "eraser" ? "4 3" : "none");
      circle.setAttribute("data-cursor", picking ? "pick" : point ? "point" : "brush");
      circle.setAttribute("visibility", "visible");
    };
    /** Tells the layer the image's value under the pointer (null: none). */
    const showValue = (event: PointerEvent | null) => {
      const now = current.current();
      const pointer = now?.layer.pointer;
      if (!pointer) return;
      const { mode, picking } = now.tool;
      const value =
        event && (mode === "brush" || mode === "grow" || picking)
          ? now.probe(worldAt(event))
          : undefined;
      pointer.set(
        value === undefined || !Number.isFinite(value)
          ? null
          : { value, hounsfield: now.values().hounsfield },
      );
      if (event) now?.layer.values?.set(now.values());
    };
    /** Paints from `from` to `to`: discs at most a quarter diameter apart. */
    const segment = (brush: Brush, edit: LabelmapEdit, from: Vec3, to: Vec3, size: number) => {
      const length = norm(sub(to, from));
      const count = Math.max(1, Math.ceil(length / Math.max(size / 4, 0.1)));
      for (let s = 1; s <= count; s++) {
        brush.dab(edit, add(from, scaled(sub(to, from), s / count)), size);
      }
    };
    /** Drops the stroke in progress: what it painted is put back, nothing is recorded. */
    const drop = () => {
      drawn = null;
      showOutline();
      if (!stroke) return;
      stroke.edit.cancel();
      stroke.edit.labelmap.changed(true);
      stroke = null;
    };

    const down = (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        touches.add(event.pointerId);
        if (touches.size > 1) {
          // A second finger: the gesture is Cornerstone's pinch.
          gesture = true;
          drop();
          showCursor(null);
          return;
        }
      }
      const now = current.current();
      if (event.button !== 0 || event.isPrimary === false || !now || gesture) return;
      event.preventDefault();
      event.stopPropagation();
      releaseFocus(event.target as Node);
      const { mode, picking } = now.tool;
      if (picking) {
        // The value under the press sets the bound; outside the image, nothing happens.
        const value = now.probe(worldAt(event));
        if (value !== undefined && Number.isFinite(value)) now.layer.pick?.(picking, value);
        return;
      }
      element.setPointerCapture?.(event.pointerId);
      if (isFillMode(mode)) {
        drawn = { points: [canvasPoint(event)], mode, brush: now };
        showOutline();
        return;
      }
      const { labelmap } = now.target;
      now.begin?.(labelmap);
      const edit = new LabelmapEdit(labelmap, ruleOf(now.tool));
      const world = worldAt(event);
      const pressure = new StrokePressure();
      if (now.tool.mode === "grow") now.grow(edit, world);
      else now.dab(edit, world, now.tool.size * pressure.scale(event));
      labelmap.changed(true);
      stroke = { edit, last: world, key: now.target.key, brush: now, pressure };
    };
    const move = (event: PointerEvent) => {
      showCursor(event);
      if (event.isPrimary !== false && event.pointerType !== "touch") showValue(event);
      if (drawn && event.isPrimary !== false) {
        const point = canvasPoint(event);
        const last = drawn.points.at(-1);
        // The lasso keeps its path (points at least a pixel apart); the others its last point.
        if (drawn.mode !== "lasso") drawn.points = [drawn.points[0] ?? point, point];
        else if (!last || Math.hypot(point[0] - last[0], point[1] - last[1]) >= 1) {
          drawn.points.push(point);
        }
        showOutline();
        return;
      }
      if (!stroke || event.isPrimary === false || stroke.brush.tool.mode === "grow") return;
      const world = worldAt(event);
      const { brush, edit, last, pressure } = stroke;
      segment(brush, edit, last, world, brush.tool.size * pressure.scale(event));
      stroke.last = world;
      edit.labelmap.changed(true);
    };
    // A cancelled pointer (a touch taken over by the browser, a pen leaving) ends the stroke too:
    // what it painted is kept, marked unsaved and undoable. Its `button` is -1.
    const up = (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        touches.delete(event.pointerId);
        if (touches.size === 0) gesture = false;
      }
      if (event.isPrimary === false || (event.type === "pointerup" && event.button !== 0)) return;
      if (drawn) {
        event.stopPropagation();
        const { points, mode, brush } = drawn;
        drawn = null;
        showOutline();
        // A cancelled pointer drops the outline; a release fills it.
        const shape = event.type === "pointerup" ? fillShape(mode, points) : null;
        if (!shape) return;
        const { labelmap } = brush.target;
        brush.begin?.(labelmap);
        const edit = new LabelmapEdit(labelmap, ruleOf(brush.tool));
        brush.fill(edit, shape);
        const diff = edit.finish();
        if (!diff) return;
        labelmap.changed(true);
        brush.layer.stroke(brush.target.key, diff);
        brush.end?.(labelmap, diff);
        return;
      }
      if (!stroke) return;
      event.stopPropagation();
      const { edit, key, brush } = stroke;
      stroke = null;
      const diff = edit.finish();
      if (!diff) return;
      brush.layer.stroke(key, diff);
      brush.end?.(edit.labelmap, diff);
    };
    const leave = () => {
      showCursor(null);
      showValue(null);
    };
    element.addEventListener("pointerdown", down, { capture: true });
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerup", up, { capture: true });
    element.addEventListener("pointercancel", up, { capture: true });
    element.addEventListener("pointerleave", leave);
    return () => {
      element.removeEventListener("pointerdown", down, { capture: true });
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", up, { capture: true });
      element.removeEventListener("pointercancel", up, { capture: true });
      element.removeEventListener("pointerleave", leave);
    };
  }, [element, view, cursor, outline]);
}

/** What the view knows of its image's values: whether they are Hounsfield units, their range. */
function imageValues(view: ShapeView): ImageValues {
  const source = view.values?.();
  return { hounsfield: source?.unit === "HU", span: source?.span };
}

/** `tool` with its tolerance as region growing takes it on an image of `values` (spec §12). */
function grown(tool: SegmentationTool, values: ImageValues): SegmentationTool {
  return { ...tool, tolerance: growTolerance(tool, values) };
}

/** Whether image value `found` lies in `range` (either bound may be open). */
function inRange(range: ValueRange, found: number | undefined): boolean {
  const { lower = Number.NEGATIVE_INFINITY, upper = Number.POSITIVE_INFINITY } = range;
  return found !== undefined && found >= lower && found <= upper;
}

/** The range a brush stroke keeps to: the tool's, when it paints and has one bounding anything. */
function brushRange(tool: SegmentationTool): ValueRange | null {
  return tool.mode === "brush" && bounded(tool.range) ? tool.range : null;
}

/** Paints one disc of `tool` centred on `centre` in a volume view's plane. */
function volumeDab(
  view: ShapeView,
  edit: LabelmapEdit,
  centre: Vec3,
  tool: SegmentationTool,
  sample: Sampler | null,
) {
  const { geometry } = edit.labelmap;
  const [I, J, K] = geometry.dimensions;
  const { u, v } = axesOf(view);
  const radius = tool.size / 2;
  const step = Math.min(...geometry.spacing) / 2;
  const n = Math.ceil(radius / step);
  const range = brushRange(tool);
  const limit = range ? sample : null;
  const value = tool.mode === "eraser" ? 0 : tool.value;
  const seen = new Set<number>();
  for (let a = -n; a <= n; a++) {
    for (let b = -n; b <= n; b++) {
      if ((a * a + b * b) * step * step > radius * radius) continue;
      const point = add(centre, add(scaled(u, a * step), scaled(v, b * step)));
      const [i, j, k] = worldToIndex(geometry, point).map(Math.round) as [number, number, number];
      if (i < 0 || j < 0 || k < 0 || i >= I || j >= J || k >= K) continue;
      const index = i + I * (j + J * k);
      if (seen.has(index)) continue;
      seen.add(index);
      if (range && limit && !inRange(range, limit(indexToWorld(geometry, [i, j, k])))) continue;
      edit.set(index, value);
    }
  }
}

/**
 * Grows the tool's label in a volume mask from the voxel at world position `centre` (spec §12,
 * region grow): over the voxels connected to it whose image value lies in `growRange` (the tool's
 * range, else the value pressed ± its tolerance), within the slice of index axis `axis` through
 * it, or in 3D (`tool.grow3d`) at most `tool.reach` millimetres from it along each axis.
 */
export function volumeGrow(
  edit: LabelmapEdit,
  centre: Vec3,
  tool: SegmentationTool,
  sample: Sampler | null,
  axis: 0 | 1 | 2,
) {
  if (!sample) return;
  const { geometry } = edit.labelmap;
  const [I, J, K] = geometry.dimensions;
  const seed = worldToIndex(geometry, centre).map(Math.round) as [number, number, number];
  if (seed.some((n, a) => n < 0 || n >= (geometry.dimensions[a] ?? 0))) return;
  const pressed = sample(indexToWorld(geometry, seed));
  if (pressed === undefined || !Number.isFinite(pressed)) return;
  const range = growRange(tool, pressed);
  let box: IndexBox;
  if (tool.grow3d) {
    const mm = tool.reach ?? tool.size / 2;
    const reach = geometry.spacing.map((s) => Math.ceil(mm / (s || 1)));
    box = {
      min: [0, 1, 2].map((a) => (seed[a] ?? 0) - (reach[a] ?? 0)) as [number, number, number],
      max: [0, 1, 2].map((a) => (seed[a] ?? 0) + (reach[a] ?? 0)) as [number, number, number],
    };
  } else {
    const min: [number, number, number] = [0, 0, 0];
    const max: [number, number, number] = [I - 1, J - 1, K - 1];
    min[axis] = seed[axis];
    max[axis] = seed[axis];
    box = { min, max };
  }
  regionGrow(
    edit,
    seed,
    tool.value,
    (i, j, k) => inRange(range, sample(indexToWorld(geometry, [i, j, k]))),
    box,
  );
}

/**
 * Grows the tool's label on a 2D mask of `image` from the pixel at world position `centre`: over
 * the pixels connected to it whose image value lies in `growRange` (the tool's range, else the
 * value pressed ± its tolerance), in the whole image.
 */
export function imageGrow(
  image: ViewImage,
  edit: LabelmapEdit,
  centre: Vec3,
  tool: SegmentationTool,
  sample: PixelSampler | null,
) {
  if (!sample) return;
  const [I, J] = edit.labelmap.geometry.dimensions;
  const [x, y] = image.pixels.fromWorld(centre);
  const seed: [number, number] = [Math.round(x), Math.round(y)];
  if (seed[0] < 0 || seed[1] < 0 || seed[0] >= I || seed[1] >= J) return;
  const pressed = sample(seed);
  if (pressed === undefined || !Number.isFinite(pressed)) return;
  const range = growRange(tool, pressed);
  regionGrow(edit, [seed[0], seed[1], 0], tool.value, (i, j) => inRange(range, sample([i, j])), {
    min: [0, 0, 0],
    max: [I - 1, J - 1, 0],
  });
}

/** The value of pixel `[column, row]` of the image on screen, for value ranges and growing. */
export type PixelSampler = (pixel: readonly [number, number]) => number | undefined;

/**
 * Paints one disc of `tool` centred on world position `centre` on a 2D mask of `image` (its pixel
 * grid, `volume-v1.md` §6): every pixel whose centre lies within the brush's radius, measured in
 * world units (millimetres where the image has a pixel spacing, pixels where it has none), and
 * always the pixel under the centre, so the smallest brush paints one pixel. With a range, only
 * pixels whose image value lies in it.
 */
export function imageDab(
  image: ViewImage,
  edit: LabelmapEdit,
  centre: Vec3,
  tool: SegmentationTool,
  sample: PixelSampler | null,
) {
  const [I, J] = edit.labelmap.geometry.dimensions;
  const { pixels } = image;
  const [cx, cy] = pixels.fromWorld(centre);
  const origin = pixels.toWorld([0, 0]);
  const sx = norm(sub(pixels.toWorld([1, 0]), origin)) || 1;
  const sy = norm(sub(pixels.toWorld([0, 1]), origin)) || 1;
  const radius = tool.size / 2;
  const value = tool.mode === "eraser" ? 0 : tool.value;
  const range = brushRange(tool);
  const put = (i: number, j: number) => {
    if (i < 0 || j < 0 || i >= I || j >= J) return;
    if (range && sample && !inRange(range, sample([i, j]))) return;
    edit.set(i + I * j, value);
  };
  for (let j = Math.ceil(cy - radius / sy); j <= Math.floor(cy + radius / sy); j++) {
    for (let i = Math.ceil(cx - radius / sx); i <= Math.floor(cx + radius / sx); i++) {
      if (((i - cx) * sx) ** 2 + ((j - cy) * sy) ** 2 <= radius * radius) put(i, j);
    }
  }
  put(Math.round(cx), Math.round(cy));
}

/**
 * 2D masks over a stack view (asset-level labelmaps), on the image they lie on; with the brush
 * armed on the reader's mask of the image on screen, the primary button paints it.
 */
export function ImageLabelmapOverlay({
  view,
  seriesId,
  sample,
}: {
  view: ShapeView | null;
  seriesId: string;
  sample: PixelSampler | null;
}) {
  const layer = useLabelmapLayer();
  if (!layer || !view) return null;
  return <ImageOverlay layer={layer} view={view} seriesId={seriesId} sample={sample} />;
}

function ImageOverlay({
  layer,
  view,
  seriesId,
  sample,
}: {
  layer: LabelmapLayer;
  view: ShapeView;
  seriesId: string;
  sample: PixelSampler | null;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const cursor = useRef<SVGCircleElement>(null);
  const outline = useRef<SVGPathElement>(null);
  const shown = layer.labelmaps.filter(
    (item) => item.seriesId === seriesId && item.assetId !== undefined,
  );
  const current = useRef({ shown, layer, sample });
  current.current = { shown, layer, sample };
  useMaskCanvas(canvas, view, shown, () => imageMasks(shown, view.image()), layer.opacity);
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    exposeLabelmapCanvas(seriesId, view.name, target);
    return () => exposeLabelmapCanvas(seriesId, view.name, null);
  }, [seriesId, view.name]);
  // The brush paints the armed mask only while its image is the one on screen, on its grid.
  const brush = (): Brush | null => {
    const { layer, shown, sample } = current.current;
    const tool = layer.tool;
    const image = view.image();
    if (!tool || !image) return null;
    const target = shown.find((item) => item.key === tool.key && item.editable);
    if (!target?.labelmap || imageMasks([target], image).length === 0) return null;
    return {
      tool,
      target: { ...target, labelmap: target.labelmap },
      layer,
      dab: (edit, centre, size) => imageDab(image, edit, centre, { ...tool, size }, sample),
      grow: (edit, centre) =>
        imageGrow(image, edit, centre, grown(tool, imageValues(view)), sample),
      fill: (edit, shape) => imageFill(image, edit, shape, planeOf(view), tool.value),
      probe: (centre) => {
        const [x, y] = image.pixels.fromWorld(centre);
        const [i, j] = [Math.round(x), Math.round(y)];
        const [I, J] = target.labelmap?.geometry.dimensions ?? [0, 0];
        return i < 0 || j < 0 || i >= I || j >= J ? undefined : sample?.([i, j]);
      },
      values: () => imageValues(view),
    };
  };
  useBrush(view, brush, cursor, outline);
  const armed = layer.tool !== null && shown.some((item) => item.key === layer.tool?.key);
  useEffect(() => {
    if (!armed) cursor.current?.setAttribute("visibility", "hidden");
  }, [armed]);
  return (
    <>
      <canvas
        ref={canvas}
        aria-hidden
        className="pointer-events-none absolute inset-0 size-full [image-rendering:pixelated]"
        data-guide="labelmap-overlay"
        data-view={view.name}
      />
      <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-hidden">
        <circle
          ref={cursor}
          fill="none"
          strokeWidth={1.5}
          visibility="hidden"
          data-guide="labelmap-brush"
        />
        <path
          ref={outline}
          fill="none"
          strokeWidth={1.5}
          strokeDasharray="4 3"
          visibility="hidden"
          data-guide="labelmap-fill-outline"
        />
      </svg>
    </>
  );
}

/**
 * Where a stroke lies, for the other planes to show it: the world position of the voxel it changed
 * nearest to the mean of those it changed (the mean itself may fall outside a curved stroke).
 */
export function strokeCentre(geometry: VolumeGeometry, indices: Uint32Array): Vec3 | null {
  const [I, J] = geometry.dimensions;
  const voxel = (n: number): Vec3 => [n % I, Math.floor(n / I) % J, Math.floor(n / (I * J))];
  if (indices.length === 0) return null;
  let mean: Vec3 = [0, 0, 0];
  for (const n of indices) mean = add(mean, voxel(n));
  mean = scaled(mean, 1 / indices.length);
  let best: Vec3 = [0, 0, 0];
  let distance = Number.POSITIVE_INFINITY;
  for (const n of indices) {
    const index = voxel(n);
    const d = norm(sub(index, mean));
    if (d < distance) [best, distance] = [index, d];
  }
  return indexToWorld(geometry, best);
}

/** The index axis most nearly along the view's normal: the slices a stroke paints across. */
function axisAlong(shown: ShownLabelmap, normal: Vec3): 0 | 1 | 2 {
  const direction = shown.labelmap?.geometry.direction ?? [];
  let best: 0 | 1 | 2 = 2;
  let score = -1;
  for (const axis of [0, 1, 2] as const) {
    const d = direction[axis];
    const along = d ? Math.abs(dot(d as Vec3, normal)) : 0;
    if (along > score) [best, score] = [axis, along];
  }
  return best;
}

/**
 * A view's world position where a stroke lies (`strokeCentre`), when the armed tool follows
 * strokes (`SegmentationTool.follow`): the viewer moves its other planes through it.
 */
export type StrokeFollower = (centre: Vec3, view: string) => void;

export function LabelmapOverlay({
  view,
  seriesId,
  sample,
  onStroke,
}: {
  view: ShapeView | null;
  seriesId: string;
  sample: Sampler | null;
  onStroke?: StrokeFollower;
}) {
  const layer = useLabelmapLayer();
  if (!layer || !view) return null;
  return (
    <Overlay layer={layer} view={view} seriesId={seriesId} sample={sample} onStroke={onStroke} />
  );
}

function Overlay({
  layer,
  view,
  seriesId,
  sample,
  onStroke,
}: {
  layer: LabelmapLayer;
  view: ShapeView;
  seriesId: string;
  sample: Sampler | null;
  onStroke: StrokeFollower | undefined;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const cursor = useRef<SVGCircleElement>(null);
  const outline = useRef<SVGPathElement>(null);
  const shown = layer.labelmaps.filter(
    (item) => item.seriesId === seriesId && item.assetId === undefined,
  );
  const target = layer.tool
    ? shown.find((item) => item.key === layer.tool?.key && item.editable && item.labelmap)
    : undefined;
  const armed = target && layer.tool ? { tool: layer.tool, target } : null;
  // A mask of one image is painted on that image, in the stack: never on a volume's planes.
  const elsewhere = layer.labelmaps.some(
    (item) =>
      item.seriesId === seriesId && item.assetId !== undefined && item.key === layer.tool?.key,
  );

  // The latest values for the native listeners below.
  const current = useRef({ shown, armed, layer, sample, onStroke });
  current.current = { shown, armed, layer, sample, onStroke };
  useMaskCanvas(canvas, view, shown, () => volumeMasks(shown), layer.opacity);
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    exposeLabelmapCanvas(seriesId, view.name, target);
    return () => exposeLabelmapCanvas(seriesId, view.name, null);
  }, [seriesId, view.name]);

  /** The index axis across the view: the slice a stroke paints on. */
  const axisOf = (shown: ShownLabelmap): 0 | 1 | 2 => {
    const normal = view.viewport.getCamera().viewPlaneNormal;
    return normal ? axisAlong(shown, vec(normal)) : 2;
  };
  useBrush(
    view,
    () => {
      const { armed: now, sample: sampler } = current.current;
      const labelmap = now?.target.labelmap;
      if (!now || !labelmap) return null;
      return {
        tool: now.tool,
        target: { ...now.target, labelmap },
        layer: current.current.layer,
        dab: (edit, centre, size) => volumeDab(view, edit, centre, { ...now.tool, size }, sampler),
        grow: (edit, centre) =>
          volumeGrow(edit, centre, grown(now.tool, imageValues(view)), sampler, axisOf(now.target)),
        fill: (edit, shape) => volumeFill(edit, shape, planeOf(view), now.tool.value),
        probe: (centre) => {
          const { dimensions } = labelmap.geometry;
          const index = worldToIndex(labelmap.geometry, centre).map(Math.round);
          const outside = index.some((n, a) => n < 0 || n >= (dimensions[a] ?? 0));
          return outside ? undefined : sampler?.(centre);
        },
        values: () => imageValues(view),
        begin: (painted) => {
          // Interpolation follows the slices the label is painted across (spec §12).
          const normal = view.viewport.getCamera().viewPlaneNormal;
          if (normal && now.tool.mode !== "eraser") {
            painted.paintedAcross(now.tool.value, axisAlong(now.target, vec(normal)));
          }
        },
        end: (painted, diff) => {
          const follow = current.current.onStroke;
          if (!now.tool.follow || !follow) return;
          const centre = strokeCentre(painted.geometry, diff.indices);
          if (centre) follow(centre, view.name);
        },
      };
    },
    cursor,
    outline,
  );

  // The cursor goes when the tool is put down.
  useEffect(() => {
    if (!armed) cursor.current?.setAttribute("visibility", "hidden");
  }, [armed]);

  return (
    <>
      <canvas
        ref={canvas}
        aria-hidden
        className="pointer-events-none absolute inset-0 size-full [image-rendering:pixelated]"
        data-guide="labelmap-overlay"
        data-view={view.name}
      />
      <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-hidden">
        <circle
          ref={cursor}
          fill="none"
          strokeWidth={1.5}
          visibility="hidden"
          data-guide="labelmap-brush"
        />
        <path
          ref={outline}
          fill="none"
          strokeWidth={1.5}
          strokeDasharray="4 3"
          visibility="hidden"
          data-guide="labelmap-fill-outline"
        />
      </svg>
      {elsewhere && <ImageOnly />}
    </>
  );
}
