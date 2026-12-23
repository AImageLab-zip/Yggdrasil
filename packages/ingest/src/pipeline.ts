/**
 * The ingest pipeline of the built-in imaging plugins (spec §5, §7): it runs in an ingest
 * worker, parses and groups the files routed to the plugin, and de-identifies them with
 * `@yggdrasil/deid`, keeping plaintext in memory.
 *
 * Grouping: DICOM files group by Patient ID, Study and Series Instance UID, one asset per
 * instance. Other formats name no patient, so each file is a series of its own, and the folder
 * that holds it stands for the patient and the study (`BraTS_001/BraTS_001_t1.nii.gz`); loose
 * files share one patient and study. A detached NRRD header and its data files are one asset, and so
 * are the two files of a NIfTI `.hdr`/`.img` pair.
 *
 * Cost: the scan reads a DICOM file only up to its pixel data, and the review, `describe`
 * and `identify` de-identify or read that header alone; only `prepare` reads and de-identifies
 * the whole file, once per upload of it.
 */
import { checkImageSize } from "@yggdrasil/cornerstone/image-size";
import {
  DeidError,
  type DeidResult,
  deidentify,
  deidentifyHeic,
  deidentifyJpeg,
  deidentifyMesh,
  deidentifyMp4,
  deidentifyNifti,
  deidentifyNiftiPair,
  deidentifyNrrd,
  deidentifyPart10,
  deidentifyPng,
  deidentifySlide,
  deidentifyWebm,
  dicomHeaderLength,
  dicomReceipt,
  fileReceipt,
  gunzipHead,
  importUidKey,
  NIFTI_REVIEW_BYTES,
  nrrdDataFiles,
  nrrdEncoding,
  readPart10,
  remapUid,
  reviewNifti,
  reviewNiftiPair,
  reviewNrrd,
  UnsupportedSlide,
} from "@yggdrasil/deid";
import { MESH_RISK, readMesh } from "@yggdrasil/deid/mesh";
import {
  deidentifyEdf,
  deidentifyWfdbData,
  deidentifyWfdbHeader,
  edfChannels,
  edfHeaderBytes,
  readEdfHeader,
  readWaveform,
  readWfdbHeader,
  shownGroup,
  UnsupportedSignal,
  WFDB_RECORD,
  waveformChannels,
  wfdbChannels,
  wfdbFileName,
  wfdbFiles,
  wfdbFrames,
} from "@yggdrasil/deid/signal";
import {
  dicomFrameIndex,
  dicomSlideStructure,
  readDicomSlide,
  readSlide,
} from "@yggdrasil/deid/slide";
import { bufferSource } from "@yggdrasil/deid/video";
import type {
  AssetChange,
  AssetReview,
  FileProbe,
  IngestContext,
  IngestPipeline,
  PixelPreview,
  PreparedAsset,
  ScannedSeries,
} from "@yggdrasil/plugin-api";
import { transfer } from "@yggdrasil/plugin-api/rpc";
import type { AssetMeta } from "@yggdrasil/specs";
import {
  acceptRules,
  type FileFormat,
  type IngestConfig,
  isGzip,
  isNrrd,
  isNrrdData,
  isWfdbHeader,
  niftiKind,
} from "./accept.ts";
import { dicomLayout, wrapPart10 } from "./bare.ts";
import {
  type DicomFileInfo,
  fileInfo,
  privateDiffusion,
  seriesOf,
  structureOf,
  studyOf,
  text,
} from "./dicom.ts";
import { assignEntry, candidateEntries, deidOf, matchSequence, sourceFolder } from "./match.ts";
import { type PictureSize, pictureSize } from "./pictureSize.ts";
import { decodeHeic, decodePicture, dicomPicture, NoPreview } from "./preview.ts";

/** Why a file the plugin was given is not ingested (`ScanResult.rejected`). */
export type RejectCode =
  /** Not a file of the plugin's formats. */
  | "format"
  /** Not a valid file of its format. */
  | "unreadable"
  /**
   * Named as DICOM, but neither Part 10 (preamble and `DICM`) nor a data set that starts with a
   * valid group 0002 or 0008 element.
   */
  | "not-part10"
  /** Larger than {@link MAX_FILE_BYTES}, which de-identification cannot hold in memory. */
  | "too-large"
  /** An image with more pixels, or a longer side, than a browser shows (`checkImageSize`). */
  | "image-size"
  /** A DICOM Modality the plugin does not take. */
  | "modality"
  /**
   * A DICOM file whose pixel data ends before the length its header gives, or that has the
   * image's attributes and no pixel data: a file cut short (in a copy, a transfer).
   */
  | "truncated"
  /** The same DICOM instance again. */
  | "duplicate"
  /** No manifest entry takes its format. */
  | "no-entry"
  /** A detached NRRD header whose data file is not among the files, or a data file no header names. */
  | "nrrd-data"
  /** An NRRD whose data is bzip2-compressed, which no vetted decoder reads, or its data file. */
  | "nrrd-bzip2"
  /** A NIfTI `.hdr` without its `.img` in the same folder, or an `.img` without its `.hdr`. */
  | "nifti-pair"
  /**
   * An AVI video where the project takes videos: not converted in the browser, so the
   * reader converts it to MP4 or WebM first.
   */
  | "avi"
  /**
   * A whole-slide image in a form this app does not read: Hamamatsu NDPI, MIRAX
   * (`.mrxs`), or tiles in JPEG 2000 or another compression viewers do not decode. Not converted
   * in the browser either: the reader converts it to a pyramidal TIFF or OME-TIFF first.
   */
  | "slide-format"
  /**
   * A DICOM whole-slide image's label, overview or thumbnail picture (Image Type LABEL, OVERVIEW,
   * THUMBNAIL): left out, since the label and the overview show the glass slide's label
   * (a name, a barcode), and viewers build their own overview from the coarsest level.
   */
  | "slide-label"
  /**
   * A mesh file this app does not read: a point cloud (no faces), an unknown PLY format,
   * an inconsistent STL or OBJ. Not converted either: the reader exports it again as a mesh.
   */
  | "mesh-format"
  /**
   * A recording in a form this app does not read: EDF+D (discontinuous), annotation-only
   * EDF files, multi-segment WFDB records or WFDB formats other than 16, 61, 80, 160, 212, 24 and
   * 32, DICOM waveforms in µ-law or A-law. Not converted either: the reader converts it first.
   */
  | "signal-format"
  /** A WFDB header whose signal files are not among the files, or a signal file no header names. */
  | "wfdb-data";

const MEDIA_TYPES: Readonly<Record<FileFormat, string>> = {
  dicom: "application/dicom",
  nifti: "application/octet-stream",
  nrrd: "application/octet-stream",
  png: "image/png",
  jpeg: "image/jpeg",
  heic: "image/heic",
  mp4: "video/mp4",
  webm: "video/webm",
  tiff: "image/tiff",
  stl: "model/stl",
  ply: "application/octet-stream",
  obj: "model/obj",
  edf: "application/octet-stream",
  wfdb: "application/octet-stream",
};

/**
 * Risks left in the pixels of formats that name none: camera and screen pictures (`photo`) and
 * videos (`video`: faces, and text an endoscopy tower burns in).
 */
const RISK_FLAGS: Partial<Record<FileFormat, readonly string[]>> = {
  png: ["photo"],
  jpeg: ["photo"],
  heic: ["photo"],
  mp4: ["video"],
  webm: ["video"],
  tiff: ["slide"],
  stl: [MESH_RISK],
  ply: [MESH_RISK],
  obj: [MESH_RISK],
};

/**
 * The largest file ingest reads: de-identification holds a file in one buffer, and
 * `@yggdrasil/deid` refuses to inflate past 2 GiB (`MAX_INFLATED`) as well.
 */
export const MAX_FILE_BYTES = 2 ** 31;

/** Why an image of this size is refused, if it is: no viewer could show it once uploaded. */
function tooLarge(size: PictureSize | undefined): Problem | undefined {
  if (!size) return undefined;
  try {
    checkImageSize(size.width, size.height);
    return undefined;
  } catch (error) {
    return { code: "image-size", detail: errorDetail(error) };
  }
}

/** Formats whose pixels a thumbnail is made from, DICOM besides. */
const PICTURES: ReadonlySet<FileFormat> = new Set(["png", "jpeg", "heic"]);

/** The DICOM fields the pseudonym is written over. */
const PSEUDONYM_FIELDS = ["PatientName", "PatientID"] as const;

/** Leading bytes the scan reads of every file, for the accept rules and most DICOM headers. */
const HEAD_BYTES = 16 * 1024;
/** Leading bytes an NRRD's header is read from (its fields end at the first blank line). */
const NRRD_HEADER_BYTES = 1024 * 1024;

/**
 * What de-identifying a DICOM instance changed, for the review: Patient's Name and ID first as
 * replaced by the pseudonym (the profile empties them, then the pseudonym is written over them;
 * top level only, nested copies are removed or emptied as listed), then the profile's changes.
 */
function dicomChanges(result: DeidResult): AssetChange[] {
  const changes: AssetChange[] = result.changes
    .filter(({ path }) => path !== "00100010" && path !== "00100020")
    .map(({ path, keyword, action, value }) => ({
      field: keyword || path,
      action,
      ...(value === undefined ? {} : { value }),
    }));
  return [...PSEUDONYM_FIELDS.map((field) => ({ field, action: "P" as const })), ...changes];
}

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The bytes of `bytes` as a buffer of their own, ready to transfer. */
function ownBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : (bytes.slice().buffer as ArrayBuffer);
}

/** Changes listed once each, in the order de-identification made them. */
function unique(changes: readonly AssetChange[]): AssetChange[] {
  const seen = new Set<string>();
  return changes.filter(({ field, action }) => {
    const key = `${action} ${field}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The split attributes any asset has, one value per asset (empty where it has none), as
 * `ScannedSeries.attributes`. Those whose values are all the same are listed too: once the
 * uploader merges two series, they may tell the halves apart.
 */
function splitAttributes(
  values: readonly Readonly<Record<string, string>>[],
): Pick<ScannedSeries, "attributes"> {
  const keywords = [...new Set(values.flatMap((value) => Object.keys(value)))];
  if (keywords.length === 0) return {};
  return {
    attributes: Object.fromEntries(
      keywords.map((keyword) => [keyword, values.map((value) => value[keyword] ?? "")]),
    ),
  };
}

/** A file left out (`ScanResult.rejected`): the code, and what reading it threw (`detail`). */
interface Problem {
  readonly code: RejectCode;
  /** Why, in the reader's words, for logs (not translated): absent when the code says it all. */
  readonly detail?: string;
}

/**
 * What reading a file threw, for logs: a de-identification error's message, or the name and
 * message of any other error, marked `unexpected` (a defect in a reader, or a read that failed),
 * so a log tells a file the readers refuse from a failure that is not the file's.
 */
function errorDetail(error: unknown): string {
  if (error instanceof DeidError) return error.message;
  if (error instanceof Error) return `unexpected ${error.name}: ${error.message}`;
  return `unexpected ${String(error)}`;
}

/** The problem of a file whose reading threw `error`: `code` if `unsupported`, else unreadable. */
function problemOf(error: unknown, unsupported: boolean, code: RejectCode): Problem {
  return { code: unsupported ? code : "unreadable", detail: errorDetail(error) };
}

/** Why a recording is not ingested, if it is not: a form not read, or not valid. */
function signalProblem(read: () => unknown | Promise<unknown>): Promise<Problem | undefined> {
  return (async () => {
    try {
      await read();
      return undefined;
    } catch (error) {
      return problemOf(error, error instanceof UnsupportedSignal, "signal-format");
    }
  })();
}

/** Why a TIFF file is not ingested as a slide, if it is not: unreadable, or of a form not read. */
async function slideProblem(file: File): Promise<Problem | undefined> {
  if (/\.ndpi$/i.test(file.name)) return { code: "slide-format", detail: "Hamamatsu NDPI" };
  try {
    await readSlide({
      size: file.size,
      read: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
    });
    return undefined;
  } catch (error) {
    return problemOf(error, error instanceof UnsupportedSlide, "slide-format");
  }
}

/**
 * Why a DICOM whole-slide image's instance (Modality SM) is not ingested, from its header: a
 * label, overview or thumbnail picture, a form viewers do not show, or an unreadable header.
 */
async function dicomSlideProblem(header: Uint8Array): Promise<Problem | undefined> {
  try {
    const level = await readDicomSlide(bufferSource(header), { header: true });
    return level.flavor === "VOLUME" || level.flavor === "OTHER"
      ? undefined
      : { code: "slide-label" };
  } catch (error) {
    return problemOf(error, error instanceof UnsupportedSlide, "slide-format");
  }
}

export function createIngest(config: IngestConfig): IngestPipeline {
  const rules = acceptRules(config);
  /** Whether this plugin's DICOM series are whole-slide images (Modality SM). */
  const slides = config.dicomModalities.includes("SM");
  /** Whether this plugin's DICOM instances are waveforms, a recording each. */
  const signals = config.seriesPerInstance === true;
  let files: readonly File[] = [];
  let paths: readonly string[] = [];
  const uidKeys = new Map<string, Promise<CryptoKey>>();

  /** How many leading bytes held each DICOM file's header when it was last read. */
  const headerReads = new Map<number, number>();
  /** Bytes the Part 10 wrapping added before a DICOM file's own (none for a Part 10 file). */
  const headerAdded = new Map<number, number>();

  const fileAt = (index: number) => {
    const file = files[index];
    if (!file) throw new Error(`No file ${index}`);
    return file;
  };
  const read = async (index: number) => new Uint8Array(await fileAt(index).arrayBuffer());
  const readStart = async (index: number, length: number) =>
    new Uint8Array(await fileAt(index).slice(0, length).arrayBuffer());
  /** A DICOM file as Part 10, wrapped when it has no preamble. */
  const readDicom = async (index: number) => wrapPart10(await read(index));

  /**
   * A DICOM file's header as Part 10 (wrapped when it has no preamble): its bytes up to the pixel
   * data, read from the start of the file in growing slices (`head` first, when given). The
   * slice that held it is remembered, so reading the header again takes one read.
   */
  async function readHeader(index: number, head?: Uint8Array): Promise<Uint8Array> {
    const { size } = fileAt(index);
    let length = headerReads.get(index) ?? Math.min(size, head?.length || HEAD_BYTES);
    let prefix =
      head && head.length >= length ? head.subarray(0, length) : await readStart(index, length);
    for (;;) {
      const wrapped = wrapPart10(prefix, size);
      const added = wrapped.length - prefix.length;
      const end = dicomHeaderLength(wrapped, size + added);
      if (end !== undefined) {
        headerReads.set(index, length);
        headerAdded.set(index, added);
        return wrapped.subarray(0, end);
      }
      length = Math.min(size, Math.max(length * 4, 64 * 1024));
      prefix = await readStart(index, length);
    }
  }

  /**
   * Whether a DICOM file was cut short: its pixel data element runs past the end of the file, or
   * it names rows of an image but holds no pixel data. Big endian and deflated files, and
   * encapsulated pixel data with at least one item, are not checked further (the decoder finds
   * those): the header's end is not where their pixel data starts in the file's own bytes.
   */
  async function pixelsCutShort(index: number, head?: Uint8Array): Promise<boolean> {
    const { size } = fileAt(index);
    const header = await readHeader(index, head);
    const at = header.length - (headerAdded.get(index) ?? 0);
    const { dict, meta } = readPart10(header, true);
    // The transfer syntax is in the file meta information, not the dataset.
    const syntax = text(meta, "00020010") ?? "";
    if (syntax === "1.2.840.10008.1.2.2" || syntax === "1.2.840.10008.1.2.1.99") return false;
    if (at >= size) return text(dict, "00280010") !== undefined;
    // The pixel data element's header: in the head already read, else those bytes alone.
    const end = Math.min(size, at + 12);
    const element =
      head && head.length >= end
        ? head.subarray(at, end)
        : new Uint8Array(await fileAt(index).slice(at, end).arrayBuffer());
    if (element.length < 8) return true;
    const view = new DataView(element.buffer, element.byteOffset, element.byteLength);
    let length: number;
    let headerBytes: number;
    if (syntax === "1.2.840.10008.1.2") {
      length = view.getUint32(4, true);
      headerBytes = 8;
    } else {
      const vr = String.fromCharCode(view.getUint8(4), view.getUint8(5));
      if (["OB", "OW", "OF", "OD", "OL", "OV", "UN"].includes(vr)) {
        if (element.length < 12) return true;
        length = view.getUint32(8, true);
        headerBytes = 12;
      } else {
        length = view.getUint16(6, true);
        headerBytes = 8;
      }
    }
    // Encapsulated: at least the basic offset table's item header must follow.
    if (length === 0xffffffff) return size < at + headerBytes + 8;
    return at + headerBytes + length > size;
  }

  /**
   * A file's first `n` bytes, inflated when it is gzipped: the compressed file is read in growing
   * slices until they inflate to `n` bytes (or it ends). `gzipped` says which.
   */
  async function inflatedStart(index: number, n: number) {
    const { size } = fileAt(index);
    let length = Math.min(size, 64 * 1024);
    for (;;) {
      const start = await readStart(index, length);
      if (!isGzip(start)) return { head: start.subarray(0, n), gzipped: false };
      const head = await gunzipHead(start, n);
      if (head.length >= n || length >= size) return { head, gzipped: true };
      length = Math.min(size, length * 4);
    }
  }

  /**
   * What de-identifying a NIfTI or NRRD asset changes, from its header alone: the voxels
   * are neither read nor inflated. Trailing bytes after gzipped or text voxels are found only when
   * the upload decodes them, which removes them without listing them.
   */
  async function reviewVolumeFile(
    format: "nifti" | "nrrd",
    asset: readonly number[],
  ): Promise<AssetChange[]> {
    const [first, second, ...more] = asset;
    if (first === undefined) throw new Error("An asset without files");
    if (format === "nrrd") {
      const head = await readStart(first, NRRD_HEADER_BYTES);
      const data = second === undefined ? [first] : [second, ...more];
      return reviewNrrd(
        head,
        data.map((file) => fileAt(file).size),
      );
    }
    if (second === undefined) {
      const { head, gzipped } = await inflatedStart(first, NIFTI_REVIEW_BYTES);
      return reviewNifti(head, gzipped ? undefined : fileAt(first).size);
    }
    const image = fileAt(second);
    const gzipped = isGzip(await readStart(second, 2));
    return reviewNiftiPair(await read(first), gzipped ? undefined : image.size);
  }

  /** De-identifies a DICOM file's header alone: what changes, without reading its pixels. */
  async function deidentifyHeader(index: number, context: IngestContext): Promise<DeidResult> {
    return deidentify(readPart10(await readHeader(index), true), await dicomSettings(context));
  }

  function uidKey(secret: Uint8Array): Promise<CryptoKey> {
    const id = Array.from(secret, (byte) => byte.toString(16).padStart(2, "0")).join("");
    let key = uidKeys.get(id);
    if (!key) {
      key = importUidKey(secret);
      uidKeys.set(id, key);
    }
    return key;
  }

  async function dicomSettings(context: IngestContext) {
    const { profile, options } = deidOf(context.entry);
    return {
      profile,
      options,
      uidKey: await uidKey(context.uidKey),
      dateShiftDays: context.dateShiftDays,
      pseudonym: context.pseudonym,
    };
  }

  /** De-identifies one asset of a series: its bytes, what changed, and its metadata. */
  async function deidentifyAsset(
    series: ScannedSeries,
    index: number,
    context: IngestContext,
  ): Promise<{ bytes: Uint8Array; changes: AssetChange[]; meta: AssetMeta }> {
    const asset = series.assets[index];
    const [first, second, ...more] = asset ?? [];
    if (first === undefined) throw new Error(`No asset ${index} in ${series.key}`);
    const format = series.format as FileFormat;
    const meta = { kind: "asset" as const, format, mediaType: MEDIA_TYPES[format] };
    const input = format === "dicom" ? await readDicom(first) : await read(first);
    switch (format) {
      case "edf": {
        const result = deidentifyEdf(input);
        const header = readEdfHeader(result.bytes);
        const signal = {
          container: header.kind,
          duration: header.records * header.recordDuration,
          channels: edfChannels(header),
        };
        return { bytes: result.bytes, changes: result.changes, meta: { ...meta, signal } };
      }
      case "wfdb": {
        // A record is its header (asset 0) and its signal files (assets 1…, in the header's order).
        const headerFile = series.assets[0]?.[0];
        if (headerFile === undefined) throw new Error(`No header in ${series.key}`);
        const header = readWfdbHeader(index === 0 ? input : await read(headerFile));
        const names = wfdbFiles(header);
        if (index > 0) {
          const file = names[index - 1];
          if (file === undefined) throw new Error(`No signal file ${index} in ${series.key}`);
          const result = deidentifyWfdbData(header, file, input);
          return {
            bytes: result.bytes,
            changes: result.changes,
            meta: {
              ...meta,
              signal: { container: "wfdb", role: "data", file: wfdbFileName(index - 1) },
            },
          };
        }
        const sizes = new Map(
          names.map((name, i) => [name, fileAt(series.assets[i + 1]?.[0] ?? -1).size]),
        );
        const frames = wfdbFrames(header, sizes);
        const result = deidentifyWfdbHeader(input, frames);
        const signal = {
          container: "wfdb" as const,
          role: "header" as const,
          file: `${WFDB_RECORD}.hea`,
          duration: frames / header.frequency,
          channels: wfdbChannels(header, frames),
        };
        return {
          bytes: result.bytes,
          changes: result.changes,
          meta: { ...meta, mediaType: "text/plain", signal },
        };
      }
      case "dicom": {
        // A whole-slide image's instance: its frames must reach the writer as frames, so
        // without a Basic Offset Table each must be one fragment (dcmjs reads them so).
        const slide = slides;
        if (slide) {
          const source = bufferSource(input);
          await dicomFrameIndex(source, await readDicomSlide(source), { basicOnly: true });
        }
        const result = await deidentifyPart10(input, await dicomSettings(context));
        const bytes = new Uint8Array(result.bytes);
        const structure = structureOf(result.dataset.dict);
        // An MR instance's b-value only in its vendor's private attributes, which the profile
        // may have removed: read from the original header (volume-v1.md §7).
        if (
          structure.diffusionBValue === undefined &&
          text(result.dataset.dict, "00080060")?.toUpperCase() === "MR"
        ) {
          Object.assign(structure, privateDiffusion(readPart10(input, true).dict));
        }
        // A waveform: the recording its shown multiplex group holds.
        const group = signals ? shownGroup(readWaveform(bytes)) : undefined;
        return {
          bytes,
          changes: dicomChanges(result),
          meta: {
            ...meta,
            dicom: structure,
            ...(slide
              ? { slide: dicomSlideStructure(await readDicomSlide(bufferSource(bytes))) }
              : {}),
            ...(group
              ? {
                  signal: {
                    container: "dicom" as const,
                    duration: group.samples / group.rate,
                    channels: waveformChannels(group),
                  },
                }
              : {}),
          },
        };
      }
      case "nifti": {
        const result =
          second === undefined
            ? await deidentifyNifti(input)
            : await deidentifyNiftiPair(input, await read(second));
        const mediaType = isGzip(result.bytes) ? "application/gzip" : meta.mediaType;
        return { bytes: result.bytes, changes: result.changes, meta: { ...meta, mediaType } };
      }
      case "nrrd": {
        const dataFiles = second === undefined ? [] : [second, ...more];
        const data: Uint8Array[] = [];
        for (const file of dataFiles) data.push(await read(file));
        const result = await deidentifyNrrd(input, dataFiles.length ? data : undefined);
        return { bytes: result.bytes, changes: result.changes, meta };
      }
      case "png":
      case "jpeg":
      case "heic": {
        const result =
          format === "png"
            ? deidentifyPng(input)
            : format === "jpeg"
              ? deidentifyJpeg(input)
              : deidentifyHeic(input);
        const { width, height, orientation } = result;
        const image = {
          ...(width && height ? { width, height } : {}),
          ...(orientation ? { orientation } : {}),
        };
        return { bytes: result.bytes, changes: result.changes, meta: { ...meta, image } };
      }
      case "tiff": {
        const result = await deidentifySlide(input);
        return {
          bytes: result.bytes,
          changes: result.changes,
          meta: { ...meta, slide: result.slide },
        };
      }
      case "stl":
      case "ply":
      case "obj": {
        const result = deidentifyMesh(input, format);
        return {
          bytes: result.bytes,
          changes: result.changes,
          meta: { ...meta, mesh: result.mesh },
        };
      }
      case "mp4":
      case "webm": {
        const result = format === "mp4" ? await deidentifyMp4(input) : await deidentifyWebm(input);
        const { width, height, codec, samples, duration } = result.track;
        const frames = samples.length;
        const video = { width, height, codec, frames, duration, frameRate: frames / duration };
        return { bytes: result.bytes, changes: result.changes, meta: { ...meta, video } };
      }
    }
  }

  return {
    open(opened, openedPaths) {
      files = opened;
      paths = opened.map((file, i) => openedPaths[i] || file.name);
    },

    async scan(entries, progress) {
      const rejected: ({ file: number } & Problem)[] = [];
      const dicom = new Map<string, { info: DicomFileInfo; files: number[]; bytes: number }>();
      const order = new Map<number, number>();
      const attributes = new Map<number, Readonly<Record<string, string>>>();
      const instances = new Set<string>();
      /** Files of a series of one asset, or (`split`) of one asset each: a WFDB record's. */
      const singles: { file: number; format: FileFormat; files: number[]; split?: boolean }[] = [];
      const nrrdData = new Map<string, number>();
      /** Files no rule takes, by path: a detached NRRD header may name them. */
      const unmatched = new Map<string, number>();
      const pairedData = new Set<number>();
      const nrrdHeaders: number[] = [];
      const niftiHeaders: number[] = [];
      const niftiImages = new Map<string, number>();
      const wfdbHeaders: number[] = [];
      const wfdbData = new Map<string, number>();

      for (const [index, file] of files.entries()) {
        try {
          await scanFile(index, file);
        } catch (error) {
          // A read that fails (a file changed or removed on disk) or a reader's defect leaves
          // this file out, not the whole scan.
          rejected.push({ file: index, code: "unreadable", detail: errorDetail(error) });
        } finally {
          // The host counts files done for the scan's progress.
          progress?.postMessage(index);
        }
      }

      async function scanFile(index: number, file: File): Promise<void> {
        const head = await readStart(index, HEAD_BYTES);
        const probe: FileProbe = { name: file.name, size: file.size, head };
        const format = rules.find((rule) => rule.matches(probe))?.format as FileFormat | undefined;
        if (!format) {
          if (file.size <= MAX_FILE_BYTES) unmatched.set(paths[index] ?? file.name, index);
          rejected.push({ file: index, code: "format" });
          return;
        }
        if (file.size > MAX_FILE_BYTES) {
          rejected.push({ file: index, code: "too-large" });
          return;
        }
        if (format === "nrrd") {
          if (isNrrd(head)) nrrdHeaders.push(index);
          else if (isNrrdData(file.name)) nrrdData.set(paths[index] ?? file.name, index);
          return;
        }
        if (format === "nifti") {
          const kind = niftiKind(probe);
          if (kind === "header") {
            niftiHeaders.push(index);
            return;
          }
          if (kind === "image") {
            niftiImages.set(paths[index] ?? file.name, index);
            return;
          }
        }
        if (format === "wfdb") {
          if (isWfdbHeader(file.name)) wfdbHeaders.push(index);
          else wfdbData.set(paths[index] ?? file.name, index);
          return;
        }
        if (format === "edf") {
          // The header is read now (and checked against the file's size), so recordings no
          // viewer shows are refused before the review.
          const problem = await signalProblem(async () => {
            const length = edfHeaderBytes(head.subarray(0, 256));
            readEdfHeader(await readStart(index, length), file.size);
          });
          if (problem) {
            rejected.push({ file: index, ...problem });
            return;
          }
        }
        if (format === "tiff") {
          // A slide's pyramid is read now (its directories, by range), so slides no viewer
          // shows are refused before the review.
          const problem = await slideProblem(file);
          if (problem) {
            rejected.push({ file: index, ...problem });
            return;
          }
        }
        if (format === "stl" || format === "ply" || format === "obj") {
          // A mesh is read whole now, so files no viewer shows are refused before the review.
          try {
            readMesh(await read(index), format);
          } catch (error) {
            rejected.push({ file: index, code: "mesh-format", detail: errorDetail(error) });
            return;
          }
        }
        if (format !== "dicom") {
          const problem = tooLarge(await pictureSize(format, file, head));
          if (problem) rejected.push({ file: index, ...problem });
          else singles.push({ file: index, format, files: [index] });
          return;
        }
        if (!dicomLayout(head, file.size)) {
          rejected.push({ file: index, code: "not-part10" });
          return;
        }
        let info: DicomFileInfo;
        let size: PictureSize;
        try {
          const { dict } = readPart10(await readHeader(index, head), true);
          info = fileInfo(dict);
          size = {
            width: Number(dict["00280011"]?.Value?.[0]) || 0,
            height: Number(dict["00280010"]?.Value?.[0]) || 0,
          };
        } catch (error) {
          rejected.push({ file: index, code: "unreadable", detail: errorDetail(error) });
          return;
        }
        if (!config.dicomModalities.includes(info.modality ?? "")) {
          rejected.push({ file: index, code: "modality" });
          return;
        }
        if (await pixelsCutShort(index, head).catch(() => false)) {
          rejected.push({ file: index, code: "truncated" });
          return;
        }
        // A slide's levels are shown by their tiles, whatever their size.
        const large = info.modality === "SM" ? undefined : tooLarge(size);
        if (large) {
          rejected.push({ file: index, ...large });
          return;
        }
        if (info.modality === "SM") {
          // A whole-slide image's instance: its pictures of the glass slide are left out, and
          // levels no viewer shows are refused before the review.
          const flavor = info.attributes.ImageType?.split("\\")[2]?.trim().toUpperCase() ?? "";
          const problem: Problem | undefined = ["LABEL", "OVERVIEW", "THUMBNAIL"].includes(flavor)
            ? { code: "slide-label" }
            : await dicomSlideProblem(await readHeader(index, head));
          if (problem) {
            rejected.push({ file: index, ...problem });
            return;
          }
        }
        if (signals) {
          // A waveform is read whole now (they are small), so ones no viewer shows are refused.
          const problem = await signalProblem(async () => readWaveform(await readDicom(index)));
          if (problem) {
            rejected.push({ file: index, ...problem });
            return;
          }
        }
        if (info.instance !== undefined) {
          if (instances.has(info.instance)) {
            rejected.push({ file: index, code: "duplicate" });
            return;
          }
          instances.add(info.instance);
        }
        const key = JSON.stringify([
          info.patient,
          info.study,
          info.series,
          ...(signals ? [info.instance ?? index] : []),
        ]);
        const group = dicom.get(key) ?? { info, files: [], bytes: 0 };
        group.files.push(index);
        group.bytes += file.size;
        order.set(index, info.order);
        attributes.set(index, info.attributes);
        // A series' flags are those of all its files.
        const flags = new Set([...group.info.riskFlags, ...info.riskFlags]);
        dicom.set(key, { ...group, info: { ...group.info, riskFlags: [...flags].sort() } });
      }

      for (const index of nrrdHeaders) {
        const path = paths[index] ?? "";
        let dataNames: string[] | undefined;
        let encoding: string | undefined;
        try {
          const header = await readStart(index, NRRD_HEADER_BYTES);
          encoding = nrrdEncoding(header);
          dataNames = nrrdDataFiles(header);
        } catch (error) {
          rejected.push({ file: index, code: "unreadable", detail: errorDetail(error) });
          continue;
        }
        const folder = folderOf(path);
        // Data files by the names the header gives, whatever their extension (`LIST` names any).
        const data = (dataNames ?? []).map((name) => {
          const path = folder ? `${folder}/${name}` : name;
          return nrrdData.get(path) ?? unmatched.get(path);
        });
        for (const file of data) if (file !== undefined) pairedData.add(file);
        if (encoding === "bzip2") {
          for (const file of [index, ...data]) {
            if (file !== undefined) rejected.push({ file, code: "nrrd-bzip2" });
          }
          continue;
        }
        if (dataNames === undefined) {
          singles.push({ file: index, format: "nrrd", files: [index] });
          continue;
        }
        if (data.some((file) => file === undefined)) {
          rejected.push({ file: index, code: "nrrd-data" });
          continue;
        }
        singles.push({ file: index, format: "nrrd", files: [index, ...(data as number[])] });
      }
      for (const index of nrrdData.values()) {
        if (!pairedData.has(index)) rejected.push({ file: index, code: "nrrd-data" });
      }

      // A NIfTI pair: `x.hdr` (or `x.hdr.gz`) and `x.img` (or `x.img.gz`) in one folder.
      const pairedImages = new Set<number>();
      for (const index of niftiHeaders) {
        const stem = (paths[index] ?? "").replace(/\.hdr(?:\.gz)?$/i, "");
        const image = [".img", ".img.gz", ".IMG", ".IMG.GZ"]
          .map((extension) => niftiImages.get(`${stem}${extension}`))
          .find((file) => file !== undefined && !pairedImages.has(file));
        if (image === undefined) {
          rejected.push({ file: index, code: "nifti-pair" });
          continue;
        }
        pairedImages.add(image);
        singles.push({ file: index, format: "nifti", files: [index, image] });
      }
      for (const index of niftiImages.values()) {
        if (!pairedImages.has(index)) rejected.push({ file: index, code: "nifti-pair" });
      }

      // A WFDB record: its header and the signal files it names, in its folder.
      const pairedWfdb = new Set<number>();
      for (const index of wfdbHeaders) {
        let header: ReturnType<typeof readWfdbHeader>;
        try {
          header = readWfdbHeader(await read(index));
        } catch (error) {
          rejected.push({
            file: index,
            ...problemOf(error, error instanceof UnsupportedSignal, "signal-format"),
          });
          continue;
        }
        const names = wfdbFiles(header);
        const folder = folderOf(paths[index] ?? "");
        const data = names.map((name) => wfdbData.get(folder ? `${folder}/${name}` : name));
        for (const file of data) if (file !== undefined) pairedWfdb.add(file);
        if (data.some((file) => file === undefined)) {
          rejected.push({ file: index, code: "wfdb-data" });
          continue;
        }
        const files = data as number[];
        // The signal files must hold samples: a record of none is not one.
        const problem = await signalProblem(() =>
          wfdbFrames(header, new Map(names.map((name, i) => [name, fileAt(files[i] ?? -1).size]))),
        );
        if (problem) {
          for (const file of [index, ...files]) rejected.push({ file, ...problem });
          continue;
        }
        singles.push({ file: index, format: "wfdb", files: [index, ...files], split: true });
      }
      for (const index of wfdbData.values()) {
        if (!pairedWfdb.has(index)) rejected.push({ file: index, code: "wfdb-data" });
      }

      const series: ScannedSeries[] = [];
      const assign = (
        format: FileFormat,
        label: string,
        dicomModality: string | undefined,
        groupFiles: readonly number[],
      ) => {
        const candidates = candidateEntries(entries, format);
        // Several entries may take the format (three of 2D images, all PNG): the path chooses.
        const match = assignEntry(candidates, dicomModality, paths[groupFiles[0] ?? -1] ?? "");
        const entry = match?.entry;
        if (!match || !entry) {
          for (const file of groupFiles) rejected.push({ file, code: "no-entry" });
          return undefined;
        }
        const sequence = matchSequence(label, entry.sequences);
        return {
          modality: entry.id,
          entries: candidates.map(({ id }) => id),
          matched: match.matched,
          ...(sequence ? { sequence } : {}),
        };
      };

      for (const [key, group] of dicom) {
        const sorted = [...group.files].sort(
          (a, b) =>
            (order.get(a) ?? 0) - (order.get(b) ?? 0) ||
            (paths[a] ?? "").localeCompare(paths[b] ?? ""),
        );
        const assigned = assign("dicom", group.info.label, group.info.modality, sorted);
        if (!assigned) continue;
        series.push({
          key: `dicom ${key}`,
          patient: group.info.patient,
          study: group.info.study,
          ...assigned,
          format: "dicom",
          assets: sorted.map((file) => [file]),
          bytes: group.bytes,
          label: group.info.label,
          riskFlags: group.info.riskFlags,
          ...splitAttributes(sorted.map((file) => attributes.get(file) ?? {})),
          // Slides and waveforms have no picture of pixels to check.
          ...(slides || signals ? {} : { pixels: true }),
        });
      }

      const singleKeys = new Set<string>();
      for (const single of singles.sort((a, b) => a.file - b.file)) {
        const path = paths[single.file] ?? "";
        // Keyed by path, so the same folder picked again after a reload gives the same keys.
        let key = `file ${path}`;
        if (singleKeys.has(key)) key = `${key}#${single.file}`;
        singleKeys.add(key);
        // A folder named after a modality entry stands for the modality, not the patient.
        const folder = sourceFolder(entries, path);
        const label = baseName(path);
        const assigned = assign(single.format, label, undefined, single.files);
        if (!assigned) continue;
        series.push({
          key,
          patient: folder ? baseName(folder) : null,
          study: folder,
          ...assigned,
          format: single.format,
          assets: single.split ? single.files.map((file) => [file]) : [single.files],
          bytes: single.files.reduce((sum, file) => sum + (files[file]?.size ?? 0), 0),
          label,
          riskFlags: [
            ...new Set([
              ...(RISK_FLAGS[single.format] ?? []),
              ...(config.fileRiskFlags?.[single.format] ?? []),
            ]),
          ].sort(),
          ...(PICTURES.has(single.format) ? { pixels: true } : {}),
        });
      }
      // A data file an NRRD header named is no longer of an unknown format.
      const kept = rejected.filter(
        ({ file, code }) => !(code === "format" && pairedData.has(file)),
      );
      return { series, rejected: kept.sort((a, b) => a.file - b.file) };
    },

    async describe(series, context) {
      const { profile, options } = deidOf(context.entry);
      if (series.format !== "dicom") {
        return {
          study: {},
          meta: { kind: "series" },
          receipt: fileReceipt(profile, series.riskFlags),
        };
      }
      const first = series.assets[0]?.[0];
      if (first === undefined) throw new Error(`No asset in ${series.key}`);
      const { dataset } = await deidentifyHeader(first, context);
      return {
        study: studyOf(dataset.dict),
        meta: seriesOf(dataset.dict),
        receipt: dicomReceipt(options, series.riskFlags),
      };
    },

    async review(series, context) {
      const reviews: AssetReview[] = [];
      for (const [index, asset] of series.assets.entries()) {
        // DICOM: the header alone, so the whole file is read and de-identified only to upload.
        const first = asset[0];
        let changes: AssetChange[];
        if (series.format === "dicom" && first !== undefined) {
          changes = dicomChanges(await deidentifyHeader(first, context));
        } else if (series.format === "nifti" || series.format === "nrrd") {
          // The header alone too: a large (4D) volume is read and inflated only to upload it.
          changes = await reviewVolumeFile(series.format, asset);
        } else changes = (await deidentifyAsset(series, index, context)).changes;
        reviews.push({
          files: asset.map((file) => paths[file] ?? ""),
          changes: unique(changes),
        });
      }
      return reviews;
    },

    async identify(series, context) {
      if (series.format !== "dicom") return series.assets.map(() => null);
      const key = await uidKey(context.uidKey);
      const uids: (string | null)[] = [];
      for (const [first] of series.assets) {
        const uid =
          first === undefined
            ? undefined
            : text(readPart10(await readHeader(first), true).dict, "00080018");
        uids.push(uid ? await remapUid(key, uid) : null);
      }
      return uids;
    },

    async preview(series, index): Promise<PixelPreview> {
      const first = series.assets[index]?.[0];
      if (!series.pixels || first === undefined) throw new NoPreview("No preview of these pixels");
      const format = series.format as FileFormat;
      let picture: Awaited<ReturnType<typeof decodeHeic>>;
      if (format === "dicom") {
        picture = await dicomPicture(readPart10(await readDicom(first)));
      } else if (format === "png") {
        // The de-identified file, as uploaded: without metadata, nothing turns it.
        const bytes = new Uint8Array(deidentifyPng(await read(first)).bytes);
        picture = await decodePicture(bytes, "image/png");
      } else if (format === "jpeg") {
        const bytes = new Uint8Array(deidentifyJpeg(await read(first)).bytes);
        picture = await decodePicture(bytes, "image/jpeg");
      } else if (format === "heic") {
        picture = await decodeHeic(await read(first));
      } else {
        throw new NoPreview("No preview of these pixels");
      }
      const rgba = picture.rgba.buffer;
      return transfer({ width: picture.width, height: picture.height, rgba }, [rgba]);
    },

    async prepare(series, index, context): Promise<PreparedAsset> {
      const { bytes, meta } = await deidentifyAsset(series, index, context);
      const buffer = ownBuffer(bytes);
      return transfer({ bytes: buffer, meta }, [buffer]);
    },
  };
}
