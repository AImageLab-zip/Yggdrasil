/**
 * Synthetic images for the demo project: a small CT series as DICOM Part 10 files, an MR
 * volume as NIfTI-1 and a clinical photo as PNG. Every pixel is generated: no real patient
 * data is involved.
 */
import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";

// --- DICOM -------------------------------------------------------------------------------------

/** VRs whose explicit-VR length field is 4 bytes, after 2 reserved bytes. */
const LONG_VRS = new Set(["OB", "OD", "OF", "OL", "OW", "SQ", "UC", "UN", "UR", "UT"]);

interface DataElement {
  readonly tag: number;
  readonly vr: string;
  readonly value: Uint8Array;
  /** Written with undefined length: `value` holds items and ends with a delimiter. */
  readonly undefinedLength?: boolean;
}

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

function text(tag: number, vr: string, value: string): DataElement {
  // UIs pad with NUL, other text VRs with a space, to an even length.
  const padded = value.length % 2 === 0 ? value : value + (vr === "UI" ? "\0" : " ");
  return { tag, vr, value: ascii(padded) };
}

function uint16(tag: number, value: number): DataElement {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return { tag, vr: "US", value: bytes };
}

function uint32(tag: number, value: number): DataElement {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return { tag, vr: "UL", value: bytes };
}

function encodeElements(elements: readonly DataElement[]): Uint8Array {
  const sorted = [...elements].sort((a, b) => a.tag - b.tag);
  const parts = sorted.map(({ tag, vr, value, undefinedLength }) => {
    const long = LONG_VRS.has(vr);
    const head = new Uint8Array(long ? 12 : 8);
    const view = new DataView(head.buffer);
    view.setUint16(0, tag >>> 16, true);
    view.setUint16(2, tag & 0xffff, true);
    head.set(ascii(vr), 4);
    if (long) view.setUint32(8, undefinedLength ? 0xffff_ffff : value.length, true);
    else view.setUint16(6, value.length, true);
    return concat([head, value]);
  });
  return concat(parts);
}

/** An item (or, with tag E0DD, the sequence delimiter) of encapsulated pixel data. */
function item(element: number, data: Uint8Array): Uint8Array {
  const padded = data.length % 2 === 0 ? data : concat([data, new Uint8Array(1)]);
  const head = new Uint8Array(8);
  const view = new DataView(head.buffer);
  view.setUint16(0, 0xfffe, true);
  view.setUint16(2, element, true);
  view.setUint32(4, padded.length, true);
  return concat([head, padded]);
}

/** Encapsulated pixel data of one frame: an empty offset table, one fragment, the delimiter. */
function encapsulate(frame: Uint8Array): DataElement {
  const value = concat([
    item(0xe000, new Uint8Array()),
    item(0xe000, frame),
    item(0xe0dd, new Uint8Array()),
  ]);
  return { tag: 0x7fe0_0010, vr: "OB", value, undefinedLength: true };
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** A UID under the `2.25` arc, from a random UUID (ITU-T X.667). */
export function newUid(): string {
  return `2.25.${BigInt(`0x${randomUUID().replaceAll("-", "")}`)}`;
}

const CT_IMAGE_STORAGE = "1.2.840.10008.5.1.4.1.1.2";
/** SOP classes by the Modality {@link ctSeries} can write. */
const SOP_CLASSES = {
  CT: CT_IMAGE_STORAGE,
  MR: "1.2.840.10008.5.1.4.1.1.4",
  DX: "1.2.840.10008.5.1.4.1.1.1.1",
} as const;
const EXPLICIT_VR_LITTLE_ENDIAN = "1.2.840.10008.1.2.1";
const IMPLEMENTATION_UID = "2.25.193318504424374216395307035117405330537";

export interface CtSeries {
  readonly studyUid: string;
  readonly seriesUid: string;
  /** One DICOM Part 10 file per slice, inferior to superior (echo by echo, with `echoes`). */
  readonly files: Uint8Array[];
}

/**
 * Hounsfield units of the pixel at column `x`, row `y` of slice `slice` (inferior first), in echo
 * `echo` (1 unless {@link CtSeriesOptions.echoes} asks for more).
 */
export type CtValue = (x: number, y: number, slice: number, echo: number) => number;

/** A compressed transfer syntax for {@link ctSeries}. */
export interface PixelEncoding {
  readonly transferSyntax: string;
  /** One frame's bitstream from its pixels (unsigned 16-bit, little-endian, row by row). */
  encode(pixels: Uint8Array, columns: number, rows: number): Uint8Array;
}

export interface CtSeriesOptions {
  /** Rows and columns (64). */
  readonly size?: number;
  readonly slices?: number;
  /** Replaces the phantom. */
  readonly value?: CtValue;
  /** Compresses the pixel data; explicit VR little endian otherwise. */
  readonly encoding?: PixelEncoding;
  /** Modality and its SOP class (CT); the pixels stay the CT phantom's. */
  readonly modality?: keyof typeof SOP_CLASSES;
  /** Series Description ("Synthetic phantom"). */
  readonly description?: string;
  /** Patient ID; the pseudonym otherwise (the Patient's Name is always the pseudonym). */
  readonly patientId?: string;
  /** Puts the series in this study (a new one otherwise). */
  readonly studyUid?: string;
  /** Study Date, `YYYYMMDD`. */
  readonly studyDate?: string;
  /** Burned In Annotation: YES. */
  readonly burnedIn?: boolean;
  /**
   * Echoes in the series (1): each echo is every slice again, with Echo Numbers 1, 2, … and
   * Echo Time 10 ms times the echo, at the same positions (volume-v1.md §7).
   */
  readonly echoes?: number;
  /** Whether repeated slices carry Echo Numbers and Echo Time (true). */
  readonly echoNumbers?: boolean;
  /**
   * More elements of each instance, by slice and echo (from 1): text values padded as their VR
   * wants, bytes as they are (private attributes, say).
   */
  readonly extra?: (
    slice: number,
    echo: number,
  ) => readonly {
    readonly tag: number;
    readonly vr: string;
    readonly value: string | Uint8Array;
  }[];
  /** The acquisition plane (axial): the images' row and column directions. */
  readonly plane?: CtPlane;
  /**
   * A projection image: no Image Position or Orientation (Patient), no frame of reference
   * and no slice location, and this Patient Orientation (0020,0020), as radiographs carry.
   */
  readonly patientOrientation?: readonly [string, string];
  /** Pixel spacing in mm (4). */
  readonly spacing?: number;
  /** Slice thickness and spacing in mm (5). */
  readonly thickness?: number;
  /** The stored window, centre and width (40 and 400). */
  readonly window?: readonly [number, number];
}

export type CtPlane = "axial" | "coronal" | "sagittal";

/** Row and column directions (LPS) of each acquisition plane, as a scanner would store them. */
const PLANES: Record<CtPlane, readonly [Vec3, Vec3]> = {
  axial: [
    [1, 0, 0],
    [0, 1, 0],
  ],
  coronal: [
    [1, 0, 0],
    [0, 0, -1],
  ],
  sagittal: [
    [0, 1, 0],
    [0, 0, -1],
  ],
};

type Vec3 = readonly [number, number, number];

/**
 * The LPS position (mm) of pixel (x, y) of slice `slice` of a {@link ctSeries}: 4 mm pixels and
 * 5 mm slices, centred on the origin. Slices advance along the row direction × the column one.
 */
export function ctPosition(
  x: number,
  y: number,
  slice: number,
  {
    size = 64,
    slices = 16,
    plane = "axial",
    spacing = 4,
    thickness = 5,
  }: Pick<CtSeriesOptions, "size" | "slices" | "plane" | "spacing" | "thickness">,
): Vec3 {
  const [r, c] = PLANES[plane];
  const n = [r[1] * c[2] - r[2] * c[1], r[2] * c[0] - r[0] * c[2], r[0] * c[1] - r[1] * c[0]];
  const [u, v, w] = [
    (x - (size - 1) / 2) * spacing,
    (y - (size - 1) / 2) * spacing,
    (slice - slices / 2) * thickness,
  ];
  return [0, 1, 2].map(
    (i) => u * (r[i] ?? 0) + v * (c[i] ?? 0) + w * (n[i] ?? 0),
  ) as unknown as Vec3;
}

/**
 * A CT series of a cylindrical phantom: an elliptic body of soft tissue, a bright "spine" and a
 * spherical lesion, in Hounsfield units stored as unsigned 12-bit values with intercept -1024.
 * Pixel (x, y) of slice s lies at {@link ctPosition}: for the default axial plane, LPS
 * ((x − (size − 1) / 2) · 4, (y − (size − 1) / 2) · 4, (s − slices / 2) · 5) mm.
 */
export function ctSeries(pseudonym: string, options: CtSeriesOptions = {}): CtSeries {
  const { size = 64, slices = 16, encoding, modality = "CT", plane = "axial" } = options;
  const value = options.value ?? ((x, y, slice) => ctValue(x, y, slice, size, slices));
  const sopClass = SOP_CLASSES[modality];
  const studyUid = options.studyUid ?? newUid();
  const seriesUid = newUid();
  const frameUid = newUid();
  const { spacing = 4, thickness = 5, window = [40, 400] } = options;
  const files: Uint8Array[] = [];
  const echoes = options.echoes ?? 1;
  for (let at = 0; at < slices * echoes; at++) {
    const slice = at % slices;
    const echo = Math.floor(at / slices) + 1;
    const instanceUid = newUid();
    const [ix, iy, iz] = ctPosition(0, 0, slice, { size, slices, plane, spacing, thickness });
    const [r, c] = PLANES[plane];
    const pixels = new Uint8Array(size * size * 2);
    const view = new DataView(pixels.buffer);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const hu = value(x, y, slice, echo);
        view.setUint16((y * size + x) * 2, hu + 1024, true);
      }
    }
    const meta = encodeElements([
      { tag: 0x0002_0001, vr: "OB", value: new Uint8Array([0, 1]) },
      text(0x0002_0002, "UI", sopClass),
      text(0x0002_0003, "UI", instanceUid),
      text(0x0002_0010, "UI", encoding?.transferSyntax ?? EXPLICIT_VR_LITTLE_ENDIAN),
      text(0x0002_0012, "UI", IMPLEMENTATION_UID),
    ]);
    const dataset = encodeElements([
      text(0x0008_0016, "UI", sopClass),
      text(0x0008_0018, "UI", instanceUid),
      ...(options.studyDate ? [text(0x0008_0020, "DA", options.studyDate)] : []),
      text(0x0008_0060, "CS", modality),
      text(0x0008_103e, "LO", options.description ?? "Synthetic phantom"),
      text(0x0010_0010, "PN", pseudonym),
      text(0x0010_0020, "LO", options.patientId ?? pseudonym),
      text(0x0012_0062, "CS", "YES"),
      text(0x0018_0050, "DS", String(thickness)),
      ...(echoes > 1 && options.echoNumbers !== false
        ? [text(0x0018_0081, "DS", String(10 * echo)), text(0x0018_0086, "IS", String(echo))]
        : []),
      ...(options.extra?.(slice, echo) ?? []).map(({ tag, vr, value }) =>
        typeof value === "string" ? text(tag, vr, value) : { tag, vr, value },
      ),
      text(0x0020_000d, "UI", studyUid),
      text(0x0020_000e, "UI", seriesUid),
      text(0x0020_0011, "IS", "1"),
      text(0x0020_0013, "IS", String(at + 1)),
      ...(options.patientOrientation
        ? [text(0x0020_0020, "CS", options.patientOrientation.join("\\"))]
        : [
            text(0x0020_0032, "DS", `${ix}\\${iy}\\${iz}`),
            text(0x0020_0037, "DS", [...r, ...c].join("\\")),
            text(0x0020_0052, "UI", frameUid),
            text(0x0020_1041, "DS", String((slice - slices / 2) * thickness)),
          ]),
      uint16(0x0028_0002, 1),
      text(0x0028_0004, "CS", "MONOCHROME2"),
      uint16(0x0028_0010, size),
      uint16(0x0028_0011, size),
      text(0x0028_0030, "DS", `${spacing}\\${spacing}`),
      ...(options.burnedIn ? [text(0x0028_0301, "CS", "YES")] : []),
      uint16(0x0028_0100, 16),
      uint16(0x0028_0101, 12),
      uint16(0x0028_0102, 11),
      uint16(0x0028_0103, 0),
      text(0x0028_1050, "DS", String(window[0])),
      text(0x0028_1051, "DS", String(window[1])),
      text(0x0028_1052, "DS", "-1024"),
      text(0x0028_1053, "DS", "1"),
      encoding
        ? encapsulate(encoding.encode(pixels, size, size))
        : { tag: 0x7fe0_0010, vr: "OW", value: pixels },
    ]);
    files.push(
      concat([
        new Uint8Array(128),
        ascii("DICM"),
        encodeElements([uint32(0x0002_0000, meta.length)]),
        meta,
        dataset,
      ]),
    );
  }
  return { studyUid, seriesUid, files };
}

/** The MR sequences of {@link brainSeries}: the `t1-t1c-t2-flair` hanging protocol's. */
export type BrainSequence = "t1" | "t1c" | "t2" | "flair";

type BrainTissue = "fat" | "bone" | "brain" | "csf" | "lesion" | "rim";

/** Signal of each tissue (0–1) per sequence, roughly as these contrasts show them. */
const BRAIN_SIGNAL: Record<BrainSequence, Record<BrainTissue, number>> = {
  t1: { fat: 0.95, bone: 0.05, brain: 0.6, csf: 0.15, lesion: 0.35, rim: 0.4 },
  t1c: { fat: 0.95, bone: 0.05, brain: 0.6, csf: 0.15, lesion: 0.35, rim: 1 },
  t2: { fat: 0.7, bone: 0.05, brain: 0.45, csf: 1, lesion: 0.85, rim: 0.75 },
  flair: { fat: 0.6, bone: 0.05, brain: 0.5, csf: 0.08, lesion: 1, rim: 0.9 },
};

/** The tissue at normalized head coordinates (each axis −1 to 1), or null outside the head. */
function brainTissue(x: number, y: number, z: number): BrainTissue | null {
  const r = Math.hypot(x / 0.9, y, z / 1.1);
  if (r > 1) return null;
  if (r > 0.92) return "fat";
  if (r > 0.84) return "bone";
  if (Math.hypot(x / 0.12, (y + 0.05) / 0.3, z / 0.45) < 1) return "csf";
  const lesion = Math.hypot(x - 0.38, y + 0.25, z - 0.1);
  if (lesion < 0.14) return "lesion";
  if (lesion < 0.2) return "rim";
  return "brain";
}

/**
 * One sequence of a synthetic brain MR study: a head of scalp, skull, brain, ventricles and
 * an enhancing lesion, each tissue at its sequence's signal, as an MR {@link ctSeries} (32×32
 * pixels of 4 mm, 12 slices 5 mm apart, centred on the origin). The signal spans the series'
 * stored window (centre 40, width 400); outside the head is −1000.
 */
export function brainSeries(
  pseudonym: string,
  sequence: BrainSequence,
  options: Pick<CtSeriesOptions, "description" | "studyUid" | "patientId"> = {},
): CtSeries {
  const size = 32;
  const slices = 12;
  return ctSeries(pseudonym, {
    ...options,
    modality: "MR",
    size,
    slices,
    value: (x, y, slice) => {
      const tissue = brainTissue(
        (x - (size - 1) / 2) / (size / 2),
        (y - (size - 1) / 2) / (size / 2),
        (slice - (slices - 1) / 2) / (slices / 2),
      );
      return tissue === null ? -1000 : Math.round(-160 + 400 * BRAIN_SIGNAL[sequence][tissue]);
    },
  });
}

/**
 * A Part 10 file without its 128-byte preamble and `DICM`: starting with its file meta
 * information (`meta`), or with its data set alone (`bare`, group 0008 first).
 */
export function withoutPreamble(file: Uint8Array, start: "meta" | "bare"): Uint8Array {
  if (start === "meta") return file.slice(132);
  // (0002,0000) File Meta Information Group Length: its value at 140 counts the rest of the meta.
  const length = new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(140, true);
  return file.slice(144 + length);
}

function ctValue(x: number, y: number, slice: number, size: number, slices: number): number {
  const cx = (x - size / 2) / (size * 0.42);
  const cy = (y - size / 2) / (size * 0.34);
  if (cx * cx + cy * cy > 1) return -1000;
  const spine = Math.hypot(x - size / 2, y - size * 0.72) < size * 0.07;
  if (spine) return 700;
  const lesion = Math.hypot(x - size * 0.6, y - size * 0.42, (slice - slices / 2) * 1.25) < 6;
  if (lesion) return 120;
  return 40 + ((x * 7 + y * 13 + slice * 17) % 21) - 10;
}

/**
 * A 64×48 baseline JPEG (process 1, 4:2:2, quality 95) of four flat quadrants: red top-left,
 * green top-right, blue bottom-left, yellow bottom-right. Encoded once with Pillow; every pixel
 * is synthetic.
 */
export const COLOUR_JPEG = {
  width: 64,
  height: 48,
  /** RGB of the quadrants, row by row: top-left, top-right, bottom-left, bottom-right. */
  quadrants: [
    [220, 40, 40],
    [40, 180, 60],
    [40, 80, 220],
    [230, 200, 40],
  ],
  bytes: Uint8Array.from(
    atob(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBw" +
        "YGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoK" +
        "CgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAwAEADASEAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAw" +
        "QFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkK" +
        "FhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmq" +
        "KjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEB" +
        "AQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRob" +
        "HBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOE" +
        "hYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+P" +
        "n6/9oADAMBAAIRAxEAPwD53or8HP8AWgKKAPeKK8c/5pwooA8Hor2D/pYCigD3iivHP+acKKAPB6K9g/6WAooA94or" +
        "xz/mnCigD5for/cQ/dAooA/ayiv+Xc/uwKKAPxTor/qIP4TCigD9rKK/5dz+7AooA/FOiv8AqIP4TCigD9rKK/5dz+" +
        "7AooA//9k=",
    ),
    (c) => c.charCodeAt(0),
  ),
} as const;

const JPEG_BASELINE = "1.2.840.10008.1.2.4.50";
const SECONDARY_CAPTURE = "1.2.840.10008.5.1.4.1.1.7";

export interface ColourJpegOptions {
  /** Modality (OT); PX, say, for a plugin that ingests panoramic X-ray. */
  readonly modality?: string;
  /** Patient ID; the pseudonym otherwise. */
  readonly patientId?: string;
  /** Series Description ("Synthetic colour capture"). */
  readonly description?: string;
}

/**
 * A secondary capture of {@link COLOUR_JPEG}: 8-bit colour (YBR_FULL_422) in JPEG Baseline, the
 * transfer syntax the DICOM image loader would otherwise decode through a Blob (M8).
 */
export function colourJpegDicom(pseudonym: string, options: ColourJpegOptions = {}): Uint8Array {
  const instanceUid = newUid();
  const meta = encodeElements([
    { tag: 0x0002_0001, vr: "OB", value: new Uint8Array([0, 1]) },
    text(0x0002_0002, "UI", SECONDARY_CAPTURE),
    text(0x0002_0003, "UI", instanceUid),
    text(0x0002_0010, "UI", JPEG_BASELINE),
    text(0x0002_0012, "UI", IMPLEMENTATION_UID),
  ]);
  const dataset = encodeElements([
    text(0x0008_0016, "UI", SECONDARY_CAPTURE),
    text(0x0008_0018, "UI", instanceUid),
    text(0x0008_0060, "CS", options.modality ?? "OT"),
    text(0x0008_0064, "CS", "SYN"),
    text(0x0008_103e, "LO", options.description ?? "Synthetic colour capture"),
    text(0x0010_0010, "PN", pseudonym),
    text(0x0010_0020, "LO", options.patientId ?? pseudonym),
    text(0x0020_000d, "UI", newUid()),
    text(0x0020_000e, "UI", newUid()),
    text(0x0020_0011, "IS", "1"),
    text(0x0020_0013, "IS", "1"),
    uint16(0x0028_0002, 3),
    text(0x0028_0004, "CS", "YBR_FULL_422"),
    uint16(0x0028_0006, 0),
    uint16(0x0028_0010, COLOUR_JPEG.height),
    uint16(0x0028_0011, COLOUR_JPEG.width),
    uint16(0x0028_0100, 8),
    uint16(0x0028_0101, 8),
    uint16(0x0028_0102, 7),
    uint16(0x0028_0103, 0),
    text(0x0028_2110, "CS", "01"),
    encapsulate(COLOUR_JPEG.bytes),
  ]);
  return concat([
    new Uint8Array(128),
    ascii("DICM"),
    encodeElements([uint32(0x0002_0000, meta.length)]),
    meta,
    dataset,
  ]);
}

// --- Ultrasound ---------------------------------------------------------------------------

const US_IMAGE_STORAGE = "1.2.840.10008.5.1.4.1.1.6.1";
const US_MULTI_FRAME_STORAGE = "1.2.840.10008.5.1.4.1.1.3.1";

function float64(tag: number, value: number): DataElement {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, true);
  return { tag, vr: "FD", value: bytes };
}

function int32(tag: number, value: number): DataElement {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setInt32(0, value, true);
  return { tag, vr: "SL", value: bytes };
}

/** The synthetic ultrasound's layout: a header band of "burned-in text" above the scan region. */
export const ULTRASOUND = {
  width: 64,
  height: 48,
  /** The header band's rows (0 to `band` − 1) are white: the scanner's burned-in text. */
  band: 8,
  /** Physical Delta X and Y of the scan region, in centimetres: half a millimetre a pixel. */
  delta: 0.05,
  /** Frame Time, in milliseconds (10 frames per second). */
  frameTime: 100,
} as const;

/** The value of pixel (x, y) of frame `f` of {@link ultrasoundDicom} below the header band. */
export const ultrasoundValue = (x: number, y: number, f: number) =>
  Math.min(250, 8 * f + 16 + ((x + y) % 2));

export interface UltrasoundOptions {
  /** Frames: 1 writes an Ultrasound Image (a still), more an Ultrasound Multi-frame Image. */
  readonly frames?: number;
  readonly patientId?: string;
  readonly description?: string;
  readonly studyUid?: string;
  /** Leaves out the Sequence of Ultrasound Regions. */
  readonly noRegions?: boolean;
}

/**
 * A synthetic ultrasound image (8-bit grey, explicit VR little endian): a white header band
 * standing for burned-in text (Burned In Annotation YES), then the scan region, calibrated by one
 * Sequence of Ultrasound Regions item (2D tissue, centimetres, {@link ULTRASOUND}.delta per
 * pixel). A multi-frame one is a cine loop at {@link ULTRASOUND}.frameTime; frame f's pixels are
 * {@link ultrasoundValue}.
 */
export function ultrasoundDicom(pseudonym: string, options: UltrasoundOptions = {}): Uint8Array {
  const { width, height, band, delta, frameTime } = ULTRASOUND;
  const frames = options.frames ?? 20;
  const sopClass = frames > 1 ? US_MULTI_FRAME_STORAGE : US_IMAGE_STORAGE;
  const instanceUid = newUid();
  const pixels = new Uint8Array(width * height * frames);
  for (let f = 0; f < frames; f++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        pixels[(f * height + y) * width + x] = y < band ? 255 : ultrasoundValue(x, y, f);
      }
    }
  }
  const meta = encodeElements([
    { tag: 0x0002_0001, vr: "OB", value: new Uint8Array([0, 1]) },
    text(0x0002_0002, "UI", sopClass),
    text(0x0002_0003, "UI", instanceUid),
    text(0x0002_0010, "UI", EXPLICIT_VR_LITTLE_ENDIAN),
    text(0x0002_0012, "UI", IMPLEMENTATION_UID),
  ]);
  const region = [
    uint16(0x0018_6012, 1),
    uint16(0x0018_6014, 1),
    uint32(0x0018_6016, 0),
    uint32(0x0018_6018, 0),
    uint32(0x0018_601a, band),
    uint32(0x0018_601c, width - 1),
    uint32(0x0018_601e, height - 1),
    int32(0x0018_6020, 0),
    int32(0x0018_6022, 0),
    uint16(0x0018_6024, 3),
    uint16(0x0018_6026, 3),
    float64(0x0018_602c, delta),
    float64(0x0018_602e, delta),
  ];
  const dataset = encodeElements([
    text(0x0008_0008, "CS", "ORIGINAL\\PRIMARY\\ABDOMINAL"),
    text(0x0008_0016, "UI", sopClass),
    text(0x0008_0018, "UI", instanceUid),
    text(0x0008_0020, "DA", "20240301"),
    text(0x0008_0060, "CS", "US"),
    text(0x0008_0070, "LO", "Synthetic"),
    text(0x0008_103e, "LO", options.description ?? (frames > 1 ? "Liver cine" : "Liver still")),
    text(0x0010_0010, "PN", pseudonym),
    text(0x0010_0020, "LO", options.patientId ?? pseudonym),
    ...(frames > 1
      ? [
          text(0x0018_0040, "IS", String(1000 / frameTime)),
          text(0x0018_1063, "DS", String(frameTime)),
        ]
      : []),
    ...(options.noRegions ? [] : [sequence(0x0018_6011, [region])]),
    text(0x0020_000d, "UI", options.studyUid ?? newUid()),
    text(0x0020_000e, "UI", newUid()),
    text(0x0020_0011, "IS", "1"),
    text(0x0020_0013, "IS", "1"),
    uint16(0x0028_0002, 1),
    text(0x0028_0004, "CS", "MONOCHROME2"),
    ...(frames > 1
      ? [
          text(0x0028_0008, "IS", String(frames)),
          { tag: 0x0028_0009, vr: "AT", value: new Uint8Array([0x18, 0x00, 0x63, 0x10]) },
        ]
      : []),
    uint16(0x0028_0010, height),
    uint16(0x0028_0011, width),
    uint16(0x0028_0100, 8),
    uint16(0x0028_0101, 8),
    uint16(0x0028_0102, 7),
    uint16(0x0028_0103, 0),
    text(0x0028_0301, "CS", "YES"),
    { tag: 0x7fe0_0010, vr: "OB", value: pixels },
  ]);
  return concat([
    new Uint8Array(128),
    ascii("DICM"),
    encodeElements([uint32(0x0002_0000, meta.length)]),
    meta,
    dataset,
  ]);
}

// --- NIfTI-1 -----------------------------------------------------------------------------------

/** How a NIfTI-1 file maps voxel indices to RAS+ millimetres (scanner-anatomical, code 1). */
type NiftiTransform =
  /** An sform: three rows `[a, b, c, offset]`; the qform stays unknown. */
  | { readonly sform: readonly (readonly number[])[] }
  /** A qform: quaternion parameters b, c, d, the offset, and qfac (±1). */
  | {
      readonly quatern: readonly [number, number, number];
      readonly offset: readonly [number, number, number];
      readonly qfac: 1 | -1;
    };

// --- Burned-in text -------------------------------------------------------------------

/** A single-file NIfTI-1 (`.nii`) of int16 voxels, millimetre units, empty free-text fields. */
function nifti1(
  dims: readonly [number, number, number],
  pixdim: readonly [number, number, number],
  transform: NiftiTransform,
  voxel: (i: number, j: number, k: number, t: number) => number,
  volumes = 1,
): Uint8Array {
  const [nx, ny, nz] = dims;
  const voxOffset = 352;
  const out = new Uint8Array(voxOffset + nx * ny * nz * volumes * 2);
  const view = new DataView(out.buffer);
  view.setInt32(0, 348, true);
  const rank = volumes > 1 ? 4 : 3;
  for (const [i, d] of [rank, nx, ny, nz, volumes, 1, 1, 1].entries()) {
    view.setInt16(40 + 2 * i, d, true);
  }
  view.setInt16(70, 4, true); // DT_INT16
  view.setInt16(72, 16, true);
  const qfac = "qfac" in transform ? transform.qfac : 1;
  for (const [i, p] of [qfac, ...pixdim, 0, 0, 0, 0].entries()) {
    view.setFloat32(76 + 4 * i, p, true);
  }
  view.setFloat32(108, voxOffset, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  out[123] = 2; // NIFTI_UNITS_MM
  if ("sform" in transform) {
    view.setInt16(254, 1, true); // sform_code: scanner; qform_code stays 0 (unknown).
    for (const [r, row] of transform.sform.entries()) {
      for (const [c, v] of row.entries()) view.setFloat32(280 + 16 * r + 4 * c, v, true);
    }
  } else {
    view.setInt16(252, 1, true); // qform_code: scanner; sform_code stays 0 (unknown).
    for (const [i, v] of [...transform.quatern, ...transform.offset].entries()) {
      view.setFloat32(256 + 4 * i, v, true);
    }
  }
  out.set(ascii("n+1\0"), 344);
  for (let t = 0; t < volumes; t++) {
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const at = voxOffset + 2 * (i + nx * (j + ny * (k + nz * t)));
          view.setInt16(at, voxel(i, j, k, t), true);
        }
      }
    }
  }
  return out;
}

/** An MR-like volume as NIfTI-1: int16 voxels and a scanner sform centred on the origin. */
export function niftiVolume(nx = 48, ny = 48, nz = 24, spacing = 4): Uint8Array {
  const offsets = [nx, ny, nz].map((n) => (-(n - 1) * spacing) / 2);
  const sform = [0, 1, 2].map((r) => [0, 1, 2].map((c) => (r === c ? spacing : 0)));
  for (const [r, row] of sform.entries()) row.push(offsets[r] ?? 0);
  return nifti1([nx, ny, nz], [spacing, spacing, spacing], { sform }, (x, y, z) =>
    mrValue(x / nx - 0.5, y / ny - 0.5, z / nz - 0.5),
  );
}

/** Values of {@link orientationPhantom}: a body box and one cube marker per positive RAS axis. */
export const ORIENTATION_PHANTOM = {
  body: 100,
  /** Centred 35 mm to the patient's right. */
  right: 400,
  /** Centred 35 mm anterior. */
  anterior: 700,
  /** Centred 35 mm superior. */
  superior: 1000,
} as const;

function orientationValue(x: number, y: number, z: number): number {
  const cube = (cx: number, cy: number, cz: number) =>
    Math.max(Math.abs(x - cx), Math.abs(y - cy), Math.abs(z - cz)) <= 8;
  if (cube(35, 0, 0)) return ORIENTATION_PHANTOM.right;
  if (cube(0, 35, 0)) return ORIENTATION_PHANTOM.anterior;
  if (cube(0, 0, 35)) return ORIENTATION_PHANTOM.superior;
  if (Math.abs(x) < 50 && Math.abs(y) < 60 && Math.abs(z) < 70) return ORIENTATION_PHANTOM.body;
  return 0;
}

/** The {@link ORIENTATION_PHANTOM} value at an LPS position (mm). */
export function orientationPhantomValue([x, y, z]: Vec3): number {
  return orientationValue(-x, -y, z);
}

/**
 * The orientation phantom as a DICOM series acquired in `plane` (64 × 64 pixels of 4 mm, 32
 * slices of 5 mm, values in Hounsfield units): whatever the plane, a viewer that places the images
 * correctly shows the same markers at the same patient positions.
 */
export function orientationCt(
  pseudonym: string,
  plane: CtPlane = "axial",
  options: Omit<CtSeriesOptions, "value" | "plane" | "size" | "slices"> = {},
): CtSeries {
  const geometry = { size: 64, slices: 32, plane };
  return ctSeries(pseudonym, {
    ...options,
    ...geometry,
    value: (x, y, slice) => orientationPhantomValue(ctPosition(x, y, slice, geometry)),
  });
}

const ENHANCED_CT_IMAGE_STORAGE = "1.2.840.10008.5.1.4.1.1.2.1";

/** A sequence of explicit-length items, each a data set. */
function sequence(tag: number, datasets: readonly (readonly DataElement[])[]): DataElement {
  return { tag, vr: "SQ", value: concat(datasets.map((ds) => item(0xe000, encodeElements(ds)))) };
}

export interface EnhancedCt {
  readonly studyUid: string;
  readonly seriesUid: string;
  /** One Enhanced CT Image Storage file per instance. */
  readonly files: Uint8Array[];
  /** For each file, the slice (inferior first, as {@link ctPosition} counts) of each frame. */
  readonly frames: number[][];
}

export interface EnhancedCtOptions
  extends Omit<CtSeriesOptions, "encoding" | "modality" | "burnedIn"> {
  /**
   * The slices each instance holds, frame by frame: one instance of every slice, inferior to
   * superior, when absent. The frames' positions are in the Per-frame Functional Groups, so any
   * order and split still makes the same volume.
   */
  readonly instances?: readonly (readonly number[])[];
  /**
   * Puts an Image Orientation (Patient) in each frame's Per-frame Functional Groups item instead
   * of the Shared one (the plane's): the given slice's. The positions stay the plane's.
   */
  readonly frameOrientation?: (slice: number) => readonly number[];
}

/**
 * The CT phantom of {@link ctSeries} as enhanced multi-frame instances (Enhanced CT Image Storage,
 * PS3.3 A.38): no top-level position or orientation; each frame's Image Position (Patient) is in
 * its Per-frame Functional Groups item (Plane Position Sequence), and the orientation, pixel
 * measures, rescale and window in the Shared Functional Groups. Pixel (x, y) of slice s lies where
 * {@link ctPosition} says, as in the single-frame series of the same options.
 */
export function enhancedCt(pseudonym: string, options: EnhancedCtOptions = {}): EnhancedCt {
  const { size = 64, slices = 16, plane = "axial" } = options;
  const value = options.value ?? ((x, y, slice) => ctValue(x, y, slice, size, slices));
  const instances = options.instances ?? [Array.from({ length: slices }, (_, s) => s)];
  const studyUid = options.studyUid ?? newUid();
  const seriesUid = newUid();
  const frameUid = newUid();
  const [r, c] = PLANES[plane];
  const files = instances.map((frames, n) => {
    const instanceUid = newUid();
    const pixels = new Uint8Array(size * size * 2 * frames.length);
    const view = new DataView(pixels.buffer);
    frames.forEach((slice, f) => {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          view.setUint16(((f * size + y) * size + x) * 2, value(x, y, slice, 1) + 1024, true);
        }
      }
    });
    const meta = encodeElements([
      { tag: 0x0002_0001, vr: "OB", value: new Uint8Array([0, 1]) },
      text(0x0002_0002, "UI", ENHANCED_CT_IMAGE_STORAGE),
      text(0x0002_0003, "UI", instanceUid),
      text(0x0002_0010, "UI", EXPLICIT_VR_LITTLE_ENDIAN),
      text(0x0002_0012, "UI", IMPLEMENTATION_UID),
    ]);
    const shared = [
      sequence(0x0028_9110, [[text(0x0018_0050, "DS", "5"), text(0x0028_0030, "DS", "4\\4")]]),
      ...(options.frameOrientation
        ? []
        : [sequence(0x0020_9116, [[text(0x0020_0037, "DS", [...r, ...c].join("\\"))]])]),
      sequence(0x0028_9145, [
        [
          text(0x0028_1052, "DS", "-1024"),
          text(0x0028_1053, "DS", "1"),
          text(0x0028_1054, "LO", "HU"),
        ],
      ]),
      sequence(0x0028_9132, [[text(0x0028_1050, "DS", "40"), text(0x0028_1051, "DS", "400")]]),
    ];
    const perFrame = frames.map((slice) => {
      const [ix, iy, iz] = ctPosition(0, 0, slice, { size, slices, plane });
      return [
        sequence(0x0020_9111, [[uint32Values(0x0020_9157, [n + 1, slice + 1])]]),
        sequence(0x0020_9113, [[text(0x0020_0032, "DS", `${ix}\\${iy}\\${iz}`)]]),
        ...(options.frameOrientation
          ? [
              sequence(0x0020_9116, [
                [text(0x0020_0037, "DS", options.frameOrientation(slice).map(ds).join("\\"))],
              ]),
            ]
          : []),
      ];
    });
    const dataset = encodeElements([
      text(0x0008_0008, "CS", "ORIGINAL\\PRIMARY\\AXIAL"),
      text(0x0008_0016, "UI", ENHANCED_CT_IMAGE_STORAGE),
      text(0x0008_0018, "UI", instanceUid),
      ...(options.studyDate ? [text(0x0008_0020, "DA", options.studyDate)] : []),
      text(0x0008_0060, "CS", "CT"),
      text(0x0008_103e, "LO", options.description ?? "Synthetic phantom"),
      text(0x0010_0010, "PN", pseudonym),
      text(0x0010_0020, "LO", options.patientId ?? pseudonym),
      text(0x0012_0062, "CS", "YES"),
      text(0x0020_000d, "UI", studyUid),
      text(0x0020_000e, "UI", seriesUid),
      text(0x0020_0011, "IS", "1"),
      text(0x0020_0013, "IS", String(n + 1)),
      text(0x0020_0052, "UI", frameUid),
      uint16(0x0028_0002, 1),
      text(0x0028_0004, "CS", "MONOCHROME2"),
      text(0x0028_0008, "IS", String(frames.length)),
      uint16(0x0028_0010, size),
      uint16(0x0028_0011, size),
      uint16(0x0028_0100, 16),
      uint16(0x0028_0101, 12),
      uint16(0x0028_0102, 11),
      uint16(0x0028_0103, 0),
      sequence(0x5200_9229, [shared]),
      sequence(0x5200_9230, perFrame),
      { tag: 0x7fe0_0010, vr: "OW", value: pixels },
    ]);
    return concat([
      new Uint8Array(128),
      ascii("DICM"),
      encodeElements([uint32(0x0002_0000, meta.length)]),
      meta,
      dataset,
    ]);
  });
  return { studyUid, seriesUid, files, frames: instances.map((frames) => [...frames]) };
}

/** A DS value: at most 16 characters. */
const ds = (value: number) => String(Number(value.toPrecision(10)));

function uint32Values(tag: number, values: readonly number[]): DataElement {
  const bytes = new Uint8Array(4 * values.length);
  const view = new DataView(bytes.buffer);
  for (const [i, value] of values.entries()) view.setUint32(4 * i, value, true);
  return { tag, vr: "UL", value: bytes };
}

/** {@link orientationCt} as enhanced multi-frame instances ({@link enhancedCt}). */
export function orientationEnhancedCt(
  pseudonym: string,
  plane: CtPlane = "axial",
  options: Omit<EnhancedCtOptions, "value" | "plane" | "size" | "slices"> = {},
): EnhancedCt {
  const geometry = { size: 64, slices: 32, plane };
  return enhancedCt(pseudonym, {
    ...options,
    ...geometry,
    value: (x, y, slice) => orientationPhantomValue(ctPosition(x, y, slice, geometry)),
  });
}

/**
 * A NIfTI-1 phantom defined in RAS+ millimetres (see {@link ORIENTATION_PHANTOM}), sampled on a
 * 41×37×33 grid of 3×4×5 mm voxels whose centre voxel sits at the origin. The storage differs:
 * - `sform-las`: an sform; i runs right to left, j posterior to anterior, k inferior to superior;
 * - `qform-rps`: a qform (180° about x, qfac −1); i runs left to right, j anterior to posterior.
 * A reader that maps either file correctly to patient space shows the same image. With `volumes`
 * over 1 the file is 4D (volume-v1.md §7): volume t holds the phantom's values times t + 1.
 */
export function orientationPhantom(storage: "sform-las" | "qform-rps", volumes = 1): Uint8Array {
  const dims = [41, 37, 33] as const;
  const pixdim = [3, 4, 5] as const;
  // Signed world step of each index axis, and the world position of voxel (0, 0, 0).
  const step = storage === "sform-las" ? [-3, 4, 5] : [3, -4, 5];
  const origin = step.map((s, axis) => (-s * ((dims[axis] ?? 1) - 1)) / 2);
  const transform: NiftiTransform =
    storage === "sform-las"
      ? {
          sform: [0, 1, 2].map((r) =>
            [0, 1, 2].map((c) => (r === c ? (step[r] ?? 0) : 0)).concat(origin[r] ?? 0),
          ),
        }
      : { quatern: [1, 0, 0], offset: [origin[0] ?? 0, origin[1] ?? 0, origin[2] ?? 0], qfac: -1 };
  return nifti1(
    dims,
    pixdim,
    transform,
    (i, j, k, t) =>
      orientationValue(
        (origin[0] ?? 0) + i * (step[0] ?? 0),
        (origin[1] ?? 0) + j * (step[1] ?? 0),
        (origin[2] ?? 0) + k * (step[2] ?? 0),
      ) *
      (t + 1),
    volumes,
  );
}

function mrValue(x: number, y: number, z: number): number {
  const brain = (x / 0.42) ** 2 + (y / 0.36) ** 2 + (z / 0.4) ** 2;
  if (brain > 1) return brain > 1.15 ? 0 : 300;
  if (Math.abs(x) < 0.06 && Math.abs(y) < 0.12 && Math.abs(z) < 0.15) return 150;
  if (Math.hypot(x - 0.15, y + 0.1, z - 0.05) < 0.09) return 900;
  return 600;
}

// --- PNG ---------------------------------------------------------------------------------------

function chunk(type: string, data: Uint8Array): Uint8Array {
  const head = new Uint8Array(8);
  const view = new DataView(head.buffer);
  view.setUint32(0, data.length);
  head.set(ascii(type), 4);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(concat([ascii(type), data])));
  return concat([head, data, crc]);
}

/** An 8-bit RGB "clinical photo": skin with an irregular pigmented lesion. No metadata. */
export function photoPng(width = 256, height = 192): Uint8Array {
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3); // Filter byte 0: none.
    for (let x = 0; x < width; x++) {
      const dx = x - width / 2;
      const dy = y - height / 2;
      const border = 40 + 6 * Math.sin(Math.atan2(dy, dx) * 5);
      const inLesion = Math.hypot(dx, dy) < border;
      const shade = ((x * 3 + y * 5) % 9) - 4;
      const rgb = inLesion ? [92, 58, 44] : [222, 180, 150];
      for (const [c, v] of rgb.entries()) {
        raw[row + 1 + 3 * x + c] = Math.max(0, Math.min(255, v + shade));
      }
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // Bit depth.
  header[9] = 2; // Truecolour.
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** What {@link grey16Png} holds: two halves of values above 8 bits. */
export const GREY16_PNG = { width: 64, height: 32, left: 1000, right: 1100 } as const;

/**
 * A 16-bit greyscale PNG of {@link GREY16_PNG}'s size: the left half `left`, the right
 * half `right`, with a ramp of ±8 down the rows, so an 8-bit reduction (value / 257) shows the two
 * halves nearly alike while a window on 1000–1100 tells them apart. Each row uses a filter in turn
 * (none, sub, up, average, Paeth), and `interlaced` stores it with Adam7, so a decoder's every path
 * runs.
 */
export function grey16Png({ interlaced = false } = {}): Uint8Array {
  const { width, height, left, right } = GREY16_PNG;
  const value = (x: number, y: number) =>
    (x < width / 2 ? left : right) + Math.round(((y - height / 2) / height) * 16);
  const passes = interlaced
    ? [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ]
    : [[0, 0, 1, 1]];
  const lines: Uint8Array[] = [];
  let row = 0;
  for (const [x0 = 0, y0 = 0, dx = 1, dy = 1] of passes) {
    const w = Math.ceil(Math.max(0, width - x0) / dx);
    let previous = new Uint8Array(w * 2);
    for (let y = y0; y < height && w > 0; y += dy) {
      const line = new Uint8Array(w * 2);
      for (let i = 0; i < w; i++) {
        const v = value(x0 + i * dx, y);
        line[2 * i] = v >> 8;
        line[2 * i + 1] = v & 0xff;
      }
      const filter = row++ % 5;
      lines.push(concat([new Uint8Array([filter]), filterLine(filter, line, previous, 2)]));
      previous = line;
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 16;
  header[9] = 0; // Greyscale.
  header[12] = interlaced ? 1 : 0;
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(concat(lines))),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** What {@link synthPng} writes. */
export interface SynthPngOptions {
  readonly width: number;
  readonly height: number;
  /** PNG colour type: 0 grey, 2 RGB, 3 palette, 4 grey and alpha, 6 RGBA. */
  readonly colourType: 0 | 2 | 3 | 4 | 6;
  /** 1, 2 or 4 (grey and palette only) or 8. */
  readonly bitDepth: 1 | 2 | 4 | 8;
  readonly interlaced?: boolean;
  /** PLTE's entries (colour type 3). */
  readonly palette?: readonly (readonly [number, number, number])[];
}

/**
 * A PNG of any colour type at 8 bits or fewer: `pixel(x, y)` gives the samples the colour
 * type stores (a palette index for type 3), packed most significant first below 8 bits. Each row
 * uses a filter in turn (none, sub, up, average, Paeth), and `interlaced` stores it with Adam7.
 */
export function synthPng(
  options: SynthPngOptions,
  pixel: (x: number, y: number) => readonly number[],
): Uint8Array {
  const { width, height, colourType, bitDepth, interlaced = false } = options;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const passes = interlaced
    ? [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ]
    : [[0, 0, 1, 1]];
  const bpp = Math.max(1, (channels * bitDepth) >> 3);
  const lines: Uint8Array[] = [];
  let row = 0;
  for (const [x0 = 0, y0 = 0, dx = 1, dy = 1] of passes) {
    const w = Math.ceil(Math.max(0, width - x0) / dx);
    if (w === 0) continue;
    const lineBytes = Math.ceil((w * channels * bitDepth) / 8);
    let previous = new Uint8Array(lineBytes);
    for (let y = y0; y < height; y += dy) {
      const line = new Uint8Array(lineBytes);
      let bit = 0;
      for (let i = 0; i < w; i++) {
        for (const sample of pixel(x0 + i * dx, y)) {
          const at = bit >> 3;
          line[at] = (line[at] ?? 0) | ((sample << (8 - bitDepth - (bit & 7))) & 0xff);
          bit += bitDepth;
        }
      }
      const filter = row++ % 5;
      lines.push(concat([new Uint8Array([filter]), filterLine(filter, line, previous, bpp)]));
      previous = line;
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = bitDepth;
  header[9] = colourType;
  header[12] = interlaced ? 1 : 0;
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    ...(options.palette ? [chunk("PLTE", Uint8Array.from(options.palette.flat()))] : []),
    chunk("IDAT", deflateSync(concat(lines))),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** Applies PNG filter `type` to a scanline (PNG §9), from the unfiltered line above. */
function filterLine(type: number, line: Uint8Array, above: Uint8Array, bpp: number): Uint8Array {
  const out = new Uint8Array(line.length);
  for (let i = 0; i < line.length; i++) {
    const a = i >= bpp ? (line[i - bpp] ?? 0) : 0;
    const b = above[i] ?? 0;
    const c = i >= bpp ? (above[i - bpp] ?? 0) : 0;
    const p = a + b - c;
    const paeth =
      Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c)
        ? a
        : Math.abs(p - b) <= Math.abs(p - c)
          ? b
          : c;
    const predictor = [0, a, b, (a + b) >> 1, paeth][type] ?? 0;
    out[i] = ((line[i] ?? 0) - predictor) & 0xff;
  }
  return out;
}

/** The colours of {@link orientationPng}'s markers. */
export const ORIENTATION_PNG = {
  width: 64,
  height: 32,
  background: [128, 128, 128],
  /** At the stored file's top-left corner (columns 0–11, rows 0–7). */
  red: [220, 30, 30],
  /** At the stored file's top-right corner (columns 52–63, rows 0–7). */
  blue: [30, 30, 220],
} as const;

/**
 * A 64×32 RGB PNG on grey with a red marker at its top-left corner and a blue one at its
 * top-right, and an EXIF orientation (1–8) in an `eXIf` chunk when given: viewers must turn the
 * picture, which the markers show.
 */
export function orientationPng(orientation?: number): Uint8Array {
  const { width, height, background, red, blue } = ORIENTATION_PNG;
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    for (let x = 0; x < width; x++) {
      const rgb = y < 8 && x < 12 ? red : y < 8 && x >= width - 12 ? blue : background;
      raw.set(rgb, row + 1 + 3 * x);
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = 2;
  // A little-endian TIFF with one IFD entry: Orientation (0x0112), SHORT, 1 value.
  const exif = new Uint8Array(26);
  const tiff = new DataView(exif.buffer);
  exif.set(ascii("II*\0"));
  tiff.setUint32(4, 8, true);
  tiff.setUint16(8, 1, true);
  tiff.setUint16(10, 0x0112, true);
  tiff.setUint16(12, 3, true);
  tiff.setUint32(14, 1, true);
  tiff.setUint16(18, orientation ?? 1, true);
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    ...(orientation === undefined ? [] : [chunk("eXIf", exif)]),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}

// --- Surface meshes ----------------------------------------------------------------------

/** The synthetic mesh: a UV sphere of `radius` millimetres around `centre`. */
export const SPHERE = {
  radius: 20,
  centre: [5, -3, 12] as const,
  rings: 12,
  segments: 24,
} as const;

/**
 * A UV sphere (`SPHERE`): its vertices (two poles, then ring by ring from the top) and triangles,
 * wound outwards. Vertices are in the order an STL's first appearances give, so a PLY or OBJ and an
 * STL of it number them alike.
 */
export function sphereMesh(): { positions: number[][]; faces: number[][] } {
  const { radius, centre, rings, segments } = SPHERE;
  const at = (ring: number, segment: number): number[] => {
    const polar = (Math.PI * ring) / rings;
    const azimuth = (2 * Math.PI * segment) / segments;
    return [
      centre[0] + radius * Math.sin(polar) * Math.cos(azimuth),
      centre[1] + radius * Math.cos(polar),
      centre[2] + radius * Math.sin(polar) * Math.sin(azimuth),
    ].map((value) => Math.fround(value));
  };
  // Triangles in order, corners as positions; the STL's welding numbers them.
  const triangles: number[][][] = [];
  for (let ring = 0; ring < rings; ring++) {
    for (let segment = 0; segment < segments; segment++) {
      const a = at(ring, segment);
      const b = at(ring, segment + 1);
      const c = at(ring + 1, segment);
      const d = at(ring + 1, segment + 1);
      if (ring > 0) triangles.push([a, b, c]);
      if (ring < rings - 1) triangles.push([b, d, c]);
    }
  }
  const positions: number[][] = [];
  const index = new Map<string, number>();
  const faces = triangles.map((corners) =>
    corners.map((corner) => {
      // Poles and the seam repeat positions: one vertex each.
      const key = corner.map((value) => (value === 0 ? 0 : value)).join(",");
      let found = index.get(key);
      if (found === undefined) {
        found = positions.length;
        index.set(key, found);
        positions.push(corner);
      }
      return found;
    }),
  );
  return { positions, faces };
}

/** A binary STL of the sphere, `header` in its 80-byte header. */
export function sphereStl(header = ""): Uint8Array {
  const { positions, faces } = sphereMesh();
  const bytes = new Uint8Array(84 + faces.length * 50);
  bytes.set(new TextEncoder().encode(header).subarray(0, 80));
  const view = new DataView(bytes.buffer);
  view.setUint32(80, faces.length, true);
  faces.forEach((corners, t) => {
    corners.forEach((vertex, c) => {
      (positions[vertex] ?? []).forEach((value, axis) => {
        view.setFloat32(84 + t * 50 + 12 + c * 12 + axis * 4, value, true);
      });
    });
  });
  return bytes;
}

/** An ASCII PLY of the sphere with vertex colours (red above the equator), `comment` in its header. */
export function spherePly(comment = ""): Uint8Array {
  const { positions, faces } = sphereMesh();
  const lines = [
    "ply",
    "format ascii 1.0",
    ...(comment ? [`comment ${comment}`] : []),
    `element vertex ${positions.length}`,
    "property float x",
    "property float y",
    "property float z",
    "property uchar red",
    "property uchar green",
    "property uchar blue",
    `element face ${faces.length}`,
    "property list uchar int vertex_indices",
    "end_header",
    ...positions.map(
      (p) => `${p.join(" ")} ${(p[1] ?? 0) > SPHERE.centre[1] ? "220 60 60" : "200 200 200"}`,
    ),
    ...faces.map((face) => `3 ${face.join(" ")}`),
  ];
  return new TextEncoder().encode(`${lines.join("\n")}\n`);
}

/** A Wavefront OBJ of the sphere, `comment` as its first line's comment and its object name. */
export function sphereObj(comment = ""): Uint8Array {
  const { positions, faces } = sphereMesh();
  const lines = [
    ...(comment ? [`# ${comment}`, `o ${comment.replace(/\s+/g, "_")}`] : []),
    ...positions.map((p) => `v ${p.join(" ")}`),
    ...faces.map((face) => `f ${face.map((vertex) => vertex + 1).join(" ")}`),
  ];
  return new TextEncoder().encode(`${lines.join("\n")}\n`);
}

// --- Signals -----------------------------------------------------------------------------

/**
 * The synthetic electrocardiogram: beats every `period` seconds, each a P wave, a QRS complex and
 * a T wave (Gaussian bumps, millivolts) with the R peak `rPeak` seconds into the beat; lead k is
 * scaled by `leadScale[k]`.
 */
export const ECG = {
  period: 0.8,
  rPeak: 0.25,
  seconds: 10,
  leadScale: [1, 0.8, -0.4, 0.6, 1.1, 0.9, 0.5, 0.7, 1, 1.2, 1.1, 0.9],
} as const;

const bump = (t: number, centre: number, width: number) =>
  Math.exp(-((t - centre) ** 2) / (2 * width * width));

/** Lead `lead`'s value in millivolts `time` seconds into the recording. */
export function ecgValue(time: number, lead = 0): number {
  const t = time % ECG.period;
  const r = ECG.rPeak;
  const value =
    0.15 * bump(t, r - 0.09, 0.025) -
    0.1 * bump(t, r - 0.02, 0.008) +
    1.2 * bump(t, r, 0.01) -
    0.25 * bump(t, r + 0.02, 0.008) +
    0.3 * bump(t, r + 0.2, 0.04);
  return value * (ECG.leadScale[lead % ECG.leadScale.length] ?? 1);
}

/** The times of the R peaks of {@link ecgValue} within `seconds`. */
export const ecgRPeaks = (seconds: number = ECG.seconds) =>
  Array.from({ length: Math.floor(seconds / ECG.period) }, (_, k) => k * ECG.period + ECG.rPeak);

export interface EcgWfdbOptions {
  /** Record (and signal file) name; PhysioNet's are numbers, others carry names. */
  readonly record?: string;
  /** Sample format: 212 (MIT-BIH) or 16. */
  readonly format?: 212 | 16;
  readonly rate?: number;
  readonly seconds?: number;
  /** Comment lines after the signal lines, as PhysioNet's age and sex lines. */
  readonly comments?: readonly string[];
}

/**
 * A two-lead ECG as a PhysioNet WFDB record (MLII and V5, MIT-BIH's layout): its header, with a
 * base time and date and `comments`, and its one signal file, gain 200 adu/mV, baseline 1024.
 */
export function ecgWfdb(options: EcgWfdbOptions = {}): {
  header: Uint8Array;
  data: Uint8Array;
  record: string;
} {
  const record = options.record ?? "100";
  const format = options.format ?? 212;
  const rate = options.rate ?? 360;
  const frames = Math.round((options.seconds ?? ECG.seconds) * rate);
  const leads = ["MLII", "V5"];
  const samples: number[] = [];
  for (let f = 0; f < frames; f++) {
    for (let lead = 0; lead < leads.length; lead++) {
      samples.push(Math.round(ecgValue(f / rate, lead) * 200) + 1024);
    }
  }
  let data: Uint8Array;
  if (format === 16) {
    data = new Uint8Array(samples.length * 2);
    const view = new DataView(data.buffer);
    samples.forEach((value, i) => {
      view.setInt16(i * 2, value, true);
    });
  } else {
    data = new Uint8Array((samples.length / 2) * 3);
    for (let i = 0; i < samples.length; i += 2) {
      const a = (samples[i] ?? 0) & 0xfff;
      const b = (samples[i + 1] ?? 0) & 0xfff;
      const at = (i / 2) * 3;
      data[at] = a & 0xff;
      data[at + 1] = ((a >> 8) & 0x0f) | ((b >> 4) & 0xf0);
      data[at + 2] = b & 0xff;
    }
  }
  const lines = [
    `${record} ${leads.length} ${rate} ${frames} 08:39:12 14/03/2024`,
    ...leads.map((lead) => `${record}.dat ${format} 200 11 1024 0 0 0 ${lead}`),
    ...(options.comments ?? ["# 69 M 1085 1629 x1", "# Aldomet, Inderal"]),
  ];
  return { header: ascii(`${lines.join("\n")}\n`), data, record };
}

/** The synthetic EEG: channel c is a sine of `frequencies[c]` hertz and 50 µV. */
export const EEG = {
  rate: 256,
  records: 10,
  labels: ["EEG Fp1-F7", "EEG F7-T7", "EEG T7-P7"],
  frequencies: [10, 6, 2],
  ecgRate: 128,
} as const;

/**
 * An EDF+ recording (EDF+C) of {@link EEG}'s three channels in microvolts, an ECG lead in
 * millivolts at half their rate and an annotation signal, ten one-second data records. The header
 * names `patient` and a start date and time; one annotation's text is `annotation`.
 */
export function eegEdf(patient: string, annotation = "Eyes closed"): Uint8Array {
  const { rate, records, labels, frequencies, ecgRate } = EEG;
  const annotationBytes = 120;
  const signals = [
    ...labels.map((label) => ({ label, unit: "uV", min: -500, max: 500, spr: rate })),
    { label: "ECG", unit: "mV", min: -5, max: 5, spr: ecgRate },
    { label: "EDF Annotations", unit: "", min: -1, max: 1, spr: annotationBytes / 2 },
  ];
  const count = signals.length;
  const pad = (value: string | number, width: number) =>
    String(value).padEnd(width, " ").slice(0, width);
  const head = [
    pad("0", 8),
    pad(`${patient.replace(/\s+/g, "_")} F 02-MAY-1951 ${patient.replace(/\s+/g, "_")}`, 80),
    pad("Startdate 14-MAR-2024 EEG-0042 Dr_Bianchi Nihon_Kohden", 80),
    "14.03.24",
    "09.15.30",
    pad(256 * (count + 1), 8),
    pad("EDF+C", 44),
    pad(records, 8),
    pad(1, 8),
    pad(count, 4),
    ...signals.map((s) => pad(s.label, 16)),
    ...signals.map((s) => pad(s.label.startsWith("EDF") ? "" : "AgAgCl electrode", 80)),
    ...signals.map((s) => pad(s.unit, 8)),
    ...signals.map((s) => pad(s.min, 8)),
    ...signals.map((s) => pad(s.max, 8)),
    ...signals.map(() => pad(-32768, 8)),
    ...signals.map(() => pad(32767, 8)),
    ...signals.map((s) => pad(s.label.startsWith("EDF") ? "" : "HP:0.1Hz LP:70Hz", 80)),
    ...signals.map((s) => pad(s.spr, 8)),
    ...signals.map(() => pad("Reserved by Rossi", 32)),
  ].join("");
  const recordBytes = signals.reduce((sum, s) => sum + s.spr * 2, 0);
  const data = new Uint8Array(records * recordBytes);
  const view = new DataView(data.buffer);
  const digital = (value: number, min: number, max: number) =>
    Math.round(((value - min) / (max - min)) * 65535 - 32768);
  for (let r = 0; r < records; r++) {
    let at = r * recordBytes;
    labels.forEach((_, c) => {
      for (let i = 0; i < rate; i++) {
        const t = r + i / rate;
        view.setInt16(
          at,
          digital(50 * Math.sin(2 * Math.PI * (frequencies[c] ?? 1) * t), -500, 500),
          true,
        );
        at += 2;
      }
    });
    for (let i = 0; i < ecgRate; i++) {
      view.setInt16(at, digital(ecgValue(r + i / ecgRate), -5, 5), true);
      at += 2;
    }
    const tal = `+${r}\x14\x14\x00${r === 2 ? `+2.5\x150.5\x14${annotation}\x14\x00` : ""}`;
    data.set(ascii(tal).subarray(0, annotationBytes), at);
  }
  return concat([ascii(head), data]);
}

/** The 12 leads of {@link ecgDicom}, as their Channel Source codes' meanings (SCPECG). */
export const ECG_LEADS = [
  "I",
  "II",
  "III",
  "aVR",
  "aVL",
  "aVF",
  "V1",
  "V2",
  "V3",
  "V4",
  "V5",
  "V6",
];

/**
 * A 12-lead ECG (12-lead ECG Waveform Storage, explicit VR little endian): one ORIGINAL multiplex
 * group of {@link ECG}.seconds at 500 Hz, 16-bit signed samples at 2.5 µV each; each channel has a
 * label and a source code, and the patient is `pseudonym`.
 */
export function ecgDicom(pseudonym: string, options: { patientId?: string } = {}): Uint8Array {
  const rate = 500;
  const samples = ECG.seconds * rate;
  const sensitivity = 2.5;
  const data = new Uint8Array(samples * ECG_LEADS.length * 2);
  const view = new DataView(data.buffer);
  for (let i = 0; i < samples; i++) {
    for (let c = 0; c < ECG_LEADS.length; c++) {
      view.setInt16(
        (i * ECG_LEADS.length + c) * 2,
        Math.round((ecgValue(i / rate, c) * 1000) / sensitivity),
        true,
      );
    }
  }
  const sopClass = "1.2.840.10008.5.1.4.1.1.9.1.1";
  const instanceUid = newUid();
  const meta = encodeElements([
    { tag: 0x0002_0001, vr: "OB", value: new Uint8Array([0, 1]) },
    text(0x0002_0002, "UI", sopClass),
    text(0x0002_0003, "UI", instanceUid),
    text(0x0002_0010, "UI", EXPLICIT_VR_LITTLE_ENDIAN),
    text(0x0002_0012, "UI", IMPLEMENTATION_UID),
  ]);
  const code = (value: string, scheme: string, meaning: string) => [
    text(0x0008_0100, "SH", value),
    text(0x0008_0102, "SH", scheme),
    text(0x0008_0104, "LO", meaning),
  ];
  const channels = ECG_LEADS.map((lead, c) => [
    text(0x003a_0203, "SH", `Lead ${lead}`),
    sequence(0x003a_0208, [code(`5.6.3-9-${c + 1}`, "SCPECG", lead)]),
    text(0x003a_0210, "DS", String(sensitivity)),
    sequence(0x003a_0211, [code("uV", "UCUM", "microvolt")]),
    text(0x003a_0212, "DS", "1"),
    text(0x003a_0213, "DS", "0"),
    uint16(0x003a_021a, 16),
  ]);
  const group = [
    text(0x003a_0004, "CS", "ORIGINAL"),
    uint16(0x003a_0005, ECG_LEADS.length),
    uint32(0x003a_0010, samples),
    text(0x003a_001a, "DS", String(rate)),
    text(0x003a_0020, "SH", "RHYTHM"),
    sequence(0x003a_0200, channels),
    uint16(0x5400_1004, 16),
    text(0x5400_1006, "CS", "SS"),
    { tag: 0x5400_1010, vr: "OW", value: data },
  ];
  const dataset = encodeElements([
    text(0x0008_0016, "UI", sopClass),
    text(0x0008_0018, "UI", instanceUid),
    text(0x0008_0020, "DA", "20240314"),
    text(0x0008_0060, "CS", "ECG"),
    text(0x0008_0070, "LO", "Synthetic"),
    text(0x0008_103e, "LO", "Resting ECG"),
    text(0x0010_0010, "PN", pseudonym),
    text(0x0010_0020, "LO", options.patientId ?? pseudonym),
    text(0x0020_000d, "UI", newUid()),
    text(0x0020_000e, "UI", newUid()),
    text(0x0020_0011, "IS", "1"),
    text(0x0020_0013, "IS", "1"),
    sequence(0x5400_0100, [group]),
  ]);
  return concat([
    new Uint8Array(128),
    ascii("DICM"),
    encodeElements([uint32(0x0002_0000, meta.length)]),
    meta,
    dataset,
  ]);
}
