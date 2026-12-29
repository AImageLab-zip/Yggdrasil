/**
 * Cornerstone volumes for the volume viewer (`specs/geometry/volume-v1.md`,
 * docs/architecture.md §11):
 *
 * - a DICOM series becomes a streaming volume over its `ygg:` images (the frames of enhanced
 *   multi-frame instances included). Its layout comes from the assets' metadata (the loader
 *   describes the planes of instances not yet downloaded), so only the first, middle and last
 *   instances are fetched before the views appear; the others stream in.
 * - a NIfTI or NRRD file is decrypted, read in `volume.worker.ts` and becomes a local volume.
 */
import {
  cache,
  Enums,
  imageLoadPoolManager,
  metaData,
  type Types,
  volumeLoader,
} from "@cornerstonejs/core";
import type { ViewerAsset, ViewerData } from "@yggdrasil/plugin-api";
import type { VolumeGeometry } from "@yggdrasil/specs";
import { coverImage } from "./coverEngine.ts";
import { dicomVolume, type NotAVolume } from "./geometry.ts";
import {
  baseImageId,
  imageIdOf,
  pinImages,
  prefetchInstance,
  registerSource,
  releaseAsset,
  uncacheImage,
} from "./loader.ts";
import type { VolumeReply, VolumeRequest } from "./volume.worker.ts";
import { outOfMemory, readVolumeLayout, type Scalars } from "./volumeFile.ts";
import { holdVolume, letGoVolume, maxVolumeSide, textureRelease } from "./volumeMemory.ts";

export interface Volume {
  readonly volumeId: string;
  /** The series' canonical geometry (`specs/geometry/volume-v1.md`), computed by our code. */
  readonly geometry: VolumeGeometry;
  /** Its dimensions and the bytes of its voxels in memory. */
  readonly size: VolumeSize;
  /** The DICOM Modality; undefined for NIfTI and NRRD, which do not record one. */
  readonly modality?: string;
  /**
   * The values are Hounsfield units: a DICOM CT series, or a NIfTI or NRRD file whose voxels read
   * as such (`voxelRange`). CT window presets and the 3D view's bone window apply.
   */
  readonly hounsfield: boolean;
  /**
   * The initial window of a NIfTI or NRRD file (DICOM has its own; `voxelRange`).
   */
  readonly range?: Types.VOIRange;
  /**
   * The volume's value range, its highest value less its lowest (undefined: not known yet, as
   * while DICOM slices stream in): region grow's tolerance follows it on images that are not a CT.
   */
  readonly span: () => number | undefined;
  /** How many volumes the file holds (a 4D NIfTI file's, volume-v1.md §7); 1 for DICOM. */
  readonly volumes: number;
  /** Settles once every slice is in (DICOM slices stream in after the views appear). */
  readonly loaded: Promise<void>;
  /**
   * Requests again only the slices that failed to load (a lost connection), once the others are
   * in. Settles when they have been tried; undefined when none is missing or slices still stream
   * in. Local (NIfTI, NRRD) volumes load whole and have none to retry.
   */
  refetch?(): Promise<void> | undefined;
  /** Drops the volume, its images and the decrypted instances. */
  release(): void;
  /**
   * Releases the volume and keeps it from the next viewer: its views failed after it loaded, so
   * the next attempt loads it afresh. It goes once no viewer holds it.
   */
  discard(): void;
}

export type VolumeErrorCode =
  | NotAVolume
  | "format"
  | "unsupported"
  | "geometry"
  /** More than the 2 GiB of voxels a file may hold. */
  | "too-large"
  /** Larger than the graphics card, or the browser for it, draws. */
  | "graphics"
  /** No memory for it, in the page or on the graphics card. */
  | "memory";

/** A volume's size, for the reader of a scan that cannot be shown. */
export interface VolumeSize {
  readonly dimensions: readonly number[];
  readonly bytes: number;
}

export class VolumeLoadError extends Error {
  constructor(
    readonly code: VolumeErrorCode,
    readonly size?: VolumeSize,
  ) {
    super(`not a volume: ${code}${size ? ` (${size.dimensions.join(" × ")} voxels)` : ""}`);
    this.name = "VolumeLoadError";
  }
}

let volumes = 0;

/** A loaded volume, and what its last viewer frees once no view draws it. */
interface Loaded extends Omit<Volume, "discard"> {
  freeTexture(): void;
}

/** How long a volume no viewer shows is kept, for the viewer of another layout to take it. */
export const KEEP_VOLUME_MS = 30_000;

/**
 * Volumes loaded, by series assets and volume, with how many viewers hold each: a layout change
 * (mpr to mpr-3d) or a hanging protocol's cells take the volume already decrypted rather than
 * reading it again. One no viewer holds is released after `KEEP_VOLUME_MS`, when another volume
 * starts loading, or when the keys lock ({@link forgetVolumeFiles}); one still loading stops there,
 * so paging through patients never loads more than the last. Plaintext in memory only.
 */
const shared = new Map<
  string,
  {
    readonly promise: Promise<Loaded>;
    /** Stops the load. */
    readonly stop: AbortController;
    users: number;
    timer?: ReturnType<typeof setTimeout>;
    /** Taken out of the map by a failed viewer: released when its last viewer is. */
    discarded?: boolean;
    /** Released while viewers still held it (the keys locked): the last one frees its texture. */
    dropped?: boolean;
  }
>();

function drop(key: string): void {
  const entry = shared.get(key);
  if (!entry) return;
  shared.delete(key);
  clearTimeout(entry.timer);
  entry.stop.abort();
  void entry.promise.then(
    (volume) => {
      volume.release();
      entry.dropped = true;
      if (entry.users === 0) volume.freeTexture();
    },
    () => undefined,
  );
}

/**
 * Loads a series' assets (one volume: the assets of one of a DICOM series' volumes, or `volume`
 * of a 4D NIfTI file, volume-v1.md §7) for display, or takes it from a viewer that loaded it.
 * Each caller releases its own; the volume goes once the last has and a while has passed. A viewer
 * that closes before its volume is in says so with `left`, and gets an error.
 */
export async function loadVolume(
  assets: ViewerData["assets"],
  read: ViewerData["read"],
  volume = 0,
  left?: AbortSignal,
): Promise<Volume> {
  const key = `${assets.map(({ id }) => id).join(",")}#${volume}`;
  let entry = shared.get(key);
  if (!entry) {
    // Another volume: the ones no viewer holds go now rather than after their delay.
    for (const [other, held] of shared) if (held.users === 0) drop(other);
    const stop = new AbortController();
    entry = { promise: loadFresh(assets, read, volume, stop.signal), stop, users: 0 };
    shared.set(key, entry);
  }
  const held = entry;
  clearTimeout(held.timer);
  held.users++;
  let loaded: Loaded | undefined;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    left?.removeEventListener("abort", release);
    held.users--;
    if (held.users > 0) return;
    if (loaded && (held.discarded || held.dropped)) {
      if (held.discarded) loaded.release();
      loaded.freeTexture();
      return;
    }
    if (shared.get(key) !== held) return;
    held.timer = setTimeout(() => {
      if (held.users === 0 && shared.get(key) === held) drop(key);
    }, KEEP_VOLUME_MS);
  };
  if (left?.aborted) release();
  else left?.addEventListener("abort", release);
  try {
    loaded = await held.promise;
    left?.throwIfAborted();
  } catch (error) {
    if (!released && shared.get(key) === held) shared.delete(key);
    release();
    throw error;
  }
  left?.removeEventListener("abort", release);
  return {
    ...loaded,
    release,
    discard() {
      if (released) return;
      if (shared.get(key) === held) {
        shared.delete(key);
        held.discarded = true;
      }
      release();
    },
  };
}

async function loadFresh(
  assets: ViewerData["assets"],
  read: ViewerData["read"],
  volume: number,
  stop: AbortSignal,
): Promise<Loaded> {
  const [first] = assets;
  if (first?.meta.format === "dicom") return dicom(assets, read);
  if (!first || assets.length !== 1) throw new VolumeLoadError("format");
  return local(first, read, volume, stop);
}

/** Bytes per voxel of the arrays Cornerstone keeps slices in. */
const VOXEL_BYTES: Readonly<Record<string, number>> = {
  Uint8Array: 1,
  Int8Array: 1,
  Uint16Array: 2,
  Int16Array: 2,
  Float32Array: 4,
};

/** Holds the memory of volume `volumeId`, or fails when it cannot be shown at that size. */
function hold(volumeId: string, dimensions: readonly number[], voxelBytes: number): VolumeSize {
  const size = { dimensions, bytes: dimensions.reduce((a, b) => a * b, voxelBytes) };
  if (Math.max(...dimensions) > maxVolumeSide()) throw new VolumeLoadError("graphics", size);
  if (!holdVolume(volumeId, size.bytes)) throw new VolumeLoadError("memory", size);
  return size;
}

/** The parts of Cornerstone's streaming volume that a retry of its failed slices uses. */
interface StreamingVolume {
  readonly imageIds: readonly string[];
  readonly cachedFrames: readonly unknown[];
  framesProcessed: number;
  readonly loadStatus: { loaded: boolean; loading: boolean; callbacks: (() => void)[] };
  callLoadImage(imageId: string, index: number, options: unknown): Promise<unknown> | undefined;
  getLoaderImageOptions(imageId: string): unknown;
}

/**
 * Requests the slices of a loaded streaming volume that are not in (failed), as Cornerstone's
 * own load does, and settles once they have been tried (`Volume.refetch`). The slices in stay.
 */
export function refetchMissing(volumeId: string): Promise<void> | undefined {
  const volume = cache.getVolume(volumeId) as unknown as StreamingVolume | undefined;
  if (!volume?.loadStatus?.loaded || volume.loadStatus.loading) return undefined;
  const missing = volume.imageIds.flatMap((imageId, index) =>
    volume.cachedFrames[index] === Enums.ImageQualityStatus.FULL_RESOLUTION
      ? []
      : [{ imageId, index }],
  );
  if (missing.length === 0) return undefined;
  // Cornerstone counts a failed slice as processed: counted again, the load completes again
  // (and calls its callbacks) once each has loaded or failed once more.
  volume.framesProcessed -= missing.length;
  volume.loadStatus.loaded = false;
  volume.loadStatus.loading = true;
  const done = new Promise<void>((resolve) => volume.loadStatus.callbacks.push(resolve));
  for (const { imageId, index } of missing) {
    imageLoadPoolManager.addRequest(
      async () => {
        await volume.callLoadImage(imageId, index, volume.getLoaderImageOptions(imageId));
      },
      Enums.RequestType.Prefetch,
      { volumeId },
      0,
    );
  }
  return done;
}

async function dicom(assets: readonly ViewerAsset[], read: ViewerData["read"]): Promise<Loaded> {
  const layout = dicomVolume(assets);
  if (!layout.ok) throw new VolumeLoadError(layout.reason);
  for (const { id, meta } of assets) {
    registerSource(id, { mediaType: meta.mediaType, read: () => read(id), dicom: meta.dicom });
  }
  // A multi-frame instance's frames are slices of their own (`?frame=`).
  const { order, slices } = layout;
  const imageIds = slices.map(imageIdOf);
  const volumeId = `cornerstoneStreamingImageVolume:ygg-${++volumes}`;
  const release = () => {
    if (cache.getVolume(volumeId)) cache.removeVolumeLoadObject(volumeId);
    pinImages(imageIds, null);
    letGoVolume(volumeId);
    for (const { id } of assets) {
      const own = imageIds.filter((_, k) => order[k] === id);
      releaseAsset(id, [...new Set([baseImageId(id), ...own])]);
    }
  };
  try {
    // The volume's pixel format, window and rescale come from these instances' data sets.
    const sampled = new Set([order[0], order[order.length >> 1], order.at(-1)]);
    await Promise.all([...sampled].map((id) => (id ? prefetchInstance(id) : undefined)));
    const volume = await volumeLoader.createAndCacheVolume(volumeId, { imageIds });
    const size = hold(
      volumeId,
      layout.geometry.dimensions,
      VOXEL_BYTES[volume.dataType ?? ""] ?? 4,
    );
    // On screen, its slices are not Cornerstone's to evict for other images.
    pinImages(imageIds, volumeId);
    const loaded = new Promise<void>((resolve) => {
      (volume as unknown as { load(done: () => void): void }).load(resolve);
    });
    const series = metaData.get(Enums.MetadataModules.GENERAL_SERIES, imageIds[0] ?? "");
    const modality = series?.modality as string | undefined;
    return {
      volumeId,
      size,
      geometry: layout.geometry,
      modality,
      refetch: () => refetchMissing(volumeId),
      hounsfield: modality === "CT",
      span: () => {
        // The lowest and highest values of the slices in so far.
        const [lower, upper] = cache.getVolume(volumeId)?.voxelManager?.getRange?.() ?? [];
        return lower !== undefined && upper !== undefined ? upper - lower : undefined;
      },
      volumes: 1,
      loaded,
      release,
      freeTexture: textureRelease(volumeId),
    };
  } catch (error) {
    release();
    throw error;
  }
}

/** Files of several volumes kept for switching between them, up to this size. */
export const KEPT_FILE_BYTES = 512 * 1024 * 1024;

/**
 * The latest file of several volumes (a 4D NIfTI) read, decrypted, so that switching to another
 * of its volumes reads it from memory instead of decrypting it again. One file; plaintext in
 * memory only, dropped with {@link forgetVolumeFiles} when the keys lock.
 */
let kept: { readonly id: string; readonly bytes: Uint8Array<ArrayBuffer> } | undefined;

/** Drops the kept file and every volume loaded (the keys locked). */
export function forgetVolumeFiles(): void {
  kept = undefined;
  for (const key of [...shared.keys()]) drop(key);
}

async function local(
  asset: ViewerAsset,
  read: ViewerData["read"],
  index: number,
  stop: AbortSignal,
): Promise<Loaded> {
  // No colon: slices are named `${volumeId}_slice_${k}`, and Cornerstone reads a colon in an
  // image ID as a loader scheme (docs/spikes/cs3d-loaders.md).
  const volumeId = `ygg-volume-${++volumes}`;
  let size: VolumeSize | undefined;
  try {
    const bytes = kept?.id === asset.id ? kept.bytes : await read(asset.id);
    stop.throwIfAborted();
    // From the header alone; a file it cannot be read from fails in the worker, which says why.
    const layout = await readVolumeLayout(bytes, asset.meta.format).catch(() => undefined);
    if (layout) {
      const { dimensions } = layout.geometry;
      // Refused before it is inflated: voxels wider than a float are kept as floats.
      const voxelBytes = Math.min(4, layout.voxelBytes);
      size = { dimensions, bytes: dimensions.reduce((a, b) => a * b, layout.voxelBytes) };
      hold(volumeId, dimensions, voxelBytes);
    }
    // A volume the file does not hold (an address kept from another file, or typed): its first.
    const shown = layout && index >= layout.volumes ? 0 : index;
    const { geometry, scalars, volumes, ...values } = await voxelsOf(asset, bytes, shown, {
      keep: (layout?.volumes ?? 1) > 1 && bytes.byteLength <= KEPT_FILE_BYTES,
      stop,
    });
    size = hold(volumeId, geometry.dimensions, scalars.BYTES_PER_ELEMENT);
    return cached(volumeId, asset, geometry, scalars, { ...values, volumes, size });
  } catch (error) {
    letGoVolume(volumeId);
    if (outOfMemory(error)) throw new VolumeLoadError("memory", size);
    if (error instanceof VolumeLoadError && error.code === "too-large" && size) {
      throw new VolumeLoadError(error.code, size);
    }
    throw error;
  }
}

/** Volume `index` of a decrypted file, read in the worker; with `keep` the file stays in `kept`. */
async function voxelsOf(
  asset: ViewerAsset,
  bytes: Uint8Array<ArrayBuffer>,
  index: number,
  { keep, stop }: { readonly keep: boolean; readonly stop: AbortSignal },
) {
  const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  // The worker takes the buffer it parses: a file kept for switching goes as a copy.
  const reply = await parse(
    {
      bytes: whole && !keep ? bytes.buffer : bytes.slice().buffer,
      format: asset.meta.format,
      volume: index,
    },
    stop,
  );
  if (!reply.ok) {
    console.error(reply.message);
    throw new VolumeLoadError(reply.code as VolumeErrorCode);
  }
  if (keep) kept = { id: asset.id, bytes };
  const { volume, range, window, hounsfield } = reply;
  return { ...volume, range, window, hounsfield };
}

/** The voxels as a volume in Cornerstone's cache. */
function cached(
  volumeId: string,
  asset: ViewerAsset,
  geometry: VolumeGeometry,
  scalars: Scalars,
  values: Pick<VolumeReply & { ok: true }, "range" | "window" | "hounsfield"> & {
    readonly volumes: number;
    readonly size: VolumeSize;
  },
): Loaded {
  const { dimensions, spacing, origin, direction } = geometry;
  const bits = scalars.BYTES_PER_ELEMENT * 8;
  const volume = volumeLoader.createLocalVolume(volumeId, {
    dimensions,
    spacing,
    origin,
    direction: direction.flat() as Types.Mat3,
    scalarData: scalars,
    metadata: {
      BitsAllocated: bits,
      BitsStored: bits,
      HighBit: bits - 1,
      SamplesPerPixel: 1,
      PhotometricInterpretation: "MONOCHROME2",
      PixelRepresentation: scalars instanceof Uint8Array || scalars instanceof Uint16Array ? 0 : 1,
      Modality: "OT",
      ImageOrientationPatient: direction.flat().slice(0, 6),
      PixelSpacing: [spacing[1], spacing[0]],
      FrameOfReferenceUID: `2.25.${BigInt(`0x${asset.id.replaceAll("-", "")}`)}`,
      Columns: dimensions[0],
      Rows: dimensions[1],
      voiLut: [],
      VOILUTFunction: "LINEAR",
    } as unknown as Types.Metadata,
  });
  // A local volume's texture is uploaded only for frames marked as changed.
  (volume as unknown as { invalidate(): void }).invalidate();
  const { imageIds } = volume;
  // Its covered parts, slice by slice, before a view draws it.
  imageIds.forEach((imageId, k) => {
    const image = cache.getImage(imageId);
    if (image) coverImage(imageId, asset.id, k, image);
  });
  const { range, window, hounsfield, volumes, size } = values;
  const [lower, upper] = window;
  return {
    volumeId,
    size,
    geometry,
    range: { lower, upper: Math.max(upper, lower + 1) },
    hounsfield,
    span: () => range[1] - range[0],
    volumes,
    loaded: Promise.resolve(),
    release() {
      if (cache.getVolume(volumeId)) cache.removeVolumeLoadObject(volumeId);
      for (const imageId of imageIds) uncacheImage(imageId);
      letGoVolume(volumeId);
    },
    freeTexture: textureRelease(volumeId),
  };
}

/**
 * Reads a decrypted file in a worker; the buffer is transferred there and the voxels back. The
 * worker ends with `stop`, and with it what it holds.
 */
function parse(request: VolumeRequest, stop: AbortSignal): Promise<VolumeReply> {
  const worker = new Worker(new URL("./volume.worker.ts", import.meta.url), {
    type: "module",
    name: "ygg volume reader",
  });
  return new Promise<VolumeReply>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<VolumeReply>) => resolve(event.data);
    worker.onerror = (event) => reject(new Error(event.message));
    stop.addEventListener("abort", () => reject(stop.reason));
    worker.postMessage(request, [request.bytes]);
  }).finally(() => worker.terminate());
}
