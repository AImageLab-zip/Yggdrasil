/**
 * The `ygg:` image loader (`docs/architecture.md` §11, docs/spikes/cs3d-loaders.md). Image IDs
 * are `ygg:<asset UUID>`, plus `?frame=<n>` for frames of a multi-frame DICOM instance. A viewer
 * registers where each asset's plaintext comes from (the host's decrypting reader); the loader
 * reads it into memory and hands Cornerstone ArrayBuffers, never a Blob, File or URL:
 *
 * - DICOM: the Part 10 buffer goes into Cornerstone's naturalized metadata store
 *   (`prefetchPart10Instance`), then `wadouri.loadImageFromNaturalizedMetadata` decodes the frame
 *   (in the decode worker for compressed transfer syntaxes). Once every frame of an instance is
 *   decoded, its pixel data leaves the store: the decoded frames (Cornerstone's cache, or
 *   a volume's voxels) are the one copy, and a frame needed again (evicted from the cache) reads
 *   the instance again.
 * - PNG and JPEG: decoded with `ImageDecoder` (`decode.ts`) into an image object, with this
 *   module's metadata provider describing its pixels.
 * - MP4 and WebM videos: each frame (`?frame=<n>`, from 1) decoded with WebCodecs
 *   (`video.ts`) from samples read by range, described like a picture.
 */
import { cache, Enums, imageLoader, metaData, type Types, utilities } from "@cornerstonejs/core";
import { prefetchPart10Instance, wadouri } from "@cornerstonejs/dicom-image-loader";
import { Enums as MetadataEnums, utilities as metadataUtilities } from "@cornerstonejs/metadata";
import type { AssetMeta } from "@yggdrasil/specs";
import { coverImage, followCovers } from "./coverEngine.ts";
import { type DecodedImage, decodeImage } from "./decode.ts";
import { checkImageSize } from "./imageSize.ts";
import { drawable } from "./largeImage.ts";
import type { StackImage } from "./stack.ts";
import { VideoFrames, type VideoSource } from "./video.ts";

export const SCHEME = "ygg";

/** Where an asset's plaintext comes from, and how to decode it. */
export interface ImageSource {
  /** `application/dicom`, `image/png`, `image/jpeg` or `image/heic`. */
  readonly mediaType: string;
  readonly read: () => Promise<Uint8Array<ArrayBuffer>>;
  /**
   * The instance's placement from its asset metadata: until the instance is downloaded, the
   * loader describes its image plane from it, so a volume can be laid out first.
   */
  readonly dicom?: AssetMeta["dicom"];
  /** A picture's size from its asset metadata: one too large is refused before it is read. */
  readonly size?: { readonly width?: number; readonly height?: number };
  /** A video's container and ranged reader: its frames are decoded from samples read by range. */
  readonly video?: VideoSource;
}

export const baseImageId = (assetId: string) => `${SCHEME}:${assetId}`;

export const imageIdOf = ({ assetId, frame }: StackImage) =>
  frame === undefined ? baseImageId(assetId) : `${baseImageId(assetId)}?frame=${frame}`;

/** The asset UUID of an image ID. */
const assetOf = (imageId: string) => imageId.slice(SCHEME.length + 1).replace(/\?.*$/, "");

const sources = new Map<string, ImageSource>();
/** How many open viewers and kept volumes registered each asset. */
const holders = new Map<string, number>();
/** Image IDs that viewers already done with an asset showed, dropped with its last release. */
const shown = new Map<string, Set<string>>();
/** Part 10 instances registered with the metadata store, by asset. */
const instances = new Map<string, Promise<void>>();
/** Assets whose Part 10 instance is in the metadata store. */
const naturalized = new Set<string>();
/** Pixel and plane metadata of decoded PNG and JPEG images, by image ID. */
const pictures = new Map<string, Record<string, unknown>>();
/** The planes of the reduced copies of images larger than a texture, by image ID. */
const planes = new Map<string, Record<string, unknown>>();
/** Frames of each instance decoded since it was registered, and decodes still running. */
const decodes = new Map<string, { readonly frames: Set<number>; running: number }>();
/** Instances whose pixel data was dropped from the metadata store once decoded. */
const released = new Set<string>();
/** Each video's decoder, by asset. */
const videos = new Map<string, VideoFrames>();

/**
 * Makes `assetId` loadable; a viewer calls this before showing its images, and `releaseAsset`
 * once when it closes. Viewers of one series share the asset (a stack opened while another
 * layout's volume is kept, `volumes.ts`): a later registration keeps the placement an earlier
 * one gave, which a volume needs for instances not yet downloaded.
 */
export function registerSource(assetId: string, source: ImageSource): void {
  holders.set(assetId, (holders.get(assetId) ?? 0) + 1);
  const dicom = source.dicom ?? sources.get(assetId)?.dicom;
  sources.set(assetId, dicom ? { ...source, dicom } : source);
}

/**
 * One viewer is done with an asset. The last one out forgets it: its source, its Part 10 instance
 * and decoded images in Cornerstone's caches, and its metadata, so plaintext does not outlive the
 * viewers. While another viewer or a kept volume still shows the asset, nothing is dropped.
 */
export function releaseAsset(assetId: string, imageIds: readonly string[]): void {
  const left = (holders.get(assetId) ?? 1) - 1;
  const ids = new Set([...(shown.get(assetId) ?? []), ...imageIds]);
  if (left > 0) {
    holders.set(assetId, left);
    shown.set(assetId, ids);
    return;
  }
  holders.delete(assetId);
  shown.delete(assetId);
  sources.delete(assetId);
  videos.get(assetId)?.close();
  videos.delete(assetId);
  instances.delete(assetId);
  naturalized.delete(assetId);
  decodes.delete(assetId);
  released.delete(assetId);
  for (const imageId of ids) {
    uncacheImage(imageId);
    pictures.delete(imageId);
    planes.delete(imageId);
  }
  metadataUtilities.clearTypedCacheData(
    MetadataEnums.MetadataModules.NATURALIZED,
    baseImageId(assetId),
  );
}

/** Slices of the volumes on screen, by image ID, and the volume each belongs to. */
const pinned = new Map<string, string>();

/**
 * Keeps the images of volume `volumeId` from Cornerstone's eviction as they load: a streaming
 * volume reads its voxels from them, and one evicted for another series' images would leave the
 * slice drawn without values. `null` lets them go.
 */
export function pinImages(imageIds: readonly string[], volumeId: string | null): void {
  for (const imageId of imageIds) {
    if (volumeId === null) pinned.delete(imageId);
    else pinned.set(imageId, volumeId);
  }
}

/** Drops an image from Cornerstone's cache, loaded or pending, if it is there. */
export function uncacheImage(imageId: string): void {
  if (cache.getImageLoadObject(imageId) || cache.getImage(imageId)) {
    cache.removeImageLoadObject(imageId, { force: true });
  }
}

/** Forgets every asset (the keys locked). */
export function releaseAll(): void {
  sources.clear();
  holders.clear();
  shown.clear();
  for (const frames of videos.values()) frames.close();
  videos.clear();
  instances.clear();
  naturalized.clear();
  decodes.clear();
  released.clear();
  pictures.clear();
  planes.clear();
  pinned.clear();
  metadataUtilities.clearCacheData();
}

function source(assetId: string): ImageSource {
  const found = sources.get(assetId);
  if (!found) throw new Error(`no source for asset ${assetId}`);
  return found;
}

/** Registers the instance's Part 10 buffer once (again after `releaseAsset`). */
export function prefetchInstance(assetId: string): Promise<void> {
  let pending = instances.get(assetId);
  if (!pending) {
    pending = (async () => {
      const part10 = await source(assetId).read();
      // An ArrayBuffer of exactly the file: a view would be copied during naturalization.
      const buffer =
        part10.byteOffset === 0 && part10.byteLength === part10.buffer.byteLength
          ? part10.buffer
          : part10.slice().buffer;
      await prefetchPart10Instance(baseImageId(assetId), buffer);
      if (sources.has(assetId)) naturalized.add(assetId);
    })();
    instances.set(assetId, pending);
    pending.catch(() => instances.delete(assetId));
  }
  return pending;
}

/**
 * Fails when the instance's frames are larger than a browser shows, before the decode worker
 * allocates them (review unconfirmed item 3: a 1 KB instance declaring 30000 × 30000 made the
 * worker's codec fail with an uncaught error, or the viewer try to draw it).
 */
function checkFrameSize(imageId: string): void {
  const pixel = metaData.get(Enums.MetadataModules.IMAGE_PIXEL, imageId) as
    | { rows?: number; columns?: number }
    | undefined;
  const { rows = 0, columns = 0 } = pixel ?? {};
  if (!(rows >= 1 && columns >= 1)) {
    throw new Error(`a ${columns} × ${rows} frame is not one the viewer decodes`);
  }
  checkImageSize(columns, rows);
}

/** Keys under which the naturalized data set holds pixel data (as Cornerstone looks them up). */
const PIXEL_KEYS = ["PixelData", "FloatPixelData", "DoubleFloatPixelData", "7FE00010", "7fe00010"];

/**
 * Drops an instance's pixel data from the metadata store once each of its frames is decoded and
 * no decode of it is running: the rest of its data set stays, for the image plane, the window
 * and the rescale.
 */
function releasePixels(assetId: string): void {
  const decoding = decodes.get(assetId);
  if (!decoding || decoding.running > 0 || !naturalized.has(assetId)) return;
  const natural = metaData.get(MetadataEnums.MetadataModules.NATURALIZED, baseImageId(assetId)) as
    | Record<string, unknown>
    | undefined;
  if (!natural) return;
  const frames = Number(natural.NumberOfFrames ?? 1) || 1;
  if (decoding.frames.size < frames) return;
  for (const key of PIXEL_KEYS) delete natural[key];
  released.add(assetId);
}

/** Puts a released instance back in the metadata store, read again from its source. */
function reacquire(assetId: string): Promise<void> {
  released.delete(assetId);
  instances.delete(assetId);
  naturalized.delete(assetId);
  decodes.delete(assetId);
  metadataUtilities.clearTypedCacheData(
    MetadataEnums.MetadataModules.NATURALIZED,
    baseImageId(assetId),
  );
  return prefetchInstance(assetId);
}

const VOI_FUNCTIONS: ReadonlySet<unknown> = new Set(Object.values(Enums.VOILUTFunctionType));

/**
 * The VOI LUT function Cornerstone windows an image with. One it does not know makes the stack
 * viewport throw once the image is decoded: the image shows without a window and the viewport
 * never says it changed image. (The DICOM loader takes the first element of VOI LUT Function,
 * which the naturalized data set gives as a string: its first letter.) The instance's own value
 * when Cornerstone knows it, else LINEAR, the default of PS3.3 C.11.2.1.3.
 */
export function voiFunction(loaded: unknown, stated: unknown): Enums.VOILUTFunctionType {
  if (VOI_FUNCTIONS.has(loaded)) return loaded as Enums.VOILUTFunctionType;
  const [value] = [stated].flat();
  const name = typeof value === "string" ? value.trim().toUpperCase() : value;
  return VOI_FUNCTIONS.has(name)
    ? (name as Enums.VOILUTFunctionType)
    : Enums.VOILUTFunctionType.LINEAR;
}

async function loadDicom(imageId: string, options: Record<string, unknown>) {
  const assetId = assetOf(imageId);
  await (released.has(assetId) ? reacquire(assetId) : prefetchInstance(assetId));
  checkFrameSize(imageId);
  let decoding = decodes.get(assetId);
  if (!decoding) {
    decoding = { frames: new Set(), running: 0 };
    decodes.set(assetId, decoding);
  }
  decoding.running++;
  try {
    const image = (await wadouri.loadImageFromNaturalizedMetadata(imageId, options)
      .promise) as Types.IImage;
    const natural = metaData.get(MetadataEnums.MetadataModules.NATURALIZED, baseImageId(assetId)) as
      | { VOILUTFunction?: unknown }
      | undefined;
    image.voiLUTFunction = voiFunction(image.voiLUTFunction, natural?.VOILUTFunction);
    decoding.frames.add(frameOf(imageId) ?? 1);
    return image;
  } finally {
    decoding.running--;
    if (decodes.get(assetId) === decoding) releasePixels(assetId);
  }
}

/** A video's decoder, made on first use. */
function videoFrames(assetId: string): VideoFrames {
  let frames = videos.get(assetId);
  if (!frames) {
    const video = source(assetId).video;
    if (!video) throw new Error(`asset ${assetId} is not a video`);
    frames = new VideoFrames(video);
    videos.set(assetId, frames);
  }
  return frames;
}

/** A video's track (frame times, size, codec), read from its container's index. */
export const videoTrackOf = (assetId: string) => videoFrames(assetId).track;

async function loadVideoFrame(imageId: string): Promise<Types.IImage> {
  const decoded = await videoFrames(assetOf(imageId)).frame((frameOf(imageId) ?? 1) - 1);
  pictures.set(imageId, pictureModules(decoded));
  return pictureImage(imageId, decoded);
}

async function loadPicture(imageId: string): Promise<Types.IImage> {
  const { mediaType, read, size } = source(assetOf(imageId));
  if (size?.width && size.height) checkImageSize(size.width, size.height);
  const decoded = await decodeImage(await read(), mediaType);
  pictures.set(imageId, pictureModules(decoded));
  return pictureImage(imageId, decoded);
}

/**
 * Metadata of a decoded picture. No pixel spacing and no patient orientation: the image plane
 * keeps Cornerstone's defaults (1 per pixel), which it flags as `usingDefaultValues`, so viewers
 * know there are no millimetres.
 */
function pictureModules({ width, height, samples, pixels }: DecodedImage): Record<string, unknown> {
  const bits = pixels instanceof Uint16Array ? 16 : 8;
  return {
    [Enums.MetadataModules.IMAGE_PIXEL]: {
      samplesPerPixel: samples,
      photometricInterpretation: samples === 1 ? "MONOCHROME2" : "RGB",
      rows: height,
      columns: width,
      bitsAllocated: bits,
      bitsStored: bits,
      highBit: bits - 1,
      pixelRepresentation: 0,
    },
    [Enums.MetadataModules.IMAGE_PLANE]: { rows: height, columns: width },
    [Enums.MetadataModules.GENERAL_SERIES]: { modality: "OT" },
  };
}

function pictureImage(imageId: string, { width, height, pixels, samples }: DecodedImage) {
  const voxelManager = utilities.VoxelManager.createImageVoxelManager({
    scalarData: pixels,
    width,
    height,
    numberOfComponents: samples,
  });
  const color = samples === 3;
  const { min, max } = color ? { min: 0, max: 255 } : utilities.getMinMax(pixels);
  return {
    imageId,
    dataType: pixels instanceof Uint16Array ? "Uint16Array" : "Uint8Array",
    color,
    rgba: false,
    numberOfComponents: samples,
    rows: height,
    columns: width,
    height,
    width,
    columnPixelSpacing: 1,
    rowPixelSpacing: 1,
    intercept: 0,
    slope: 1,
    invert: false,
    minPixelValue: min,
    maxPixelValue: max,
    windowCenter: color ? 128 : (min + max) / 2,
    windowWidth: color ? 256 : Math.max(max - min, 1),
    voiLUTFunction: Enums.VOILUTFunctionType.LINEAR,
    sizeInBytes: pixels.byteLength,
    getPixelData: () => pixels,
    getCanvas: () => {
      throw new Error("pictures render through WebGL only");
    },
    voxelManager,
  } as unknown as Types.IImage;
}

/**
 * The image plane of a DICOM instance not yet downloaded, from its asset metadata: what a volume
 * needs to sort its slices and space them (`specs/geometry/volume-v1.md` §3). A frame (`frame`,
 * 1-based) of an enhanced multi-frame instance is placed by its `framePositions` entry. Once the
 * instance is in the metadata store, its own data set answers instead.
 */
function plannedPlane(
  assetId: string,
  frame: number | undefined,
): Record<string, unknown> | undefined {
  const dicom = sources.get(assetId)?.dicom;
  if (naturalized.has(assetId) || !dicom) return;
  const { imageOrientationPatient, rows, columns, framePositions } = dicom;
  const imagePositionPatient = framePositions
    ? framePositions[(frame ?? 1) - 1]
    : frame === undefined
      ? dicom.imagePositionPatient
      : undefined;
  if (!imagePositionPatient || !imageOrientationPatient) return;
  const [rowSpacing = 1, columnSpacing = 1] = dicom.pixelSpacing ?? [];
  return {
    imagePositionPatient,
    imageOrientationPatient,
    rowCosines: imageOrientationPatient.slice(0, 3),
    columnCosines: imageOrientationPatient.slice(3),
    pixelSpacing: [rowSpacing, columnSpacing],
    rowPixelSpacing: rowSpacing,
    columnPixelSpacing: columnSpacing,
    rows,
    columns,
  };
}

/** The frame number of an image ID (`?frame=<n>`), undefined for an instance's only image. */
function frameOf(imageId: string): number | undefined {
  const match = /\?frame=(\d+)$/.exec(imageId);
  return match ? Number(match[1]) : undefined;
}

/**
 * An image of the `ygg:` scheme that could not be read or decoded. The viewers show it (through
 * Cornerstone's `IMAGE_LOAD_ERROR`); `cause` is what failed.
 */
export class FrameLoadError extends Error {
  readonly imageId: string;
  constructor(imageId: string, cause: unknown) {
    super(`${imageId} did not load: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.name = "FrameLoadError";
    this.imageId = imageId;
  }
}

/**
 * Cornerstone's cache keeps a promise chained on each image's load that re-throws a failure and
 * that nothing awaits, so a frame that fails to load is also an unhandled rejection. The viewers
 * already report it: this listener marks those rejections handled, and only those.
 */
export function quietFrameLoadErrors(event: PromiseRejectionEvent): void {
  if (event.reason instanceof FrameLoadError) {
    event.preventDefault();
    console.warn(event.reason.message);
  }
}

/** Registers the scheme and the pictures' metadata provider; once per page. */
export function registerYggLoader(): void {
  imageLoader.registerImageLoader(SCHEME, (imageId, options) => {
    const load = async () => {
      const { mediaType } = source(assetOf(imageId));
      const decoded = await (mediaType === "application/dicom"
        ? loadDicom(imageId, options ?? {})
        : mediaType.startsWith("video/")
          ? loadVideoFrame(imageId)
          : loadPicture(imageId));
      // Its covered parts go black before anything draws or reads it.
      coverImage(imageId, assetOf(imageId), (frameOf(imageId) ?? 1) - 1, decoded);
      const { image, plane } = drawable(decoded);
      // The copy of an image larger than a texture answers its own plane from now on.
      if (plane) planes.set(imageId, plane);
      const volumeId = pinned.get(imageId);
      if (volumeId !== undefined) image.sharedCacheKey = volumeId;
      return image;
    };
    const promise = load().catch((error: unknown) => {
      throw new FrameLoadError(imageId, error);
    });
    return { promise };
  });
  followCovers();
  if (typeof window !== "undefined") {
    window.addEventListener("unhandledrejection", quietFrameLoadErrors);
  }
  metaData.addProvider((type: string, imageId: string) => {
    if (!imageId.startsWith(`${SCHEME}:`)) return undefined;
    if (type === Enums.MetadataModules.IMAGE_PLANE) {
      const reduced = planes.get(imageId);
      if (reduced) return reduced;
      const planned = plannedPlane(assetOf(imageId), frameOf(imageId));
      if (planned) return planned;
    }
    return pictures.get(imageId)?.[type];
  }, 10_000);
}
