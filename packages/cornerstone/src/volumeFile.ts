/**
 * NIfTI-1, NIfTI-2 and NRRD volumes read into their canonical geometry
 * (`specs/geometry/volume-v1.md` §4, §5) and voxels. Runs in `volume.worker.ts`; plaintext stays in
 * memory (streams, never a Blob). No Cornerstone import.
 */
import type { VolumeGeometry } from "@yggdrasil/specs";
import { norm, orthonormal, scaled, type Vec3 } from "./geometry.ts";

/** Voxel arrays Cornerstone's local volumes take; other types are converted (`toScalars`). */
export type Scalars = Uint8Array | Int16Array | Uint16Array | Float32Array;

export interface VolumeData {
  readonly geometry: VolumeGeometry;
  /** The voxels of the volume read (`ReadOptions.volume`, the first by default), i fastest. */
  readonly scalars: Scalars;
  /** The scalars are the file's own voxels: neither scaled nor of another type. */
  readonly stored: boolean;
  /** How many 3D volumes the file holds: a NIfTI file's fourth dimension and beyond (§7). */
  readonly volumes: number;
}

export type VolumeFileErrorCode =
  /** Not a readable file of the format. */
  | "format"
  /** Valid, but outside what the viewer reads (datatype, encoding, space). */
  | "unsupported"
  /** More voxels than `MAX_INFLATED` bytes hold. */
  | "too-large"
  /** The axes are sheared: not a v1 geometry (§4.3). */
  | "geometry";

export class VolumeFileError extends Error {
  // A plain field, not a parameter property: Node's type stripping runs this module as is.
  readonly code: VolumeFileErrorCode;

  constructor(code: VolumeFileErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "VolumeFileError";
  }
}

/** Whether an error is the browser refusing a buffer: "Array buffer allocation failed", or its like. */
export const outOfMemory = (error: unknown) =>
  error instanceof RangeError && /alloc|memory/i.test(error.message);

const fail = (code: VolumeFileErrorCode, message: string) => new VolumeFileError(code, message);

/** RAS ↔ LPS (§4). */
const flip = (v: Vec3): Vec3 => [-v[0], -v[1], v[2]];

/**
 * Bytes a gzip stream may inflate past the size its header declares (trailing bytes, ignored);
 * more fails without being inflated (review finding L4).
 */
export const INFLATE_SLACK = 64 * 1024;

/** The most a volume file may declare or inflate to: 2 GiB. */
export const MAX_INFLATED = 2 ** 31;

export interface ReadOptions {
  /**
   * The dimensions the volume must have (a labelmap's target): a header declaring others fails
   * with `geometry` before its voxels are inflated.
   */
  readonly dimensions?: readonly [number, number, number];
  /**
   * The 3D volume to read from a 4D NIfTI file (volume-v1.md §7), from 0; the first by default.
   * Only the volumes up to it are inflated.
   */
  readonly volume?: number;
}

/** Reads a NIfTI (`.nii` or `.nii.gz`) or attached NRRD file. */
export async function readVolumeFile(
  file: Uint8Array,
  format: string,
  options: ReadOptions = {},
): Promise<VolumeData> {
  if (format === "nifti") {
    if (!isGzip(file)) {
      niftiExtent(file, options);
      return readNifti(file, options.volume ?? 0);
    }
    // The header and the voxels of the volume read are inflated into buffers of their own: the
    // voxels' becomes the scalars' without another copy.
    const { head, window } = await gunzip(
      file,
      (start) => {
        const { total, needed, headerBytes, at, volumeBytes } = niftiExtent(start, options);
        return {
          cap: total + INFLATE_SLACK,
          // A volume before the last: the ones after it are never inflated.
          ...(needed < total && { stop: needed }),
          head: headerBytes,
          window: Number.isSafeInteger(at) ? { start: at, length: volumeBytes } : undefined,
        };
      },
      540,
    );
    niftiExtent(head, options);
    return readNifti(head, options.volume ?? 0, window);
  }
  if (format === "nrrd") return readNrrd(file, options);
  throw fail("unsupported", `no volume reader for ${format}`);
}

/**
 * The canonical geometry of a NIfTI or attached NRRD file from its header alone (§4, §5), as
 * {@link readVolumeFile} computes it: no voxel is read, and a gzipped NIfTI inflates only its
 * header. Fails as `readVolumeFile` does, and with `unsupported` for a file of more than one 3D
 * volume (dimensions beyond the third are outside v1 geometry). The upload writes it into the
 * series' metadata, where processors read it.
 */
export async function readVolumeGeometry(
  file: Uint8Array,
  format: string,
): Promise<VolumeGeometry> {
  const { geometry, volumes } = await readVolumeLayout(file, format);
  if (volumes > 1) throw fail("unsupported", "the file holds more than one 3D volume");
  return geometry;
}

/**
 * The canonical geometry of a NIfTI or attached NRRD file's volumes and how many it holds, from its
 * header alone, as {@link readVolumeGeometry} reads it: a 4D NIfTI file's volumes share the
 * geometry (volume-v1.md §7). The upload writes both into the series' metadata; `voxelBytes`, the
 * size of one stored voxel, tells the viewer what the volume will take before it is inflated.
 */
export async function readVolumeLayout(
  file: Uint8Array,
  format: string,
): Promise<{ geometry: VolumeGeometry; volumes: number; voxelBytes: number }> {
  const bytesOf = (type: ScalarType | undefined) => ARRAYS[type ?? "uint8"].BYTES_PER_ELEMENT;
  if (format === "nifti") {
    const bytes = isGzip(file) ? await gunzipHead(file, 540) : file;
    const { header } = niftiHeader(bytes);
    return {
      geometry: niftiGeometry(header),
      volumes: niftiVolumes(header),
      voxelBytes: bytesOf(NIFTI_TYPES.get(header.datatype)),
    };
  }
  if (format === "nrrd") {
    const { geometry, volumes, type } = nrrdGeometry(nrrdHeader(file).fields);
    return { geometry, volumes, voxelBytes: bytesOf(type) };
  }
  throw fail("unsupported", `no volume reader for ${format}`);
}

// --- NIfTI (§4) ---------------------------------------------------------------------------------

interface NiftiHeader {
  readonly dims: readonly number[];
  readonly datatype: number;
  readonly pixdim: readonly number[];
  readonly voxOffset: number;
  readonly sclSlope: number;
  readonly sclInter: number;
  readonly xyztUnits: number;
  readonly qformCode: number;
  readonly sformCode: number;
  readonly quatern: Vec3;
  readonly qoffset: Vec3;
  /** srow_x, srow_y, srow_z. */
  readonly srow: readonly (readonly number[])[];
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

function nifti1(view: DataView, little: boolean): NiftiHeader {
  const f32 = (at: number) => view.getFloat32(at, little);
  const vec = (at: number): Vec3 => [f32(at), f32(at + 4), f32(at + 8)];
  return {
    dims: range(8).map((i) => view.getInt16(40 + 2 * i, little)),
    datatype: view.getInt16(70, little),
    pixdim: range(8).map((i) => f32(76 + 4 * i)),
    voxOffset: f32(108),
    sclSlope: f32(112),
    sclInter: f32(116),
    xyztUnits: view.getUint8(123),
    qformCode: view.getInt16(252, little),
    sformCode: view.getInt16(254, little),
    quatern: vec(256),
    qoffset: vec(268),
    srow: [280, 296, 312].map((at) => range(4).map((i) => f32(at + 4 * i))),
  };
}

function nifti2(view: DataView, little: boolean): NiftiHeader {
  const f64 = (at: number) => view.getFloat64(at, little);
  const i64 = (at: number) => Number(view.getBigInt64(at, little));
  const vec = (at: number): Vec3 => [f64(at), f64(at + 8), f64(at + 16)];
  return {
    dims: range(8).map((i) => i64(16 + 8 * i)),
    datatype: view.getInt16(12, little),
    pixdim: range(8).map((i) => f64(104 + 8 * i)),
    voxOffset: i64(168),
    sclSlope: f64(176),
    sclInter: f64(184),
    xyztUnits: view.getInt32(500, little),
    qformCode: view.getInt32(344, little),
    sformCode: view.getInt32(348, little),
    quatern: vec(352),
    qoffset: vec(376),
    srow: [400, 432, 464].map((at) => range(4).map((i) => f64(at + 8 * i))),
  };
}

/** The rotation of a NIfTI quaternion (b, c, d), as columns. */
function quaternionColumns([b, c, d]: Vec3): [Vec3, Vec3, Vec3] {
  let a2 = 1 - (b * b + c * c + d * d);
  let [qb, qc, qd] = [b, c, d];
  if (a2 < 1e-7) {
    // A 180° rotation: (b, c, d) is normalised and a is 0 (nifti1_io).
    const length = Math.hypot(b, c, d);
    [qb, qc, qd] = [b / length, c / length, d / length];
    a2 = 0;
  }
  const a = Math.sqrt(a2);
  return [
    [a * a + qb * qb - qc * qc - qd * qd, 2 * (qb * qc + a * qd), 2 * (qb * qd - a * qc)],
    [2 * (qb * qc - a * qd), a * a + qc * qc - qb * qb - qd * qd, 2 * (qc * qd + a * qb)],
    [2 * (qb * qd + a * qc), 2 * (qc * qd - a * qb), a * a + qd * qd - qc * qc - qb * qb],
  ];
}

/** The voxel-to-RAS affine's columns and offset, in millimetres (§4.1, §4.2). */
function niftiAffine(h: NiftiHeader): { columns: [Vec3, Vec3, Vec3]; offset: Vec3 } {
  const positive = (value: number | undefined) => (value && value > 0 ? value : 1);
  let columns: [Vec3, Vec3, Vec3];
  let offset: Vec3;
  if (h.sformCode > 0) {
    const [x = [], y = [], z = []] = h.srow;
    const column = (c: number): Vec3 => [x[c] ?? 0, y[c] ?? 0, z[c] ?? 0];
    columns = [column(0), column(1), column(2)];
    offset = column(3);
  } else if (h.qformCode > 0) {
    const qfac = (h.pixdim[0] ?? 0) < 0 ? -1 : 1;
    const [r0, r1, r2] = quaternionColumns(h.quatern);
    columns = [
      scaled(r0, positive(h.pixdim[1])),
      scaled(r1, positive(h.pixdim[2])),
      scaled(r2, positive(h.pixdim[3]) * qfac),
    ];
    offset = h.qoffset;
  } else {
    const [, dx, dy, dz] = h.pixdim.map(positive);
    columns = [
      [dx ?? 1, 0, 0],
      [0, dy ?? 1, 0],
      [0, 0, dz ?? 1],
    ];
    offset = [0, 0, 0];
  }
  const units = h.xyztUnits & 0x07;
  const toMm = units === 1 ? 1000 : units === 3 ? 0.001 : 1;
  return {
    columns: [scaled(columns[0], toMm), scaled(columns[1], toMm), scaled(columns[2], toMm)],
    offset: scaled(offset, toMm),
  };
}

/** NIfTI datatype codes and how each is read. */
const NIFTI_TYPES = new Map<number, ScalarType>([
  [2, "uint8"],
  [4, "int16"],
  [8, "int32"],
  [16, "float32"],
  [64, "float64"],
  [256, "int8"],
  [512, "uint16"],
  [768, "uint32"],
  [1024, "int64"],
  [1280, "uint64"],
]);

/** Bytes per voxel of NIfTI datatypes, unsupported ones included. */
const NIFTI_BYTES = new Map([
  [2, 1],
  [4, 2],
  [8, 4],
  [16, 4],
  [32, 8],
  [64, 8],
  [128, 3],
  [256, 1],
  [512, 2],
  [768, 4],
  [1024, 8],
  [1280, 8],
  [1536, 16],
  [1792, 16],
  [2048, 32],
  [2304, 4],
]);

/**
 * The size a NIfTI header declares (voxel offset and every voxel: `total`), the bytes up to the
 * end of the volume read (`needed`), the header's size (`headerBytes`, 348 or 540) and where the
 * volume read starts (`at`, as `readNifti` reads it) and its size, from its first bytes; with
 * `dimensions`, a header declaring other dimensions fails with `geometry`.
 */
function niftiExtent(
  head: Uint8Array,
  { dimensions, volume = 0 }: ReadOptions,
): { total: number; needed: number; headerBytes: number; at: number; volumeBytes: number } {
  if (head.length < 348) throw fail("format", "too short for a NIfTI header");
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const little = [348, 540].includes(view.getInt32(0, true));
  const size = view.getInt32(0, little);
  if (size !== 348 && size !== 540) throw fail("format", "not a NIfTI header");
  if (head.length < size) throw fail("format", "too short for a NIfTI-2 header");
  const header = size === 348 ? nifti1(view, little) : nifti2(view, little);
  const rank = header.dims[0] ?? 0;
  if (rank < 1 || rank > 7) throw fail("format", "invalid dim[0]");
  const dims = range(7).map((i) => (i < rank ? (header.dims[i + 1] ?? 0) : 1));
  if (!dims.every((n) => Number.isSafeInteger(n) && n >= 1)) {
    throw fail("format", "invalid dimensions");
  }
  if (dimensions && dims.some((n, i) => n !== (i < 3 ? dimensions[i] : 1))) {
    throw fail("geometry", "the file's dimensions are not the expected ones");
  }
  const bytes = NIFTI_BYTES.get(header.datatype) ?? 8;
  if (!Number.isFinite(header.voxOffset) || header.voxOffset < 0) {
    throw fail("format", "invalid vox_offset");
  }
  const volumes = count(dims.slice(3));
  if (!Number.isSafeInteger(volume) || volume < 0 || volume >= volumes) {
    throw fail("format", `the file holds no volume ${volume}`);
  }
  // Only the volumes up to the one read are needed; they must fit the viewer's limit.
  const start = Math.max(header.voxOffset, size);
  const volumeBytes = count(dims.slice(0, 3)) * bytes;
  const needed = start + (volume + 1) * volumeBytes;
  if (needed > MAX_INFLATED) throw fail("too-large", "the volume is larger than 2 GiB");
  return {
    total: start + volumes * volumeBytes,
    needed,
    headerBytes: size,
    at: header.voxOffset + volume * volumeBytes,
    volumeBytes,
  };
}

/** A NIfTI-1 or NIfTI-2 header, its byte order and size (348 or 540). */
function niftiHeader(file: Uint8Array): { header: NiftiHeader; little: boolean } {
  if (file.length < 348) throw fail("format", "too short for a NIfTI header");
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const little = [348, 540].includes(view.getInt32(0, true));
  const size = view.getInt32(0, little);
  if (size !== 348 && size !== 540) throw fail("format", "not a NIfTI header");
  if (file.length < size) throw fail("format", "too short for a NIfTI-2 header");
  return { header: size === 348 ? nifti1(view, little) : nifti2(view, little), little };
}

/** The first three dimensions of a NIfTI header (1 beyond its rank). */
function niftiDimensions(header: NiftiHeader): number[] {
  const rank = header.dims[0] ?? 0;
  if (rank < 1 || rank > 7) throw fail("format", "invalid dim[0]");
  const dimensions = [1, 2, 3].map((axis) => (axis <= rank ? (header.dims[axis] ?? 0) : 1));
  if (!dimensions.every((n) => Number.isSafeInteger(n) && n >= 1)) {
    throw fail("format", "invalid dimensions");
  }
  return dimensions;
}

/** The canonical geometry of a NIfTI header (§4); its datatype must be one the viewer reads. */
function niftiGeometry(header: NiftiHeader): VolumeGeometry {
  const dimensions = niftiDimensions(header);
  if (!NIFTI_TYPES.has(header.datatype)) {
    throw fail("unsupported", `NIfTI datatype ${header.datatype}`);
  }
  const { columns, offset } = niftiAffine(header);
  return geometryOf(dimensions, columns, offset, flip);
}

/** How many 3D volumes a NIfTI header declares: its dimensions past the third (§7). */
function niftiVolumes(header: NiftiHeader): number {
  const rank = header.dims[0] ?? 0;
  const extra = header.dims.slice(4, rank + 1);
  if (!extra.every((n) => Number.isSafeInteger(n) && n >= 1)) {
    throw fail("format", "invalid dimensions");
  }
  return count(extra);
}

/**
 * The volume `volume` of a NIfTI file: its voxels from `file`, or from `inflated`, the bytes of
 * that volume alone in a buffer of their own (a gzipped file's), which become the scalars.
 */
function readNifti(
  file: Uint8Array,
  volume: number,
  inflated?: Uint8Array<ArrayBuffer>,
): VolumeData {
  const { header, little } = niftiHeader(file);
  const geometry = niftiGeometry(header);
  const volumes = niftiVolumes(header);
  const type = NIFTI_TYPES.get(header.datatype) ?? "uint8";
  const slope = header.sclSlope;
  const scale = Number.isFinite(slope) && slope !== 0 ? { slope, inter: header.sclInter } : null;
  const n = count(geometry.dimensions);
  const at = header.voxOffset + volume * n * ARRAYS[type].BYTES_PER_ELEMENT;
  const raw = inflated ? ownVoxels(inflated, n, type, little) : voxels(file, at, n, type, little);
  return { geometry, ...toScalars(raw, scale), volumes };
}

// --- NRRD (§5) ----------------------------------------------------------------------------------

/** NRRD type names (Teem's spellings) and how each is read. */
const NRRD_TYPES = new Map<string, ScalarType>(
  (
    [
      ["int8", "signed char,int8,int8_t"],
      ["uint8", "uchar,unsigned char,uint8,uint8_t"],
      ["int16", "short,short int,signed short,signed short int,int16,int16_t"],
      ["uint16", "ushort,unsigned short,unsigned short int,uint16,uint16_t"],
      ["int32", "int,signed int,int32,int32_t"],
      ["uint32", "uint,unsigned int,uint32,uint32_t"],
      [
        "int64",
        "longlong,long long,long long int,signed long long,signed long long int,int64,int64_t",
      ],
      ["uint64", "ulonglong,unsigned long long,unsigned long long int,uint64,uint64_t"],
      ["float32", "float"],
      ["float64", "double"],
    ] as const
  ).flatMap(([type, names]) => names.split(",").map((name) => [name, type] as const)),
);

const SPACES = new Map<string, (v: Vec3) => Vec3>([
  ["right-anterior-superior", flip],
  ["ras", flip],
  ["left-posterior-superior", (v) => v],
  ["lps", (v) => v],
]);

function nrrdHeader(file: Uint8Array): { fields: Map<string, string>; dataAt: number } {
  const fields = new Map<string, string>();
  const decoder = new TextDecoder("latin1");
  let at = 0;
  for (let line = 0; at < file.length; line++) {
    const newline = file.indexOf(0x0a, at);
    if (newline === -1) break;
    const text = decoder.decode(file.subarray(at, newline)).replace(/\r$/, "");
    at = newline + 1;
    if (line === 0) {
      if (!/^NRRD000[1-9]$/.test(text)) throw fail("format", "not an NRRD file");
    } else if (text === "") {
      return { fields, dataAt: at };
    } else if (!text.startsWith("#") && !/^[^:]*:=/.test(text)) {
      const colon = text.indexOf(": ");
      if (colon <= 0) throw fail("format", "not an NRRD header line");
      fields.set(text.slice(0, colon).toLowerCase().replaceAll(" ", ""), text.slice(colon + 2));
    }
  }
  throw fail("format", "the NRRD has no data");
}

/** `(x,y,z)` vectors of an NRRD field; `none` (an axis that is not spatial) is null. */
function nrrdVectors(value: string | undefined, field: string): (Vec3 | null)[] {
  return [...(value ?? "").matchAll(/\(([^)]*)\)|none/g)].map(([, inner]) => {
    if (inner === undefined) return null;
    const v = inner.split(",").map(Number);
    if (v.length !== 3 || !v.every(Number.isFinite)) throw fail("format", `invalid ${field}`);
    return v as unknown as Vec3;
  });
}

/**
 * The canonical geometry and voxel type of an attached NRRD header (§5). A 4D NRRD whose first
 * or last axis is not spatial (`none` in its space directions: a list, a vector, time) holds one
 * volume per index along that axis (§7, `volumes`; `listAxis` says which axis).
 */
function nrrdGeometry(fields: ReadonlyMap<string, string>): {
  geometry: VolumeGeometry;
  type: ScalarType;
  volumes: number;
  listAxis?: 0 | 3;
} {
  if (fields.has("datafile")) throw fail("unsupported", "a detached NRRD");
  const toLps = SPACES.get((fields.get("space") ?? "").trim().toLowerCase());
  if (!toLps) throw fail("unsupported", "only RAS and LPS spaces are read (§5)");
  const sizes = (fields.get("sizes") ?? "").trim().split(/\s+/).map(Number);
  const dimension = fields.get("dimension")?.trim();
  if (!(dimension === "3" || dimension === "4") || sizes.length !== Number(dimension)) {
    throw fail("unsupported", "only 3D NRRD volumes, or 4D ones of 3D volumes, are read");
  }
  if (!sizes.every((n) => Number.isSafeInteger(n) && n >= 1)) {
    throw fail("format", "invalid sizes");
  }
  const type = NRRD_TYPES.get((fields.get("type") ?? "").trim().toLowerCase().replace(/\s+/g, " "));
  if (!type) throw fail("unsupported", `NRRD type ${fields.get("type")}`);
  const vectors = nrrdVectors(fields.get("spacedirections"), "space directions");
  if (vectors.length !== sizes.length) {
    throw fail("format", "space directions must have a vector or none per axis");
  }
  const lists = vectors.flatMap((vector, axis) => (vector === null ? [axis] : []));
  let listAxis: 0 | 3 | undefined;
  if (sizes.length === 4) {
    const [axis] = lists;
    if (lists.length !== 1 || (axis !== 0 && axis !== 3)) {
      throw fail("unsupported", "a 4D NRRD needs its first or last axis, alone, not spatial");
    }
    listAxis = axis;
  } else if (lists.length > 0) {
    throw fail("unsupported", "space directions: an axis is not spatial");
  }
  const spatial = sizes.filter((_, axis) => axis !== listAxis);
  const directions = vectors.filter((vector): vector is Vec3 => vector !== null);
  const [origin] = fields.has("spaceorigin")
    ? nrrdVectors(fields.get("spaceorigin"), "space origin")
    : [];
  return {
    geometry: geometryOf(spatial, directions as [Vec3, Vec3, Vec3], origin ?? [0, 0, 0], toLps),
    type,
    volumes: listAxis === undefined ? 1 : (sizes[listAxis] ?? 1),
    ...(listAxis === undefined ? {} : { listAxis }),
  };
}

async function readNrrd(file: Uint8Array, { dimensions: expected, volume = 0 }: ReadOptions) {
  const { fields, dataAt } = nrrdHeader(file);
  const { geometry, type, volumes, listAxis } = nrrdGeometry(fields);
  const dimensions = geometry.dimensions;
  if (expected && dimensions.some((n, i) => n !== expected[i])) {
    throw fail("geometry", "the file's dimensions are not the expected ones");
  }
  if (!Number.isSafeInteger(volume) || volume < 0 || volume >= volumes) {
    throw fail("format", `the file holds no volume ${volume}`);
  }
  const little = (fields.get("endian") ?? "little").trim().toLowerCase() !== "big";
  const n = count(dimensions);
  const bytes = ARRAYS[type].BYTES_PER_ELEMENT;
  // Volumes along the last axis lie one after another: only those up to the one read are read.
  // Along the first axis they are interleaved, and every voxel is read.
  const read = listAxis === 0 ? n * volumes : n * (volume + 1);
  const skip = listAxis === 3 ? n * volume : 0;
  if (n * volumes * bytes > MAX_INFLATED) {
    throw fail("too-large", "the volume is larger than 2 GiB");
  }
  const data = file.subarray(dataAt);
  const encoding = (fields.get("encoding") ?? "").trim().toLowerCase();
  let raw: NumericArray;
  if (encoding === "raw") raw = voxels(data, skip * bytes, read - skip, type, little);
  else if (encoding === "gzip" || encoding === "gz") {
    const size = read * bytes;
    const total = n * volumes * bytes;
    const { window } = await gunzip(data, () => ({
      cap: total + INFLATE_SLACK,
      ...(size < total && { stop: size }),
      head: 0,
      window: { start: skip * bytes, length: (read - skip) * bytes },
    }));
    raw = ownVoxels(window ?? new Uint8Array(), read - skip, type, little);
  } else if (["text", "txt", "ascii"].includes(encoding)) {
    const values = new TextDecoder("latin1").decode(data).trim().split(/\s+/).map(Number);
    if (values.length < read || !values.slice(0, read).every(Number.isFinite)) {
      throw fail("format", "the text data is truncated");
    }
    raw = Float64Array.from(values.slice(skip, read));
  } else if (encoding === "hex") {
    // Uploads de-identified by profile versions before 4 kept hex data; newer ones are raw.
    raw = voxels(hexBytes(data, read * bytes), skip * bytes, read - skip, type, little);
  } else throw fail("unsupported", `NRRD encoding ${encoding}`);
  if (listAxis === 0) raw = everyNth(raw, volumes, volume, n);
  return { geometry, ...toScalars(raw, null), volumes };
}

/** Elements `offset`, `offset + step`, … of `values`, `n` of them (an interleaved volume). */
function everyNth(values: NumericArray, step: number, offset: number, n: number): NumericArray {
  const Type = values.constructor as new (length: number) => NumericArray;
  const out = new Type(n);
  const target = out as unknown as { [i: number]: number | bigint };
  const source = values as unknown as { readonly [i: number]: number | bigint };
  for (let i = 0; i < n; i++) target[i] = source[offset + i * step] as number | bigint;
  return out;
}

/** The first `size` bytes of NRRD hex data (whitespace between digits ignored). */
function hexBytes(data: Uint8Array, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let n = 0;
  let high = -1;
  for (let at = 0; at < data.length && n < size; at++) {
    const c = data[at] ?? 0;
    if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) continue;
    const digit =
      c >= 0x30 && c <= 0x39
        ? c - 0x30
        : c >= 0x61 && c <= 0x66
          ? c - 0x57
          : c >= 0x41 && c <= 0x46
            ? c - 0x37
            : -1;
    if (digit < 0) throw fail("format", "invalid hex data");
    if (high < 0) high = digit;
    else {
      bytes[n++] = (high << 4) | digit;
      high = -1;
    }
  }
  if (n < size) throw fail("format", "the hex data is truncated");
  return bytes;
}

// --- Shared -------------------------------------------------------------------------------------

/** Spacing, direction and origin from the axes' world vectors (§4.3); `toLps` maps a vector. */
function geometryOf(
  dimensions: readonly number[],
  columns: readonly [Vec3, Vec3, Vec3],
  origin: Vec3,
  toLps: (v: Vec3) => Vec3,
): VolumeGeometry {
  const spacing = columns.map(norm);
  if (!spacing.every((s) => s > 0 && Number.isFinite(s))) throw fail("format", "zero spacing");
  const direction = columns.map((column, axis) => toLps(scaled(column, 1 / (spacing[axis] ?? 1))));
  if (!orthonormal(direction)) throw fail("geometry", "the axes are not orthogonal");
  const [d0, d1, d2] = direction as [Vec3, Vec3, Vec3];
  return {
    dimensions: [dimensions[0] ?? 1, dimensions[1] ?? 1, dimensions[2] ?? 1],
    spacing: [spacing[0] ?? 1, spacing[1] ?? 1, spacing[2] ?? 1],
    origin: [...toLps(origin)],
    direction: [[...d0], [...d1], [...d2]],
  };
}

type ScalarType =
  | "int8"
  | "uint8"
  | "int16"
  | "uint16"
  | "int32"
  | "uint32"
  | "int64"
  | "uint64"
  | "float32"
  | "float64";

type NumericArray =
  | Scalars
  | Int8Array
  | Int32Array
  | Uint32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array;

const ARRAYS = {
  int8: Int8Array,
  uint8: Uint8Array,
  int16: Int16Array,
  uint16: Uint16Array,
  int32: Int32Array,
  uint32: Uint32Array,
  int64: BigInt64Array,
  uint64: BigUint64Array,
  float32: Float32Array,
  float64: Float64Array,
} as const;

const count = (dimensions: readonly number[]) => dimensions.reduce((a, b) => a * b, 1);

const hostLittle = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** `n` voxels of `type` at byte `at`, copied into an aligned array in the host's byte order. */
function voxels(
  file: Uint8Array,
  at: number,
  n: number,
  type: ScalarType,
  little: boolean,
): NumericArray {
  const ArrayType = ARRAYS[type];
  const size = ArrayType.BYTES_PER_ELEMENT;
  if (!Number.isSafeInteger(at) || at < 0 || file.length < at + n * size) {
    throw fail("format", "the voxel data is truncated");
  }
  return ownVoxels(file.slice(at, at + n * size), n, type, little);
}

/**
 * `n` voxels of `type` from `bytes`, which start a buffer of their own no one else needs: put in
 * the host's byte order in place and wrapped, not copied.
 */
function ownVoxels(
  bytes: Uint8Array<ArrayBuffer>,
  n: number,
  type: ScalarType,
  little: boolean,
): NumericArray {
  const ArrayType = ARRAYS[type];
  const size = ArrayType.BYTES_PER_ELEMENT;
  if (bytes.byteOffset !== 0 || bytes.length < n * size) {
    throw fail("format", "the voxel data is truncated");
  }
  if (size > 1 && little !== hostLittle) {
    for (let i = 0; i < n * size; i += size) bytes.subarray(i, i + size).reverse();
  }
  return new ArrayType(bytes.buffer, 0, n);
}

/**
 * The voxels as an array Cornerstone takes. Integers stay integers when their scaling is whole and
 * the values fit 16 bits (`wholeScalars`: a cone-beam CT stored unsigned with an intercept of
 * -1000); anything else becomes float32, twice the memory of a 16-bit file.
 */
function toScalars(
  raw: NumericArray,
  scale: { slope: number; inter: number } | null,
): { scalars: Scalars; stored: boolean } {
  const { slope, inter } = scale ?? { slope: 1, inter: 0 };
  const identity = slope === 1 && inter === 0;
  if (
    identity &&
    (raw instanceof Uint8Array ||
      raw instanceof Int16Array ||
      raw instanceof Uint16Array ||
      raw instanceof Float32Array)
  ) {
    return { scalars: raw, stored: true };
  }
  if (raw instanceof BigInt64Array || raw instanceof BigUint64Array) {
    const out = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = Number(raw[i] ?? 0) * slope + inter;
    return { scalars: out, stored: false };
  }
  const whole = wholeScalars(raw, slope, inter);
  if (whole) return { scalars: whole, stored: false };
  // A native conversion, then the scaling in place.
  const out = new Float32Array(raw);
  if (!identity) {
    for (let i = 0; i < out.length; i++) out[i] = (out[i] as number) * slope + inter;
  }
  return { scalars: out, stored: false };
}

/**
 * Integer voxels scaled by a whole slope and intercept, as 16-bit integers; undefined when a value
 * does not fit them. 16-bit voxels are rewritten in their own buffer, without a second copy.
 */
function wholeScalars(
  raw: Exclude<NumericArray, BigInt64Array | BigUint64Array>,
  slope: number,
  inter: number,
): Int16Array | Uint16Array | undefined {
  if (raw instanceof Float32Array || raw instanceof Float64Array) return undefined;
  if (!Number.isInteger(slope) || !Number.isInteger(inter)) return undefined;
  let [min, max] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (let i = 0; i < raw.length; i++) {
    const value = raw[i] as number;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const [a, b] = [min * slope + inter, max * slope + inter];
  const [low, high] = [Math.min(a, b), Math.max(a, b)];
  const Target =
    low >= -0x8000 && high <= 0x7fff
      ? Int16Array
      : low >= 0 && high <= 0xffff
        ? Uint16Array
        : undefined;
  if (!Target) return undefined;
  const out =
    raw.BYTES_PER_ELEMENT === 2
      ? new Target(raw.buffer as ArrayBuffer, raw.byteOffset, raw.length)
      : new Target(raw.length);
  // Each voxel is read before it is written, in place or not.
  for (let i = 0; i < raw.length; i++) out[i] = (raw[i] as number) * slope + inter;
  return out;
}

const isGzip = (bytes: Uint8Array) => bytes[0] === 0x1f && bytes[1] === 0x8b;

/** Where {@link gunzip} puts what it inflates, decided from the stream's first bytes. */
interface Inflation {
  /** Inflating past this many bytes fails with `format`. */
  readonly cap: number;
  /** Inflation ends once this many bytes are out (the rest of the stream is never inflated). */
  readonly stop?: number;
  /** How many of the first bytes are kept (a header). */
  readonly head: number;
  /** Bytes `[start, start + length)`, kept in a buffer of their own (the voxels read). */
  readonly window?: { readonly start: number; readonly length: number } | undefined;
}

/**
 * How much of a gzip stream is inflated at a time. `DecompressionStream` holds all that one piece
 * inflates to until it is read: a whole file in one piece was a second copy of its voxels.
 */
const GZIP_PIECE = 64 * 1024;

/** `bytes` piece by piece, each read only once the one before is inflated. */
function pieces(bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array<ArrayBuffer>> {
  let offset = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.subarray(offset, offset + GZIP_PIECE));
        offset += GZIP_PIECE;
      },
    },
    { highWaterMark: 0 },
  );
}

/** The bytes in a plain ArrayBuffer, as streams take them: themselves when they are in one. */
const plain = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : bytes.slice();

const tooLarge = () => fail("format", "the gzip data inflates past the size the file declares");

/**
 * Inflates a gzip stream into the buffers `plan` asks for, read from its first `probe` bytes (or
 * from all of it, when shorter). Each piece goes straight to its place: nothing is joined into one
 * buffer and copied again. The head and the window come back shorter when the stream is.
 */
async function gunzip(
  bytes: Uint8Array,
  plan: (start: Uint8Array) => Inflation,
  probe = 0,
): Promise<{ head: Uint8Array; window?: Uint8Array<ArrayBuffer> }> {
  // Read, not detached: no copy of the compressed bytes.
  const reader = pieces(plain(bytes)).pipeThrough(new DecompressionStream("gzip")).getReader();
  /** Pieces inflated before the plan is known. */
  let early: Uint8Array[] | undefined = [];
  let length = 0;
  let inflation: Inflation | undefined;
  let head = new Uint8Array();
  let window: Uint8Array<ArrayBuffer> | undefined;
  /** Copies what of `piece`, inflated at `offset`, falls in `into`, which starts at `from`. */
  const place = (piece: Uint8Array, offset: number, into: Uint8Array, from: number) => {
    const first = Math.max(offset, from);
    const end = Math.min(offset + piece.length, from + into.length);
    if (first < end) into.set(piece.subarray(first - offset, end - offset), first - from);
  };
  const put = (piece: Uint8Array, offset: number) => {
    place(piece, offset, head, 0);
    if (window) place(piece, offset, window, inflation?.window?.start ?? 0);
  };
  const begin = () => {
    const pieces = early ?? [];
    early = undefined;
    inflation = plan(join(pieces, length));
    if (length > Math.min(inflation.cap, MAX_INFLATED)) throw tooLarge();
    head = new Uint8Array(inflation.head);
    if (inflation.window) window = new Uint8Array(inflation.window.length);
    let offset = 0;
    for (const piece of pieces) {
      put(piece, offset);
      offset += piece.length;
    }
  };
  try {
    for (;;) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch {
        throw fail("format", "the gzip stream is corrupt");
      }
      if (read.done) break;
      const offset = length;
      length += read.value.length;
      if (early) {
        early.push(read.value);
        if (length >= probe) begin();
      } else {
        if (length > Math.min(inflation?.cap ?? 0, MAX_INFLATED)) throw tooLarge();
        put(read.value, offset);
      }
      if (inflation?.stop !== undefined && length >= inflation.stop) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    if (early) begin();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const kept = (into: Uint8Array, from: number) =>
    Math.max(0, Math.min(into.length, length - from));
  return {
    head: head.subarray(0, kept(head, 0)),
    ...(window && { window: window.subarray(0, kept(window, inflation?.window?.start ?? 0)) }),
  };
}

/**
 * The first `n` bytes (or more) of a gzip stream, fed in pieces so that the rest is never
 * inflated; shorter when the stream is.
 */
async function gunzipHead(bytes: Uint8Array, n: number): Promise<Uint8Array> {
  const reader = pieces(plain(bytes)).pipeThrough(new DecompressionStream("gzip")).getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < n) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch {
        throw fail("format", "the gzip stream is corrupt");
      }
      if (read.done) break;
      parts.push(read.value);
      length += read.value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return join(parts, length);
}

function join(parts: readonly Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Air in Hounsfield units: -1000, give or take a scanner's calibration. */
const AIR_HU: readonly [number, number] = [-1100, -900];
/** The lowest value a CT file holds: its padding outside the field of view (-1024 to -3024). */
const LOWEST_HU = -3100;
/** The highest value the opening window of a CT shows: a 12-bit scanner's. Metal reaches far more. */
const BRIGHTEST_HU = 3095;

/**
 * The value range of a volume's voxels, and whether they read as Hounsfield units: CT and
 * cone-beam CT files (NIfTI and NRRD record no modality) whose values reach air, about -1000,
 * in at least a thousandth of the voxels, and go no lower than CT padding. An MRI or PET file
 * holds no such values. The viewer's CT window presets and 3D rendering are defined in these
 * units, so this, not a modality's name, decides whether they apply.
 */
export function voxelRange(scalars: ArrayLike<number>): {
  readonly range: [number, number];
  /**
   * The opening window: a CT's range, but no brighter than `BRIGHTEST_HU` (a crown or an implant
   * would leave everything else dark); else the 1st to 99th percentile of the values, from a sample
   * of them (the range would be set by a few bright or dark voxels).
   */
  readonly window: [number, number];
  readonly hounsfield: boolean;
} {
  let [min, max] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  let air = 0;
  const [airLow, airHigh] = AIR_HU;
  for (let i = 0; i < scalars.length; i++) {
    const value = scalars[i] as number;
    if (value < min) min = value;
    if (value > max) max = value;
    if (value >= airLow && value <= airHigh) air++;
  }
  const hounsfield =
    scalars.length > 0 && min >= LOWEST_HU && min <= airHigh && air * 1000 >= scalars.length;
  const window: [number, number] = hounsfield
    ? [min, Math.min(max, BRIGHTEST_HU)]
    : percentiles(scalars, min, max);
  return { range: [min, max], window, hounsfield };
}

/** How many values `percentiles` sorts at most. */
const PERCENTILE_SAMPLE = 1 << 16;

/** The golden ratio's fractional part: the step of the low-discrepancy sequence `percentiles` samples with. */
const GOLDEN = (Math.sqrt(5) - 1) / 2;

/** The share of the sample the lowest value must fill to be background padding, left out. */
const PADDING_SHARE = 0.2;

/**
 * The 1st and 99th percentiles of `scalars` from a sample of them; `[min, max]` at worst. The
 * sample is spread over the whole array by the golden-ratio sequence, never a fixed stride: a
 * stride that is a multiple of the row length (a 176-voxel-wide MRI and a stride of 176) would
 * read one column of background and give a window of a few values.
 */
function percentiles(scalars: ArrayLike<number>, min: number, max: number): [number, number] {
  const count = Math.min(scalars.length, PERCENTILE_SAMPLE);
  const sample: number[] = [];
  for (let k = 0, position = 0; k < count; k++, position = (position + GOLDEN) % 1) {
    const value = scalars[
      count === scalars.length ? k : Math.floor(position * scalars.length)
    ] as number;
    if (Number.isFinite(value)) sample.push(value);
  }
  if (sample.length === 0) return [min, max];
  let sorted = Float64Array.from(sample).sort();
  // Background padding: a skull-stripped MRI (BraTS) is 80% zeros, which would pull both
  // percentiles toward the background. When the lowest value fills a fifth of the sample, the
  // window is taken from the other values, the anatomy.
  const padding = sorted.findIndex((value) => value !== sorted[0]);
  if (padding >= sorted.length * PADDING_SHARE) sorted = sorted.subarray(padding);
  const at = (share: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(share * (sorted.length - 1)))] as number;
  const [low, high] = [at(0.01), at(0.99)];
  return high > low ? [low, high] : [min, max];
}
