/**
 * The photo set's ingest pipeline (`IngestPipeline`), served by the plugin's own module started
 * again as a worker (`src/index.tsx`). Everything runs in the uploader's browser, in memory:
 *
 * - `scan` recognizes JPEG and PNG by their first bytes and the view by the file name
 *   (`views.ts`), and groups the photos of one folder and view into a series, matched to the
 *   entry's sequence for that view. A photo whose name names no view, or two, is refused (code
 *   `view`, with a reason of the plugin's catalog the upload page shows, plugin API 1.10.0), as
 *   is a file of another format (code `format`).
 * - `review` and `prepare` strip the metadata (`strip.ts`): the bytes the host encrypts and
 *   uploads are always the stripped ones. Nothing is converted.
 * - `preview` decodes a photo for the review's pixel checks (WebCodecs' `ImageDecoder`).
 * - `thumbnail` (plugin API 1.10.0) draws a series' first photo upright and small, which the host
 *   uploads, encrypted, as the series' thumbnail: the review's preview is not turned upright.
 */
import type {
  AssetReview,
  DescribedSeries,
  IngestContext,
  IngestPipeline,
  PixelPreview,
  PreparedAsset,
  ScannedSeries,
  ScanResult,
  SeriesPicture,
} from "@yggdrasil/plugin-api";
import type { ManifestModality } from "@yggdrasil/specs";
import { messages } from "../messages.ts";
import { orientationTransform, scaledSize } from "./orientation.ts";
import { formatOf, PhotoError, type StripOptions, stripPhoto } from "./strip.ts";
import { sequenceMatches, VIEW_NAMES, type View, viewOf } from "./views.ts";

export const PHOTO_SET_ID = "it.unimore.aimagelab.dental.photo-set";
export const PHOTO_SET_REF = `${PHOTO_SET_ID}@1`;
export const PHOTO_SET_VERSION = "1.0.0";

/** The de-identification profile: metadata always goes. */
export const PROFILE = "strip-metadata";
/** The option keeping the colour profile, on by default. */
export const KEEP_ICC = "keep-icc-profile";
/** The profile's implementation version (receipts): it increases when the output changes. */
const PROFILE_VERSION = 1;

const MEDIA_TYPES = { jpeg: "image/jpeg", png: "image/png" } as const;

/** Photos larger than this are refused: a camera's photo is a few megabytes. */
export const MAX_PHOTO_BYTES = 64 * 1024 * 1024;

/** The options an entry applies: its own, or the catalog's defaults when it names none. */
export function optionsOf(entry: ManifestModality): StripOptions & { applied: string[] } {
  const applied = entry.deid
    ? (entry.deid.options ?? []).filter((id) => id === KEEP_ICC)
    : [KEEP_ICC];
  return { keepIcc: applied.includes(KEEP_ICC), applied };
}

const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseName = (path: string) => path.split("/").pop() ?? path;

/** A failure carrying a code the host reads (`no-preview`). */
const coded = (code: string, message: string) => new PhotoError(code, message);

export function photoPipeline(): IngestPipeline {
  let files: readonly File[] = [];
  let paths: readonly string[] = [];

  const read = async (index: number): Promise<Uint8Array<ArrayBuffer>> => {
    const file = files[index];
    if (!file) throw new Error(`no file ${index}`);
    return new Uint8Array(await file.arrayBuffer());
  };

  const fileOf = (series: ScannedSeries, index: number): number => {
    const file = series.assets[index]?.[0];
    if (file === undefined) throw new Error(`no asset ${index} in ${series.key}`);
    return file;
  };

  return {
    open(opened, openedPaths) {
      files = opened;
      paths = openedPaths;
    },

    async scan(entries, progress): Promise<ScanResult> {
      const mine = entries.filter((entry) => entry.plugin === PHOTO_SET_REF);
      const rejected: ScanResult["rejected"][number][] = [];
      const groups = new Map<
        string,
        { folder: string; view: View; format: "jpeg" | "png"; files: number[] }
      >();
      for (const [index, file] of files.entries()) {
        const path = paths[index] ?? file.name;
        const format = formatOf(new Uint8Array(await file.slice(0, 8).arrayBuffer()));
        const view = viewOf(path);
        if (!format) {
          rejected.push({ file: index, code: "format", detail: "neither a JPEG nor a PNG file" });
        } else if (file.size > MAX_PHOTO_BYTES) {
          rejected.push({ file: index, code: "too-large", detail: "larger than 64 MiB" });
        } else if (!view) {
          rejected.push({
            file: index,
            code: "view",
            detail:
              "the file name names no intraoral view, or several: name it with one of frontal (front), left (sx), right (dx), upper (max, sup) or lower (mand, inf)",
            // What the upload page shows, in the interface's language (plugin API 1.10.0).
            reason: messages.rejectedView,
          });
        } else {
          const folder = folderOf(path);
          const key = `${folder}\u0000${view}\u0000${format}`;
          const group = groups.get(key) ?? { folder, view, format, files: [] };
          group.files.push(index);
          groups.set(key, group);
        }
        progress?.postMessage(index);
      }

      const series: ScannedSeries[] = [];
      for (const group of groups.values()) {
        const fitting = mine.filter(
          (entry) => !entry.formats || entry.formats.includes(group.format),
        );
        const [entry] = fitting;
        if (!entry) {
          for (const file of group.files) {
            rejected.push({
              file,
              code: "format",
              detail: `no entry of the project takes ${group.format}`,
            });
          }
          continue;
        }
        const sequence = entry.sequences?.find((candidate) =>
          sequenceMatches(group.view, candidate),
        );
        series.push({
          key: `photo ${group.folder}/${group.view}/${group.format}`,
          patient: group.folder ? baseName(group.folder) : null,
          study: group.folder,
          modality: entry.id,
          entries: fitting.map((candidate) => candidate.id),
          matched: fitting.length === 1,
          ...(sequence && { sequence: sequence.id }),
          format: group.format,
          // One photo per asset, in the order the files were picked.
          assets: group.files.map((file) => [file]),
          bytes: group.files.reduce((sum, file) => sum + (files[file]?.size ?? 0), 0),
          label: `${VIEW_NAMES[group.view]}: ${group.files.map((file) => baseName(paths[file] ?? "")).join(", ")}`,
          // A photo may show a face or a name tag: the receipt says so.
          riskFlags: ["photo"],
          pixels: true,
          // The pipeline draws the thumbnail upright (`thumbnail`).
          thumbnail: true,
        });
      }
      rejected.sort((a, b) => a.file - b.file);
      return { series, rejected };
    },

    async describe(series, context): Promise<DescribedSeries> {
      const view = viewOf(paths[fileOf(series, 0)] ?? "");
      return {
        study: {},
        meta: { kind: "series", ...(view && { description: VIEW_NAMES[view] }) },
        receipt: {
          profile: { id: PROFILE, version: PROFILE_VERSION },
          options: optionsOf(context.entry).applied,
          tool: { name: "it.unimore.aimagelab.dental", version: PHOTO_SET_VERSION },
          riskFlags: [...series.riskFlags],
        },
      };
    },

    async review(series, context): Promise<AssetReview[]> {
      const options = optionsOf(context.entry);
      const reviews: AssetReview[] = [];
      for (const [index] of series.assets.entries()) {
        const file = fileOf(series, index);
        const { changes } = stripPhoto(await read(file), options);
        reviews.push({ files: [paths[file] ?? ""], changes });
      }
      return reviews;
    },

    async prepare(series, index, context: IngestContext): Promise<PreparedAsset> {
      const stripped = stripPhoto(await read(fileOf(series, index)), optionsOf(context.entry));
      return {
        bytes: stripped.bytes.buffer,
        meta: {
          kind: "asset",
          format: stripped.format,
          mediaType: MEDIA_TYPES[stripped.format],
          image: {
            width: stripped.width,
            height: stripped.height,
            ...(stripped.orientation !== undefined && { orientation: stripped.orientation }),
          },
        },
      };
    },

    async identify(series) {
      // Not DICOM: the host matches these assets by a hash of their prepared bytes.
      return series.assets.map(() => null);
    },

    async thumbnail(series): Promise<SeriesPicture> {
      if (typeof ImageDecoder === "undefined") {
        throw coded("no-preview", "this browser has no ImageDecoder");
      }
      const bytes = await read(fileOf(series, 0));
      // The orientation as `prepare` keeps it; nothing else of the stripped bytes is used.
      const { orientation } = stripPhoto(bytes, { keepIcc: false });
      const decoder = new ImageDecoder({
        data: bytes,
        type: MEDIA_TYPES[series.format as "jpeg" | "png"],
      });
      try {
        const { image } = await decoder.decode({ frameIndex: 0 });
        try {
          const size = scaledSize(image.displayWidth, image.displayHeight);
          const { matrix, width, height } = orientationTransform(
            orientation ?? 1,
            size.width,
            size.height,
          );
          const canvas = new OffscreenCanvas(width, height);
          const context = canvas.getContext("2d");
          if (!context) throw coded("no-preview", "no 2D context");
          context.setTransform(...matrix);
          context.drawImage(image, 0, 0, size.width, size.height);
          const { data } = context.getImageData(0, 0, width, height);
          return { width, height, rgba: data.buffer };
        } finally {
          image.close();
        }
      } finally {
        decoder.close();
      }
    },

    async preview(series, index): Promise<PixelPreview> {
      if (typeof ImageDecoder === "undefined") {
        throw coded("no-preview", "this browser has no ImageDecoder");
      }
      const bytes = await read(fileOf(series, index));
      const decoder = new ImageDecoder({
        data: bytes,
        type: MEDIA_TYPES[series.format as "jpeg" | "png"],
      });
      try {
        const { image } = await decoder.decode({ frameIndex: 0 });
        try {
          const width = image.displayWidth;
          const height = image.displayHeight;
          const canvas = new OffscreenCanvas(width, height);
          const context = canvas.getContext("2d");
          if (!context) throw coded("no-preview", "no 2D context");
          context.drawImage(image, 0, 0);
          const { data } = context.getImageData(0, 0, width, height);
          return { width, height, rgba: data.buffer };
        } finally {
          image.close();
        }
      } catch (error) {
        if (error instanceof PhotoError) throw error;
        throw coded("no-preview", error instanceof Error ? error.message : String(error));
      } finally {
        decoder.close();
      }
    },
  };
}
