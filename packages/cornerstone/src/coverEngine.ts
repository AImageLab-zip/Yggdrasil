/**
 * Covers on Cornerstone's images (`covers.ts`). The loader hands every image it decoded to
 * {@link coverImage} before anything draws or reads it, so no frame of an uncovered picture is ever
 * on screen; when a series' boxes change, the images in the cache change in place and the views
 * that show them draw again, camera and window as they were.
 */
import { cache, Enums, eventTarget, getRenderingEngines, type Types } from "@cornerstonejs/core";
import { CoveredPixels, coversOn, onCovers } from "./covers.ts";
import { redrawReduced, storedImage } from "./largeImage.ts";

type Pixels = ConstructorParameters<typeof CoveredPixels>[0];

/** The images covered so far, by image ID: which file and frame (or slice) each is. */
const places = new Map<string, { readonly assetId: string; readonly at: number }>();
const painted = new WeakMap<Types.IImage, CoveredPixels>();

/** Blacks out what covers frame `at` of `assetId` in its decoded `image`. */
export function coverImage(
  imageId: string,
  assetId: string,
  at: number,
  image: Types.IImage,
): boolean {
  places.set(imageId, { assetId, at });
  const boxes = coversOn(assetId, at);
  let covered = painted.get(image);
  if (!covered) {
    if (boxes.length === 0) return false;
    const { columns, rows } = image;
    const pixels = image.getPixelData() as Pixels;
    covered = new CoveredPixels(
      pixels,
      columns,
      rows,
      Math.max(1, Math.round(pixels.length / (columns * rows))),
      image.invert === true,
    );
    painted.set(image, covered);
  }
  return covered.paint(boxes);
}

/** Forgets an image dropped from the cache. */
export function uncoverImage(imageId: string): void {
  places.delete(imageId);
}

/** The parts of a Cornerstone volume a changed slice needs. */
interface TexturedVolume {
  readonly imageIds: readonly string[];
  readonly vtkOpenGLTexture?: { setUpdatedFrame(frame: number): void };
  readonly imageData?: { modified(): void };
}

function repaint(assetIds: ReadonlySet<string>): void {
  const changed = new Set<string>();
  for (const [imageId, { assetId, at }] of places) {
    if (!assetIds.has(assetId)) continue;
    const drawn = cache.getImage(imageId);
    if (!drawn) continue;
    const whole = storedImage(drawn)?.image ?? drawn;
    if (!coverImage(imageId, assetId, at, whole)) continue;
    if (whole !== drawn) redrawReduced(drawn);
    changed.add(imageId);
  }
  if (changed.size === 0) return;
  for (const volume of cache.getVolumes() as unknown as TexturedVolume[]) {
    let any = false;
    volume.imageIds.forEach((imageId, frame) => {
      if (!changed.has(imageId)) return;
      volume.vtkOpenGLTexture?.setUpdatedFrame(frame);
      any = true;
    });
    if (any) volume.imageData?.modified();
  }
  for (const engine of getRenderingEngines() ?? []) {
    for (const viewport of engine.getViewports()) {
      const stack = viewport as Partial<Types.IStackViewport> & {
        renderImageObject?(image: Types.IImage): void;
      };
      const shown = stack.getCornerstoneImage?.();
      if (shown && stack.renderImageObject && changed.has(shown.imageId)) {
        stack.renderImageObject(shown);
      }
      viewport.render();
    }
  }
}

/** Follows the covers for as long as the page lives; once, as the loader is registered. */
export function followCovers(): void {
  onCovers(repaint);
  const dropped = ((event: CustomEvent<{ imageId?: string }>) => {
    if (event.detail?.imageId) uncoverImage(event.detail.imageId);
  }) as EventListener;
  eventTarget.addEventListener(Enums.Events.IMAGE_CACHE_IMAGE_REMOVED, dropped);
}
