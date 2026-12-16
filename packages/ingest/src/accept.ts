/**
 * Accept rules (spec §5): which files a modality plugin takes, from their names and first bytes.
 * The upload page runs them on every file, so this module imports nothing heavy: a DICOM file's
 * Modality is read by walking the start of its data set, without a DICOM library.
 */
import type { AcceptRule, FileProbe } from "@yggdrasil/plugin-api";
import { dicomLayout, EXPLICIT_LITTLE, IMPLICIT_LITTLE } from "./bare.ts";

export type FileFormat =
  | "dicom"
  | "nifti"
  | "nrrd"
  | "png"
  | "jpeg"
  | "heic"
  | "mp4"
  | "webm"
  | "tiff"
  | "stl"
  | "ply"
  | "obj"
  | "edf"
  | "wfdb";

/** What one plugin ingests. */
export interface IngestConfig {
  /** Its descriptor's formats that it reads. */
  readonly formats: readonly FileFormat[];
  /** The DICOM Modality values (0008,0060) it takes, upper case. */
  readonly dicomModalities: readonly string[];
  /**
   * Pixel risk flags the plugin adds to series of other formats, besides the format's own: a cine
   * loop's MP4 is flagged `ultrasound` as well as `video`.
   */
  readonly fileRiskFlags?: Partial<Readonly<Record<FileFormat, readonly string[]>>>;
  /**
   * Each DICOM instance is a series of its own: a waveform instance is one recording,
   * and a series is one recording.
   */
  readonly seriesPerInstance?: boolean;
}

/** Enough of a DICOM file to reach Modality in all but unusual files. */
const DICOM_HEAD = 16 * 1024;

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ascii = (bytes: Uint8Array, from: number, length: number) =>
  String.fromCharCode(...bytes.subarray(from, from + length));
const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0) =>
  prefix.every((byte, i) => bytes[at + i] === byte);

export const isDicom = (head: Uint8Array) => ascii(head, 128, 4) === "DICM";
export const isPng = (head: Uint8Array) => startsWith(head, PNG);
export const isJpeg = (head: Uint8Array) => startsWith(head, [0xff, 0xd8, 0xff]);
export const isGzip = (head: Uint8Array) => startsWith(head, [0x1f, 0x8b]);
/** Brands of HEVC-coded HEIF still images; AVIF and image sequences are not among them. */
const HEIC_BRANDS = new Set(["heic", "heix", "heim", "heis"]);
/** Brands of HEIF and AVIF images and image sequences: pictures, not videos. */
const HEIF_BRANDS = new Set([
  ...HEIC_BRANDS,
  "mif1",
  "msf1",
  "miaf",
  "avif",
  "avis",
  "hevc",
  "hevx",
]);

/** The brands of a file type box at the start of `head`: major, then compatible. */
function ftypBrands(head: Uint8Array): string[] {
  if (head.length < 16 || ascii(head, 4, 4) !== "ftyp") return [];
  const size = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(0);
  if (size < 16) return [];
  const brands = [ascii(head, 8, 4)];
  for (let at = 16; at + 4 <= Math.min(size, head.length); at += 4) brands.push(ascii(head, at, 4));
  return brands;
}

/** A HEIC still image: a file type box naming a HEIC brand, major or compatible. */
export const isHeic = (head: Uint8Array) =>
  ftypBrands(head).some((brand) => HEIC_BRANDS.has(brand));

/**
 * An MP4 or QuickTime file: a file type box first (but a HEIF or AVIF picture's), or (older
 * QuickTime files) a movie, media data or free box first in a file named as a video.
 */
export function isMp4({ head, name }: FileProbe): boolean {
  const type = ascii(head, 4, 4);
  if (type === "ftyp") return !ftypBrands(head).some((brand) => HEIF_BRANDS.has(brand));
  return (
    ["moov", "mdat", "wide", "free", "skip"].includes(type) && /\.(?:mov|mp4|m4v)$/i.test(name)
  );
}
/** A WebM or Matroska file: the EBML magic number. */
export const isWebm = (head: Uint8Array) => startsWith(head, [0x1a, 0x45, 0xdf, 0xa3]);
/** A TIFF or BigTIFF file, either byte order (whole-slide images). */
export const isTiff = (head: Uint8Array) =>
  startsWith(head, [0x49, 0x49, 0x2a, 0x00]) ||
  startsWith(head, [0x4d, 0x4d, 0x00, 0x2a]) ||
  startsWith(head, [0x49, 0x49, 0x2b, 0x00]) ||
  startsWith(head, [0x4d, 0x4d, 0x00, 0x2b]);
/** A PLY mesh: its magic line. */
export const isPly = (head: Uint8Array) =>
  ascii(head, 0, 4) === "ply\n" || ascii(head, 0, 5) === "ply\r\n";
/** An STL mesh, binary or ASCII, by its name: binary STL has no signature. */
export const isStl = (name: string) => /\.stl$/i.test(name);
/** A Wavefront OBJ mesh, by its name: OBJ is text with no signature. */
export const isObj = (name: string) => /\.obj$/i.test(name);
/** An EDF or EDF+ file (`0` and seven spaces), or BDF (0xFF `BIOSEMI`). */
export const isEdf = (head: Uint8Array) =>
  ascii(head, 0, 8) === "0       " ||
  startsWith(head, [0xff, 0x42, 0x49, 0x4f, 0x53, 0x45, 0x4d, 0x49]);
/** A WFDB record's header, by its name: WFDB headers are text with no signature. */
export const isWfdbHeader = (name: string) => /\.hea$/i.test(name);
/** A WFDB signal file, by its name: its header names it, so the ingest worker pairs them. */
export const isWfdbData = (name: string) => /\.dat$/i.test(name);
/** An NRRD header, attached or detached (`.nhdr`). */
export const isNrrd = (head: Uint8Array) => ascii(head, 0, 7) === "NRRD000";

/**
 * A single-file NIfTI-1 or NIfTI-2 (either byte order), or a gzipped `.nii.gz` by its name; or
 * either file of a two-file pair: the header (`.hdr`, by its magic, or `.hdr.gz` by name) and the
 * voxels (`.img`, `.img.gz`, by name), which the ingest worker pairs.
 */
export function isNifti(probe: FileProbe): boolean {
  return niftiKind(probe) !== undefined;
}

/** Which NIfTI file a probe is: a single file, a pair's header or a pair's voxels. */
export function niftiKind(probe: FileProbe): "single" | "header" | "image" | undefined {
  const { head, name } = probe;
  if (isNiftiImage(name)) return "image";
  if (isGzip(head)) {
    if (/\.nii\.gz$/i.test(name)) return "single";
    return /\.hdr\.gz$/i.test(name) ? "header" : undefined;
  }
  if (head.length < 348) return undefined;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const size = (little: boolean) => view.getInt32(0, little);
  const magic = [size(true), size(false)].includes(348)
    ? ascii(head, 344, 4)
    : [size(true), size(false)].includes(540)
      ? ascii(head, 4, 4)
      : "";
  if (magic === "n+1\0" || magic === "n+2\0") return "single";
  if (magic === "ni1\0" || magic === "ni2\0") return "header";
  return undefined;
}

/** The voxel file of a two-file NIfTI pair, by name. */
export const isNiftiImage = (name: string) => /\.img(?:\.gz)?$/i.test(name);

/**
 * A detached NRRD's data file, by name: its header names it, so the ingest worker pairs them and
 * reports unpaired ones.
 */
export const isNrrdData = (name: string) => /\.(?:raw|raw\.gz|raw\.bz2|zraw)$/i.test(name);

/** A file named as DICOM, which the ingest worker refuses when it is not (`not-part10`). */
export const isDicomName = (name: string) => /\.(?:dcm|dicom|dic)$/i.test(name);

/** The Media Storage SOP Class of a DICOMDIR, a media's index of its files (PS3.10 §8.6). */
const DICOMDIR_CLASS = "1.2.840.10008.1.3.10";

/**
 * Whether a Part 10 file is a DICOMDIR: the index every DICOM CD or USB export carries beside
 * its images. It holds no image, so an upload leaves it out without listing it as refused.
 */
export function isDicomdir(head: Uint8Array, size = head.length): boolean {
  const layout = dicomLayout(head, size);
  if (layout?.kind !== "part10") return false;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let at = 132;
  while (at + 8 <= head.length && view.getUint16(at, true) === 0x0002) {
    const element = readElement(view, at, true, true);
    if (!element || element.length === undefined) return false;
    if (view.getUint16(at + 2, true) === 0x0002) {
      return ascii(head, element.value, element.length).replace(/[\0 ]+$/, "") === DICOMDIR_CLASS;
    }
    at = element.value + element.length;
  }
  return false;
}

/**
 * The Modality of a DICOM file from its first bytes: the value, null when the data set has none,
 * or undefined when the bytes do not tell (a deflated data set, one whose elements before
 * Modality do not fit in them, or not DICOM). Files without the Part 10 preamble count.
 */
export function dicomModality(head: Uint8Array, size = head.length): string | null | undefined {
  const layout = dicomLayout(head, size);
  if (!layout) return undefined;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  // File meta information: explicit VR little endian, group 0002.
  let at = layout.kind === "part10" ? 132 : 0;
  let syntax = layout.kind === "bare" ? (layout.explicit ? EXPLICIT_LITTLE : IMPLICIT_LITTLE) : "";
  while (layout.kind !== "bare" && at + 8 <= head.length && view.getUint16(at, true) === 0x0002) {
    const element = readElement(view, at, true, true);
    if (!element || element.length === undefined) return undefined;
    if (view.getUint16(at + 2, true) === 0x0010) {
      syntax = ascii(head, element.value, element.length).replace(/[\0 ]+$/, "");
    }
    at = element.value + element.length;
  }
  if (syntax === "1.2.840.10008.1.2.1.99") return undefined; // Deflated.
  const explicit = syntax !== "1.2.840.10008.1.2";
  const little = syntax !== "1.2.840.10008.1.2.2";
  while (at + 8 <= head.length) {
    const group = view.getUint16(at, little);
    const number = view.getUint16(at + 2, little);
    const tag = group * 0x10000 + number;
    if (tag > 0x0008_0060) return null;
    const element = readElement(view, at, explicit, little);
    if (!element) return undefined;
    if (element.length === undefined) {
      const end = skipUndefined(view, element.value, explicit, little);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    if (element.value + element.length > head.length) return undefined;
    if (tag === 0x0008_0060) {
      return ascii(head, element.value, element.length)
        .replace(/[\0 ]+$/, "")
        .trim()
        .toUpperCase();
    }
    at = element.value + element.length;
  }
  return undefined;
}

const LONG_VRS = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "SQ", "UC", "UN", "UR", "UT"]);

/** Where an element's value starts and its length (undefined: undefined length). */
function readElement(
  view: DataView,
  at: number,
  explicit: boolean,
  little: boolean,
): { value: number; length: number | undefined } | undefined {
  const group = view.getUint16(at, little);
  // Items and delimiters (FFFE,xxxx) have no VR, whatever the transfer syntax.
  if (!explicit || group === 0xfffe) {
    const length = view.getUint32(at + 4, little);
    return { value: at + 8, length: length === 0xffff_ffff ? undefined : length };
  }
  const vr = String.fromCharCode(view.getUint8(at + 4), view.getUint8(at + 5));
  if (!/^[A-Z]{2}$/.test(vr)) return undefined;
  if (!LONG_VRS.has(vr)) return { value: at + 8, length: view.getUint16(at + 6, little) };
  if (at + 12 > view.byteLength) return undefined;
  const length = view.getUint32(at + 8, little);
  return { value: at + 12, length: length === 0xffff_ffff ? undefined : length };
}

/** Skips the items of an undefined-length sequence; returns the offset after its delimiter. */
function skipUndefined(
  view: DataView,
  at: number,
  explicit: boolean,
  little: boolean,
): number | undefined {
  while (at + 8 <= view.byteLength) {
    const group = view.getUint16(at, little);
    const number = view.getUint16(at + 2, little);
    const element = readElement(view, at, explicit, little);
    if (!element) return undefined;
    if (group === 0xfffe && number === 0xe0dd) return element.value; // Sequence delimiter.
    if (group === 0xfffe && number === 0xe00d) {
      at = element.value; // Item delimiter.
      continue;
    }
    if (group === 0xfffe && number === 0xe000 && element.length === undefined) {
      at = element.value; // An undefined-length item: walk its elements.
      continue;
    }
    if (element.length === undefined) {
      const end = skipUndefined(view, element.value, explicit, little);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    at = element.value + element.length;
  }
  return undefined;
}

/** The accept rules of a plugin that ingests `config` (one per format). */
export function acceptRules(config: IngestConfig): AcceptRule[] {
  const rules: Record<FileFormat, AcceptRule> = {
    dicom: {
      format: "dicom",
      headBytes: DICOM_HEAD,
      matches: ({ head, name, size }) => {
        // Files named as DICOM that are not go to the first plugin, which says why (`not-part10`).
        if (!dicomLayout(head, size)) return isDicomName(name);
        // A CD's index of its files has no Modality, but is no image either: no plugin takes it.
        if (isDicomdir(head, size)) return false;
        const modality = dicomModality(head, size);
        // Undecided files go to the first plugin; its ingest checks the parsed Modality.
        return modality === undefined || config.dicomModalities.includes(modality ?? "");
      },
    },
    nifti: { format: "nifti", headBytes: 348, matches: isNifti },
    nrrd: {
      format: "nrrd",
      headBytes: 8,
      matches: (probe) => isNrrd(probe.head) || isNrrdData(probe.name),
    },
    png: { format: "png", headBytes: 8, matches: ({ head }) => isPng(head) },
    jpeg: { format: "jpeg", headBytes: 3, matches: ({ head }) => isJpeg(head) },
    heic: { format: "heic", headBytes: 64, matches: ({ head }) => isHeic(head) },
    mp4: { format: "mp4", headBytes: 64, matches: isMp4 },
    webm: { format: "webm", headBytes: 4, matches: ({ head }) => isWebm(head) },
    tiff: { format: "tiff", headBytes: 4, matches: ({ head }) => isTiff(head) },
    stl: { format: "stl", headBytes: 0, matches: ({ name }) => isStl(name) },
    ply: { format: "ply", headBytes: 5, matches: ({ head }) => isPly(head) },
    obj: { format: "obj", headBytes: 0, matches: ({ name }) => isObj(name) },
    edf: { format: "edf", headBytes: 8, matches: ({ head }) => isEdf(head) },
    wfdb: {
      format: "wfdb",
      headBytes: 0,
      matches: ({ name }) => isWfdbHeader(name) || isWfdbData(name),
    },
  };
  return config.formats.map((format) => rules[format]);
}
