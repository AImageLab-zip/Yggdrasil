/**
 * Modality ingest for the command line (spec §5): the built-in plugins' pipelines
 * (`@yggdrasil/ingest`, the same code the web app runs in its ingest workers), run in this
 * process. Files go to the first plugin of the manifest whose accept rules match their first
 * bytes, as in the web app (`apps/web/src/upload/ingest.ts`).
 */
import { createIngest } from "@yggdrasil/ingest";
import {
  acceptRules,
  dicomModality,
  type IngestConfig,
  isDicomdir,
} from "@yggdrasil/ingest/accept";
import { IMAGE2D_INGEST } from "@yggdrasil/modality-image2d/ingest";
import { MESH_INGEST } from "@yggdrasil/modality-mesh/ingest";
import { SIGNAL_INGEST } from "@yggdrasil/modality-signal/ingest";
import { SLIDE_INGEST } from "@yggdrasil/modality-slide/ingest";
import { ULTRASOUND_INGEST } from "@yggdrasil/modality-ultrasound/ingest";
import { VIDEO_INGEST } from "@yggdrasil/modality-video/ingest";
import { VOLUME_INGEST } from "@yggdrasil/modality-volume/ingest";
import type {
  AcceptRule,
  DescribedSeries,
  IngestContext,
  IngestPipeline,
  PixelPreview,
  PreparedAsset,
  ScannedSeries,
} from "@yggdrasil/plugin-api";
import type { ManifestModality } from "@yggdrasil/specs";
import type { UploadFile } from "./files.ts";

/** The built-in modality plugins that ingest files, by plugin reference. */
export const BUILT_IN: Readonly<Record<string, IngestConfig>> = {
  "ygg.volume@1": VOLUME_INGEST,
  "ygg.image2d@1": IMAGE2D_INGEST,
  "ygg.slide@1": SLIDE_INGEST,
  "ygg.video@1": VIDEO_INGEST,
  "ygg.ultrasound@1": ULTRASOUND_INGEST,
  "ygg.mesh@1": MESH_INGEST,
  "ygg.signal@1": SIGNAL_INGEST,
};

/** Leading bytes read from each file for the accept rules, at most. */
const MAX_HEAD = 64 * 1024;
/** Bytes an AVI file is known by: `RIFF`, its size, then the form type `AVI `. */
const AVI_HEAD = 12;

/** Whether a file is an AVI video, which ingest refuses (convert it to MP4 or WebM first). */
export function isAvi(name: string, head: Uint8Array): boolean {
  const text = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (head.length >= AVI_HEAD && text(0, 4) === "RIFF" && text(8, 12) === "AVI ") return true;
  return name.toLowerCase().endsWith(".avi");
}

/** NDPI and MIRAX slides, which ingest does not read (convert to a pyramidal TIFF first). */
export const isUnreadSlide = (name: string) => /\.(?:ndpi|mrxs)$/i.test(name);

/** A series found in the files, with the plugin that found it. */
export interface HostSeries {
  /** Unique within the upload: the plugin and the plugin's key. */
  readonly key: string;
  readonly plugin: string;
  readonly scanned: ScannedSeries;
}

export interface HostScan {
  readonly series: HostSeries[];
  /** Files no plugin of the manifest takes. */
  readonly unrecognized: UploadFile[];
  /**
   * Files a plugin took but cannot ingest, with a code (`RejectCode`, or the host's own) and
   * what the plugin's reader said (`detail`).
   */
  readonly rejected: {
    readonly file: UploadFile;
    readonly code: string;
    readonly detail?: string;
  }[];
}

export class IngestHost {
  private readonly plugins: { ref: string; rules: AcceptRule[]; config: IngestConfig }[];
  private readonly pipelines = new Map<string, IngestPipeline>();

  constructor(private readonly entries: readonly ManifestModality[]) {
    const refs = [...new Set(entries.map((entry) => entry.plugin))];
    this.plugins = refs.flatMap((ref) => {
      const config = BUILT_IN[ref];
      if (!config) return [];
      const own = entries.filter((entry) => entry.plugin === ref);
      const rules = acceptRules(config).filter((rule) =>
        own.some((entry) => !entry.formats || entry.formats.includes(rule.format)),
      );
      return rules.length > 0 ? [{ ref, rules, config }] : [];
    });
  }

  /** Whether any modality of the manifest takes files. */
  get acceptsFiles(): boolean {
    return this.plugins.length > 0;
  }

  private async route(
    upload: UploadFile,
  ): Promise<
    string | { readonly unrouted: "format" | "modality" | "avi" | "slide-format" | "dicomdir" }
  > {
    const { file } = upload;
    const wanted = Math.min(
      MAX_HEAD,
      Math.max(AVI_HEAD, ...this.plugins.flatMap(({ rules }) => rules.map((r) => r.headBytes))),
    );
    const head = new Uint8Array(await file.slice(0, wanted).arrayBuffer());
    const probe = { name: file.name, size: file.size, head };
    const formats = new Set(this.plugins.flatMap(({ rules }) => rules.map((r) => r.format)));
    if (formats.has("tiff") && isUnreadSlide(file.name)) return { unrouted: "slide-format" };
    // A CD's index of its files, not an image: left out, not refused.
    if (formats.has("dicom") && isDicomdir(head, file.size)) return { unrouted: "dicomdir" };
    const ref = this.plugins.find(({ rules }) => rules.some((rule) => rule.matches(probe)))?.ref;
    if (ref !== undefined) return ref;
    if (formats.has("dicom") && dicomModality(head, file.size)) return { unrouted: "modality" };
    if ((formats.has("mp4") || formats.has("webm")) && isAvi(file.name, head)) {
      return { unrouted: "avi" };
    }
    return { unrouted: "format" };
  }

  /** Routes and scans the files; `onProgress` hears how many are done. */
  async scan(
    files: readonly UploadFile[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<HostScan> {
    this.pipelines.clear();
    const routed = new Map<string, UploadFile[]>();
    const unrecognized: UploadFile[] = [];
    const rejected: { file: UploadFile; code: string; detail?: string }[] = [];
    let done = 0;
    for (const upload of files) {
      const ref = await this.route(upload);
      if (typeof ref === "string") routed.set(ref, [...(routed.get(ref) ?? []), upload]);
      else {
        if (ref.unrouted === "format") unrecognized.push(upload);
        else if (ref.unrouted !== "dicomdir") rejected.push({ file: upload, code: ref.unrouted });
        onProgress?.(++done, files.length);
      }
    }
    const series: HostSeries[] = [];
    for (const { ref, config } of this.plugins) {
      const own = routed.get(ref);
      if (!own) continue;
      const pipeline = createIngest(config);
      this.pipelines.set(ref, pipeline);
      await pipeline.open(
        own.map(({ file }) => file.asFile()),
        own.map(({ path }) => path),
      );
      const before = done;
      const progress = {
        postMessage: (index: number) => onProgress?.(before + index + 1, files.length),
      } as unknown as MessagePort;
      const result = await pipeline.scan(
        this.entries.filter((entry) => entry.plugin === ref),
        progress,
      );
      done = before + own.length;
      onProgress?.(done, files.length);
      for (const scanned of result.series) {
        series.push({ key: `${ref} ${scanned.key}`, plugin: ref, scanned });
      }
      for (const { file, code, detail } of result.rejected) {
        const rejectedFile = own[file];
        if (rejectedFile)
          rejected.push({ file: rejectedFile, code, ...(detail ? { detail } : {}) });
      }
    }
    return { series, unrecognized, rejected };
  }

  private pipeline(series: HostSeries): IngestPipeline {
    const pipeline = this.pipelines.get(series.plugin);
    if (!pipeline) throw new Error(`no ingest for ${series.plugin}`);
    return pipeline;
  }

  describe(series: HostSeries, context: IngestContext): Promise<DescribedSeries> {
    return this.pipeline(series).describe(series.scanned, context);
  }

  identify(series: HostSeries, context: IngestContext): Promise<readonly (string | null)[]> {
    return this.pipeline(series).identify(series.scanned, context);
  }

  preview(series: HostSeries, index: number): Promise<PixelPreview> {
    return this.pipeline(series).preview(series.scanned, index);
  }

  prepare(series: HostSeries, index: number, context: IngestContext): Promise<PreparedAsset> {
    return this.pipeline(series).prepare(series.scanned, index, context);
  }
}
