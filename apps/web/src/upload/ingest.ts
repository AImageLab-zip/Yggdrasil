/**
 * The host side of modality ingest (spec §5): files go to the plugin whose accept rules match
 * their first bytes, and each plugin's ingest runs in a small pool of its workers. Workers get
 * the upload's files once (`open`) and are terminated when the upload is done with them.
 */

import { dicomModality, isDicomdir, isNrrd } from "@yggdrasil/ingest/accept";
import {
  type AcceptRule,
  type AssetReview,
  type DescribedSeries,
  type IngestContext,
  type IngestPipeline,
  ingestClient,
  type ModalityPlugin,
  type PixelPreview,
  type PluginMessage,
  type PluginRegistry,
  type PreparedAsset,
  type SeriesPicture,
} from "@yggdrasil/plugin-api";
import { type Remote, transfer } from "@yggdrasil/plugin-api/rpc";
import type { ManifestModality } from "@yggdrasil/specs";
import type { DroppedFile } from "@yggdrasil/ui";
import { Limit } from "@yggdrasil/upload/transfer";
import { type PlanSeries, planSeries } from "./plan.ts";

/** A file to upload, with its path from the picked or dropped folder (or its bare name). */
export type UploadFile = DroppedFile;

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** Leading bytes read from each file for the accept rules, at most. */
const MAX_HEAD = 64 * 1024;

export interface HostScan {
  readonly series: PlanSeries[];
  /** Files no plugin of the project's manifest accepts. */
  readonly unrecognized: File[];
  /**
   * Files a plugin accepted but could not ingest, with its code (`RejectCode` of
   * `@yggdrasil/ingest` for the built-in plugins), and DICOM files of a Modality no plugin of the
   * manifest takes (`modality`); `detail` is what the plugin's reader said, for the log, and
   * `reason` (plugin API 1.10.0) why, for the uploader, as a message of the plugin's catalog.
   */
  readonly rejected: {
    readonly file: File;
    readonly code: string;
    readonly detail?: string;
    readonly reason?: PluginMessage;
  }[];
}

/**
 * A plugin's refusal reason as it crossed the worker boundary: kept when it is a message (an ID,
 * an English text, values of strings and numbers), dropped otherwise.
 */
export function refusalReason(value: unknown): PluginMessage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, defaultMessage, values } = value as Record<string, unknown>;
  if (typeof id !== "string" || id === "" || typeof defaultMessage !== "string") return undefined;
  if (values === undefined) return { id, defaultMessage };
  if (typeof values !== "object" || values === null) return undefined;
  const kept: Record<string, string | number> = {};
  for (const [name, item] of Object.entries(values)) {
    if (typeof item !== "string" && typeof item !== "number") return undefined;
    kept[name] = item;
  }
  return { id, defaultMessage, values: kept };
}

/**
 * Logs the files a scan leaves out, with each one's code and the reader's detail: the review
 * shows a translated reason per code, the console why each file got it. A failure that is not
 * the file's (`unexpected`: a reader's defect, or a read that failed) is logged as an error.
 */
function logRejected(rejected: readonly { path: string; code: string; detail?: string }[]): void {
  if (rejected.length === 0) return;
  console.warn(`${rejected.length} file(s) left out of the upload:`, rejected);
  for (const { path, code, detail } of rejected) {
    if (detail?.startsWith("unexpected "))
      console.error(`Reading ${path} failed (${code}): ${detail}`);
  }
}

interface PoolWorker {
  readonly worker: Worker;
  readonly pipeline: Remote<IngestPipeline>;
  busy: number;
}

/** Calls a worker runs at once: one reading a file while another hands its result back. */
const CALLS_PER_WORKER = 2;

/**
 * The workers of one plugin, all holding the files routed to it. Calls wait their turn: sent at
 * once, a review of a thousand-patient folder read every file together and the tab ran out of
 * memory (owner, 27 Nov 2026).
 */
class Pool {
  private readonly workers: PoolWorker[];
  private readonly limit: Limit;

  constructor(plugin: ModalityPlugin & { ingest: () => Worker }, size: number) {
    this.workers = Array.from({ length: size }, () => {
      const worker = plugin.ingest();
      return { worker, pipeline: ingestClient(worker), busy: 0 };
    });
    this.limit = new Limit(size * CALLS_PER_WORKER);
  }

  open(files: readonly UploadFile[]): Promise<unknown> {
    const handles = files.map(({ file }) => file);
    const paths = files.map(({ path }) => path);
    return Promise.all(this.workers.map(({ pipeline }) => pipeline.open(handles, paths)));
  }

  /** Runs `call` on the least busy worker, in turn; `urgent` (a preview on screen) goes first. */
  run<T>(call: (pipeline: Remote<IngestPipeline>) => Promise<T>, urgent = false): Promise<T> {
    return this.limit.run(async () => {
      const target = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
      target.busy++;
      try {
        return await call(target.pipeline);
      } finally {
        target.busy--;
      }
    }, urgent);
  }

  terminate(): void {
    for (const { worker } of this.workers) worker.terminate();
  }
}

/** Workers per plugin: leave a core to the page and one to the crypto worker. */
function defaultPoolSize(): number {
  return Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 2));
}

function rulesFor(plugin: ModalityPlugin, entries: readonly ManifestModality[]): AcceptRule[] {
  return (plugin.accept ?? []).filter((rule) =>
    entries.some((entry) => !entry.formats || entry.formats.includes(rule.format)),
  );
}

/** Bytes an AVI file is known by: `RIFF`, its size, then the form type `AVI `. */
const AVI_HEAD = 12;

/**
 * Whether a file is an AVI video (RIFF form type `AVI `, or named `.avi`), which ingest refuses
 * with a message to convert it first: a transcode in the browser would make `prepare`
 * non-deterministic, which resumed uploads rely on (owner's decision).
 */
export function isAvi(name: string, head: Uint8Array): boolean {
  const text = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (head.length >= AVI_HEAD && text(0, 4) === "RIFF" && text(8, 12) === "AVI ") return true;
  return name.toLowerCase().endsWith(".avi");
}

/**
 * Whether a file is a whole-slide image of a form ingest does not read: Hamamatsu NDPI
 * or MIRAX (`.mrxs`, whose pixels lie in a folder of `.dat` files beside it). Like AVI, it is not
 * converted in the browser: readers convert it to a pyramidal TIFF or OME-TIFF first.
 */
export const isUnreadSlide = (name: string) => /\.(?:ndpi|mrxs)$/i.test(name);

export class IngestHost {
  private readonly pools = new Map<string, Pool>();
  private readonly plugins: { ref: string; plugin: ModalityPlugin; rules: AcceptRule[] }[];

  constructor(
    registry: PluginRegistry,
    private readonly entries: readonly ManifestModality[],
    private readonly poolSize = defaultPoolSize(),
  ) {
    const refs = [...new Set(entries.map((entry) => entry.plugin))];
    this.plugins = refs.flatMap((ref) => {
      const plugin = registry.modality(ref);
      if (!plugin?.ingest) return [];
      const rules = rulesFor(
        plugin,
        entries.filter((entry) => entry.plugin === ref),
      );
      return rules.length > 0 ? [{ ref, plugin, rules }] : [];
    });
  }

  /** Whether any modality of the manifest can ingest files in this app. */
  get acceptsFiles(): boolean {
    return this.plugins.length > 0;
  }

  /**
   * The plugin, of those the manifest uses, whose accept rules match the file; else whether it is
   * DICOM of a Modality none takes (`modality`), an AVI video where the project takes videos
   * (`avi`), an NDPI or MIRAX slide where it takes slides (`slide-format`), or not of an accepted
   * format at all.
   */
  private async route(
    file: File,
  ): Promise<
    string | { readonly unrouted: "format" | "modality" | "avi" | "slide-format" | "dicomdir" }
  > {
    const wanted = Math.min(
      MAX_HEAD,
      Math.max(
        AVI_HEAD,
        ...this.plugins.flatMap(({ rules }) => rules.map((rule) => rule.headBytes)),
      ),
    );
    const head = new Uint8Array(await file.slice(0, wanted).arrayBuffer());
    const probe = { name: file.name, size: file.size, head };
    const slides = this.plugins.some(({ rules }) => rules.some((rule) => rule.format === "tiff"));
    if (slides && isUnreadSlide(file.name)) return { unrouted: "slide-format" };
    const dicom = this.plugins.some(({ rules }) => rules.some((rule) => rule.format === "dicom"));
    // A CD's index of its files, not an image: left out, not refused.
    if (dicom && isDicomdir(head, file.size)) return { unrouted: "dicomdir" };
    const ref = this.plugins.find(({ rules }) => rules.some((rule) => rule.matches(probe)))?.ref;
    if (ref !== undefined) return ref;
    if (dicom && dicomModality(head, file.size)) return { unrouted: "modality" };
    // AVI is not converted here: readers are told to convert it to MP4 or WebM first.
    const videos = this.plugins.some(({ rules }) =>
      rules.some((rule) => rule.format === "mp4" || rule.format === "webm"),
    );
    if (videos && isAvi(file.name, head)) return { unrouted: "avi" };
    return { unrouted: "format" };
  }

  /** Whether `file`, routed to plugin `ref`, is an NRRD header that plugin takes. */
  private async nrrdHeader(ref: string, file: File): Promise<boolean> {
    const plugin = this.plugins.find((candidate) => candidate.ref === ref);
    if (!plugin?.rules.some((rule) => rule.format === "nrrd")) return false;
    return isNrrd(new Uint8Array(await file.slice(0, 7).arrayBuffer()));
  }

  /**
   * Routes the files and scans them, replacing the workers of an earlier scan. `onProgress`
   * hears how many of the files are done (routed elsewhere, or scanned by their plugin).
   */
  async scan(
    files: readonly UploadFile[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<HostScan> {
    this.dispose();
    const routed = new Map<string, UploadFile[]>();
    const unrecognized: File[] = [];
    const rejected: HostScan["rejected"] = [];
    const log: { path: string; code: string; detail?: string }[] = [];
    let unrouted = 0;
    let scanned = 0;
    const report = () => onProgress?.(unrouted + scanned, files.length);
    /** Files no plugin takes; a detached NRRD header in their folder may name them. */
    const unknown: UploadFile[] = [];
    /** Folders holding an NRRD header, and the plugin taking it. */
    const nrrdFolders = new Map<string, string>();
    for (const upload of files) {
      const ref = await this.route(upload.file);
      if (typeof ref === "string") {
        routed.set(ref, [...(routed.get(ref) ?? []), upload]);
        if (await this.nrrdHeader(ref, upload.file)) nrrdFolders.set(folderOf(upload.path), ref);
      } else if (ref.unrouted === "format") unknown.push(upload);
      else if (ref.unrouted === "dicomdir") {
        unrouted++;
        report();
      } else {
        rejected.push({ file: upload.file, code: ref.unrouted });
        log.push({ path: upload.path, code: ref.unrouted });
        unrouted++;
        report();
      }
    }
    for (const upload of unknown) {
      // An NRRD's `data file: LIST` names files of any extension: its plugin's scan
      // pairs them with the header, or refuses them as of an unknown format.
      const ref = nrrdFolders.get(folderOf(upload.path));
      if (ref !== undefined) {
        routed.set(ref, [...(routed.get(ref) ?? []), upload]);
        continue;
      }
      unrecognized.push(upload.file);
      unrouted++;
      report();
    }
    const series: PlanSeries[] = [];
    for (const { ref, plugin } of this.plugins) {
      const own = routed.get(ref);
      if (!own || !plugin.ingest) continue;
      const pool = new Pool({ ...plugin, ingest: plugin.ingest }, this.poolSize);
      this.pools.set(ref, pool);
      await pool.open(own);
      const entries = this.entries.filter((entry) => entry.plugin === ref);
      // The worker posts each file's index once it is done with it.
      const channel = new MessageChannel();
      const done = new Set<number>();
      const before = scanned;
      channel.port1.onmessage = (event: MessageEvent<number>) => {
        done.add(event.data);
        scanned = before + done.size;
        report();
      };
      const port = channel.port2;
      const result = await pool
        .run((pipeline) => pipeline.scan(entries, transfer(port, [port])))
        .finally(() => channel.port1.close());
      scanned = before + own.length;
      report();
      for (const scanned of result.series) {
        series.push(planSeries(ref, scanned));
      }
      for (const { file, code, detail, reason: given } of result.rejected) {
        const rejectedFile = own[file];
        if (!rejectedFile) continue;
        const reason = refusalReason(given);
        rejected.push({
          file: rejectedFile.file,
          code,
          ...(detail ? { detail } : {}),
          ...(reason ? { reason } : {}),
        });
        log.push({ path: rejectedFile.path, code, ...(detail ? { detail } : {}) });
      }
    }
    logRejected(log);
    return { series, unrecognized, rejected };
  }

  private pool(series: PlanSeries): Pool {
    const pool = this.pools.get(series.plugin);
    if (!pool) throw new Error(`no ingest workers for ${series.plugin}`);
    return pool;
  }

  describe(series: PlanSeries, context: IngestContext): Promise<DescribedSeries> {
    return this.pool(series).run((pipeline) => pipeline.describe(series.scanned, context));
  }

  review(series: PlanSeries, context: IngestContext): Promise<AssetReview[]> {
    return this.pool(series).run((pipeline) => pipeline.review(series.scanned, context));
  }

  /** Each asset's SOP Instance UID once de-identified, when known without de-identifying. */
  identify(series: PlanSeries, context: IngestContext): Promise<readonly (string | null)[]> {
    return this.pool(series).run((pipeline) => pipeline.identify(series.scanned, context));
  }

  /** A picture of asset `index`'s pixels for the review's pixel tools. */
  preview(series: PlanSeries, index: number): Promise<PixelPreview> {
    return this.pool(series).run((pipeline) => pipeline.preview(series.scanned, index), true);
  }

  /**
   * The picture the plugin's pipeline makes for the series' thumbnail (plugin API 1.10.0), for
   * series its scan marked `thumbnail`.
   */
  thumbnail(series: PlanSeries, context: IngestContext): Promise<SeriesPicture> {
    return this.pool(series).run((pipeline) => {
      // A worker's proxy has every method; the scan's mark says the plugin serves this one.
      const { thumbnail } = pipeline;
      if (!thumbnail) throw new Error("the plugin's pipeline makes no thumbnails");
      return thumbnail(series.scanned, context);
    });
  }

  prepare(series: PlanSeries, index: number, context: IngestContext): Promise<PreparedAsset> {
    return this.pool(series).run((pipeline) => pipeline.prepare(series.scanned, index, context));
  }

  /** Terminates every worker. */
  dispose(): void {
    for (const pool of this.pools.values()) pool.terminate();
    this.pools.clear();
  }
}
