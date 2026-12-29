/**
 * The full detail of an image Cornerstone shows reduced (`largeImage.ts`): once the view is closer
 * than the reduced copy resolves, the part on screen is drawn over it from the stored pixels, in
 * the same place and through the same window. Images shown whole draw nothing here.
 */
import { Enums, type StackViewport, type Types } from "@cornerstonejs/core";
import { useEffect, useRef } from "react";
import { onCovers } from "./covers.ts";
import { detailPixels, type PixelBox, type Shading, shownImage } from "./largeImage.ts";
import { exposeDetailCanvas } from "./testHooks.ts";

/** How much wider than the view the part drawn is, on each side: small moves only shift it. */
const MARGIN = 0.125;

/** The part of an image last drawn, kept while the view stays inside it. */
interface Tile {
  readonly image: Types.IImage;
  readonly step: number;
  readonly shading: string;
  readonly box: PixelBox;
  readonly canvas: HTMLCanvasElement;
}

function tileOf(
  image: Types.IImage,
  step: number,
  box: PixelBox,
  shading: Shading,
  key: string,
  reuse: HTMLCanvasElement | undefined,
): Tile | null {
  const canvas = reuse ?? document.createElement("canvas");
  const data = detailPixels(image, box, step, shading);
  canvas.width = data.width;
  canvas.height = data.height;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.putImageData(data, 0, 0);
  return { image, step, shading: key, box, canvas };
}

function draw(canvas: HTMLCanvasElement, viewport: StackViewport, kept: Tile | null): Tile | null {
  const { element } = viewport;
  const shown = shownImage(viewport);
  const context = canvas.getContext("2d");
  const ratio = canvas.ownerDocument.defaultView?.devicePixelRatio || 1;
  const w = shown?.copy ? Math.round(element.clientWidth * ratio) : 0;
  const h = shown?.copy ? Math.round(element.clientHeight * ratio) : 0;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  if (!context || !shown?.copy || !shown.image || w === 0 || h === 0) return null;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, w, h);

  // The image pixel under device pixel `[x, y]` is `o + x·a + y·b`.
  const pixelAt = (x: number, y: number) =>
    shown.pixels.fromWorld(
      viewport.canvasToWorld([(x * element.clientWidth) / w, (y * element.clientHeight) / h]),
    );
  const o = pixelAt(0, 0);
  const right = pixelAt(w, 0);
  const down = pixelAt(0, h);
  const a = [(right[0] - o[0]) / w, (right[1] - o[1]) / w] as const;
  const b = [(down[0] - o[0]) / h, (down[1] - o[1]) / h] as const;
  const determinant = a[0] * b[1] - a[1] * b[0];
  const step = Math.max(1, Math.round(Math.hypot(...a)));
  if (step >= shown.copy.factor || !determinant) return kept;

  const { image } = shown;
  const corners = [o, right, down, [right[0] + down[0] - o[0], right[1] + down[1] - o[1]] as const];
  const range = (axis: 0 | 1, extent: number, margin: number): [number, number] => {
    const at = corners.map((corner) => corner[axis]);
    const [from, to] = [Math.min(...at), Math.max(...at)];
    const more = (to - from) * margin;
    // Whole cells, so the same pixels make a cell wherever the view is.
    const first = Math.floor(Math.max(0, from - more) / step) * step;
    return [first, Math.min(extent, Math.ceil(to + more) + 1)];
  };
  const boxOf = (margin: number): PixelBox => {
    const [x0, x1] = range(0, image.columns, margin);
    const [y0, y1] = range(1, image.rows, margin);
    return { x0, y0, x1, y1 };
  };
  const needed = boxOf(0);
  if (needed.x1 <= needed.x0 || needed.y1 <= needed.y0) return kept;

  const { voiRange, invert, VOILUTFunction, interpolationType } = viewport.getProperties();
  const shading: Shading = {
    lower: voiRange?.lower ?? 0,
    upper: voiRange?.upper ?? 255,
    invert: invert === true,
    sigmoid: VOILUTFunction === Enums.VOILUTFunctionType.SAMPLED_SIGMOID,
  };
  const key = JSON.stringify(shading);
  const inside =
    kept?.image === image &&
    kept.step === step &&
    kept.shading === key &&
    kept.box.x0 <= needed.x0 &&
    kept.box.y0 <= needed.y0 &&
    kept.box.x1 >= needed.x1 &&
    kept.box.y1 >= needed.y1;
  const tile = inside ? kept : tileOf(image, step, boxOf(MARGIN), shading, key, kept?.canvas);
  if (!tile) return null;

  // Cell `[u, v]` starts at image pixel `box + step·[u, v]`, half a pixel before its centre.
  const [dx, dy] = [tile.box.x0 - 0.5 - o[0], tile.box.y0 - 0.5 - o[1]];
  const toDevice = (x: number, y: number) =>
    [(x * b[1] - y * b[0]) / determinant, (y * a[0] - x * a[1]) / determinant] as const;
  const [origin, across, along] = [toDevice(dx, dy), toDevice(step, 0), toDevice(0, step)];
  context.setTransform(...across, ...along, ...origin);
  context.imageSmoothingEnabled = interpolationType !== Enums.InterpolationType.NEAREST;
  context.drawImage(tile.canvas, 0, 0);
  context.setTransform(1, 0, 0, 1, 0, 0);
  return tile;
}

export function DetailOverlay({
  viewport,
  seriesId,
}: {
  viewport: StackViewport | null;
  seriesId: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const target = canvas.current;
    if (!viewport || !target) return;
    const { element } = viewport;
    let tile: Tile | null = null;
    let frame = 0;
    // The renderer draws after the camera's events: once a frame, with its last camera.
    const redraw = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        tile = draw(target, viewport, tile);
      });
    };
    const events = [
      Enums.Events.CAMERA_MODIFIED,
      Enums.Events.VOI_MODIFIED,
      Enums.Events.IMAGE_RENDERED,
    ];
    for (const event of events) element.addEventListener(event, redraw);
    // Another part covered, or shown again: the kept tile is of the pixels before.
    const leave = onCovers(() => {
      tile = null;
      redraw();
    });
    exposeDetailCanvas(seriesId, target);
    redraw();
    return () => {
      for (const event of events) element.removeEventListener(event, redraw);
      leave();
      exposeDetailCanvas(seriesId, null);
      cancelAnimationFrame(frame);
    };
  }, [viewport, seriesId]);
  return (
    <canvas
      ref={canvas}
      aria-hidden
      className="pointer-events-none absolute inset-0 size-full"
      data-guide="stack-detail"
    />
  );
}
