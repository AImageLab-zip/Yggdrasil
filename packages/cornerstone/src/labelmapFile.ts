/**
 * Labelmap files (`specs/geometry/volume-v1.md` §6): a mask on a volume's canonical geometry as a
 * gzipped single-file NIfTI-1 image (`nifti+gzip`), uint8 or uint16, whose sform and qform are the
 * geometry's RAS affine. Reading checks the file against the target's geometry, as §6 requires of
 * readers. Plaintext stays in memory (streams, never a Blob). No Cornerstone import: the host
 * imports this module (`@yggdrasil/cornerstone/labelmap`) to save and load masks.
 */
import type { AssetMeta, VolumeGeometry } from "@yggdrasil/specs";
import { EPS_DIR, epsMm, type Vec3 } from "./geometry.ts";
import { readVolumeFile, VolumeFileError } from "./volumeFile.ts";

export type LabelmapFileErrorCode =
  /** Not a NIfTI file, or not one this reader reads. */
  | "format"
  /** Not uint8 or uint16 voxels without scaling. */
  | "datatype"
  /** The dimensions or the affine differ from the target's geometry (§6). */
  | "geometry";

export class LabelmapFileError extends Error {
  // A plain field, not a parameter property: Node's type stripping runs this module as is.
  readonly code: LabelmapFileErrorCode;

  constructor(code: LabelmapFileErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "LabelmapFileError";
  }
}

export interface LabelmapData {
  readonly geometry: VolumeGeometry;
  /** Voxel values, i fastest; 0 is background. */
  readonly voxels: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;
}

const HEADER = 348;
const VOX_OFFSET = 352;

/** RAS ↔ LPS (§4). */
const flip = (v: Vec3): Vec3 => [-v[0], -v[1], v[2]];

/**
 * The NIfTI quaternion (b, c, d) and qfac of a rotation given by its columns (nifti1_io's
 * `mat44_to_quatern` for an orthonormal matrix): a left-handed matrix gets qfac −1 and its third
 * column negated first.
 */
export function quaternionOf(columns: readonly [Vec3, Vec3, Vec3]): {
  quatern: Vec3;
  qfac: 1 | -1;
} {
  const [c0, c1, c2] = columns;
  const det =
    c0[0] * (c1[1] * c2[2] - c2[1] * c1[2]) -
    c1[0] * (c0[1] * c2[2] - c2[1] * c0[2]) +
    c2[0] * (c0[1] * c1[2] - c1[1] * c0[2]);
  const qfac = det < 0 ? -1 : 1;
  const third: Vec3 = qfac < 0 ? [-c2[0], -c2[1], -c2[2]] : c2;
  // r(row, column), 1-based as in nifti1_io.
  const m = [c0, c1, third];
  const r = (row: number, column: number) => m[column - 1]?.[row - 1] ?? 0;
  let a = r(1, 1) + r(2, 2) + r(3, 3) + 1;
  let b: number;
  let c: number;
  let d: number;
  if (a > 0.5) {
    a = 0.5 * Math.sqrt(a);
    b = (0.25 * (r(3, 2) - r(2, 3))) / a;
    c = (0.25 * (r(1, 3) - r(3, 1))) / a;
    d = (0.25 * (r(2, 1) - r(1, 2))) / a;
  } else {
    const xd = 1 + r(1, 1) - (r(2, 2) + r(3, 3));
    const yd = 1 + r(2, 2) - (r(1, 1) + r(3, 3));
    const zd = 1 + r(3, 3) - (r(1, 1) + r(2, 2));
    if (xd > 1) {
      b = 0.5 * Math.sqrt(xd);
      c = (0.25 * (r(1, 2) + r(2, 1))) / b;
      d = (0.25 * (r(1, 3) + r(3, 1))) / b;
      a = (0.25 * (r(3, 2) - r(2, 3))) / b;
    } else if (yd > 1) {
      c = 0.5 * Math.sqrt(yd);
      b = (0.25 * (r(1, 2) + r(2, 1))) / c;
      d = (0.25 * (r(2, 3) + r(3, 2))) / c;
      a = (0.25 * (r(1, 3) - r(3, 1))) / c;
    } else {
      d = 0.5 * Math.sqrt(zd);
      b = (0.25 * (r(1, 3) + r(3, 1))) / d;
      c = (0.25 * (r(2, 3) + r(3, 2))) / d;
      a = (0.25 * (r(2, 1) - r(1, 2))) / d;
    }
    if (a < 0) [b, c, d] = [-b, -c, -d];
  }
  return { quatern: [b, c, d], qfac };
}

/** The NIfTI-1 header of a mask (§6), up to its voxels. */
function labelmapHeader(data: LabelmapData): Uint8Array<ArrayBuffer> {
  const { geometry, voxels } = data;
  const { dimensions, spacing, origin, direction } = geometry;
  if (voxels.length !== dimensions[0] * dimensions[1] * dimensions[2]) {
    throw new RangeError("the voxels do not fill the geometry");
  }
  const wide = voxels instanceof Uint16Array;
  const out = new Uint8Array(VOX_OFFSET);
  const view = new DataView(out.buffer);
  const f32 = (at: number, value: number) => {
    view.setFloat32(at, value, true);
  };
  const i16 = (at: number, value: number) => {
    view.setInt16(at, value, true);
  };
  view.setInt32(0, HEADER, true);
  for (const [i, n] of [3, ...dimensions, 1, 1, 1, 1].entries()) i16(40 + 2 * i, n);
  i16(70, wide ? 512 : 2);
  i16(72, wide ? 16 : 8);
  const axes = direction.map((d) => flip(d)) as [Vec3, Vec3, Vec3];
  const { quatern, qfac } = quaternionOf(axes);
  for (const [i, v] of [qfac, ...spacing, 0, 0, 0, 0].entries()) f32(76 + 4 * i, v);
  f32(108, VOX_OFFSET);
  f32(112, 1);
  f32(116, 0);
  // Millimetres; no time unit.
  view.setUint8(123, 2);
  i16(252, 1);
  i16(254, 1);
  for (const [i, v] of quatern.entries()) f32(256 + 4 * i, v);
  const offset = flip(origin);
  for (const [i, v] of offset.entries()) f32(268 + 4 * i, v);
  // srow_x, srow_y, srow_z: the RAS affine's rows.
  for (let row = 0; row < 3; row++) {
    for (let column = 0; column < 3; column++) {
      f32(280 + 16 * row + 4 * column, (axes[column]?.[row] ?? 0) * (spacing[column] ?? 1));
    }
    f32(280 + 16 * row + 12, offset[row] ?? 0);
  }
  out.set([0x6e, 0x2b, 0x31, 0x00], 344);
  return out;
}

/** The voxels as the file holds them, little-endian like the header: themselves, not a copy. */
function labelmapBytes({ voxels }: LabelmapData): Uint8Array<ArrayBuffer> {
  if (voxels instanceof Uint16Array && new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) {
    // A big-endian platform.
    const view = new DataView(new ArrayBuffer(voxels.byteLength));
    for (let n = 0; n < voxels.length; n++) view.setUint16(2 * n, voxels[n] ?? 0, true);
    return new Uint8Array(view.buffer);
  }
  return new Uint8Array(voxels.buffer, voxels.byteOffset, voxels.byteLength);
}

/** The NIfTI-1 header and voxels of a mask (§6), uncompressed. */
export function labelmapNifti(data: LabelmapData): Uint8Array<ArrayBuffer> {
  const [header, voxels] = [labelmapHeader(data), labelmapBytes(data)];
  const out = new Uint8Array(header.length + voxels.length);
  out.set(header);
  out.set(voxels, header.length);
  return out;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    parts.push(read.value);
    length += read.value.length;
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A mask as the plaintext of a `nifti+gzip` asset. */
export async function writeLabelmap(data: LabelmapData): Promise<Uint8Array<ArrayBuffer>> {
  const [header, voxels] = [labelmapHeader(data), labelmapBytes(data)];
  return collect(
    new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        controller.enqueue(header);
        if (voxels.length > 0) controller.enqueue(voxels);
        controller.close();
      },
    }).pipeThrough(new CompressionStream("gzip")),
  );
}

/**
 * The pixel grid of a 2D image (§6, "2D targets"): `width` × `height` × 1 with unit spacing, a
 * zero origin and identity directions, so voxel `[x, y, 0]` is pixel `[x, y]` (column, row).
 */
export function pixelGeometry(width: number, height: number): VolumeGeometry {
  return {
    dimensions: [width, height, 1],
    spacing: [1, 1, 1],
    origin: [0, 0, 0],
    direction: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  };
}

/**
 * The pixel grid of one frame of an image asset, from its metadata: a DICOM instance's Columns ×
 * Rows, or a picture's stored width × height (before its EXIF orientation). Null when the
 * metadata does not say.
 */
export function assetPixelGeometry(meta: AssetMeta): VolumeGeometry | null {
  const { dicom, image, video } = meta;
  if (dicom?.columns && dicom.rows) return pixelGeometry(dicom.columns, dicom.rows);
  if (image?.width && image.height) return pixelGeometry(image.width, image.height);
  // A video's frames: each annotated frame has a mask of its own on this grid.
  if (video?.width && video.height) return pixelGeometry(video.width, video.height);
  return null;
}

/**
 * The size of an image's pixels in millimetres, `[column, row]` spacing (DICOM Pixel Spacing), or
 * null when it has none (pictures): a brush on its 2D masks is then sized in pixels.
 */
export function assetPixelSpacing(meta: AssetMeta): readonly [number, number] | null {
  const [row, column] = meta.dicom?.pixelSpacing ?? [];
  return row !== undefined && column !== undefined && row > 0 && column > 0 ? [column, row] : null;
}

/**
 * Whether two geometries are the same within §6's tolerances: equal dimensions, origin and
 * spacing within ε_mm of the spacing, directions within ε_dir.
 */
export function sameGeometry(a: VolumeGeometry, b: VolumeGeometry): boolean {
  if (a.dimensions.some((n, axis) => n !== b.dimensions[axis])) return false;
  const smallest = Math.min(...a.spacing);
  for (let axis = 0; axis < 3; axis++) {
    const s = a.spacing[axis] ?? 1;
    if (Math.abs(s - (b.spacing[axis] ?? 0)) > epsMm(s)) return false;
    if (Math.abs((a.origin[axis] ?? 0) - (b.origin[axis] ?? 0)) > epsMm(smallest)) return false;
    for (let c = 0; c < 3; c++) {
      const da = a.direction[axis]?.[c] ?? 0;
      const db = b.direction[axis]?.[c] ?? 0;
      if (Math.abs(da - db) > EPS_DIR) return false;
    }
  }
  return true;
}

/**
 * Reads a labelmap asset's plaintext (`.nii.gz` or `.nii`). With `target`, the file must lie on
 * that geometry (§6), and the voxels come back on it. Runs on the calling thread: the app reads
 * masks with {@link readLabelmapInWorker}.
 */
export async function readLabelmap(
  file: Uint8Array,
  target?: VolumeGeometry,
): Promise<LabelmapData> {
  let volume: Awaited<ReturnType<typeof readVolumeFile>>;
  try {
    // With a target, a header of other dimensions fails before its voxels are inflated, and
    // inflation stops a little past what the target's mask can hold (review finding L4).
    volume = await readVolumeFile(file, "nifti", { dimensions: target?.dimensions });
  } catch (error) {
    if (error instanceof VolumeFileError && error.code === "geometry") {
      throw new LabelmapFileError("geometry", error.message);
    }
    throw new LabelmapFileError("format", error instanceof Error ? error.message : String(error));
  }
  const { scalars, stored } = volume;
  if (!stored || !(scalars instanceof Uint8Array || scalars instanceof Uint16Array)) {
    throw new LabelmapFileError("datatype", "a labelmap holds uint8 or uint16 voxels, not scaled");
  }
  // The reader's own buffer, not copied: a mask is half the size of its scan.
  const voxels = scalars as LabelmapData["voxels"];
  if (target && !sameGeometry(target, volume.geometry)) {
    throw new LabelmapFileError("geometry", "the labelmap does not lie on its target's geometry");
  }
  return { geometry: target ?? volume.geometry, voxels };
}

/**
 * What `labelmap.worker.ts` is asked: to read a mask's plaintext (transferred) on its target, or to
 * write a mask (its voxels transferred).
 */
export type LabelmapRequest =
  | { readonly bytes: ArrayBuffer; readonly target?: VolumeGeometry }
  | { readonly write: LabelmapData };

export type LabelmapReply =
  | { readonly ok: true; readonly labelmap: LabelmapData }
  | { readonly ok: true; readonly file: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly code: LabelmapFileErrorCode; readonly message: string };

/**
 * {@link readLabelmap} in a worker of its own, so a hostile file (a gzip bomb) fails that worker
 * and never the page. The plaintext is transferred there and the voxels back; a worker that dies
 * (out of memory) fails with `format`.
 */
export function readLabelmapInWorker(
  file: Uint8Array,
  target?: VolumeGeometry,
): Promise<LabelmapData> {
  const bytes =
    file.byteOffset === 0 && file.byteLength === file.buffer.byteLength
      ? (file.buffer as ArrayBuffer)
      : (file.slice().buffer as ArrayBuffer);
  return inWorker(
    { bytes, ...(target ? { target } : {}) },
    bytes,
    (reply) => "labelmap" in reply && reply.labelmap,
  );
}

/** Masks of more voxels are written in the worker: on the page, a stroke would wait for them. */
const WRITTEN_HERE = 2 ** 22;

/**
 * {@link writeLabelmap}, off the main thread for a large mask. The mask is taken as it is now:
 * strokes made while it is written are not in it.
 */
export function packLabelmap(data: LabelmapData): Promise<Uint8Array<ArrayBuffer>> {
  if (data.voxels.length <= WRITTEN_HERE) return writeLabelmap(data);
  const voxels = data.voxels.slice();
  return inWorker(
    { write: { geometry: data.geometry, voxels } },
    voxels.buffer,
    (reply) => "file" in reply && reply.file,
  );
}

function inWorker<T>(
  request: LabelmapRequest,
  transfer: ArrayBuffer,
  result: (reply: LabelmapReply & { readonly ok: true }) => T | false,
): Promise<T> {
  const worker = new Worker(new URL("./labelmap.worker.ts", import.meta.url), {
    type: "module",
    name: "ygg labelmap reader",
  });
  return new Promise<T>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<LabelmapReply>) => {
      const found = data.ok && result(data);
      if (found) resolve(found);
      else {
        const { code, message } = data.ok ? { code: "format" as const, message: "no reply" } : data;
        reject(new LabelmapFileError(code, message));
      }
    };
    worker.onerror = (event) => {
      event.preventDefault();
      reject(new LabelmapFileError("format", event.message || "the labelmap reader failed"));
    };
    worker.onmessageerror = () =>
      reject(new LabelmapFileError("format", "the labelmap reader's reply was unreadable"));
    worker.postMessage(request, [transfer]);
  }).finally(() => worker.terminate());
}
