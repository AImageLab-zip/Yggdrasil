import type {
  AssetMeta,
  DeidReceipt,
  ManifestModality,
  ModalityDescriptor,
  SeriesMeta,
  StudyMeta,
  Target,
  UltrasoundRegion,
} from "@yggdrasil/specs";
import type { ComponentType } from "react";
import type { PluginMessage } from "./annotation-type.ts";

/**
 * A modality plugin (spec §5): everything from "files dropped in the browser" to "pixels on
 * screen" for one family of data. Built-in and third-party plugins implement the same contract.
 */
export interface ModalityPlugin {
  /** Validated against `urn:ygg:schema:modality:descriptor:1` at registration. */
  readonly descriptor: ModalityDescriptor;
  /** Labels and defaults for every profile and option `descriptor.deid` lists. */
  readonly deid?: DeidCatalog;
  /**
   * Catalog IDs that translate the descriptor's English texts (1.10.0): IDs of the plugin's own
   * catalogs (a catalog plugin ships them in its package), or of the app's. Texts without an ID
   * show in English.
   */
  readonly messageIds?: DescriptorMessageIds;
  /** File signatures and structures the plugin recognizes. */
  readonly accept?: readonly AcceptRule[];
  /** Starts one ingest worker serving an `IngestPipeline` (`serveIngest`); the host pools them. */
  readonly ingest?: () => Worker;
  /** Viewer components by layout ID from `descriptor.layouts`. */
  readonly viewers?: Readonly<Record<string, ComponentType<ViewerProps>>>;
  /**
   * The layouts that can show a series of these assets (since 1.3.0), from `descriptor.layouts`:
   * the viewer shell offers only those, and falls back to the first when the manifest's layout is
   * not one of them (a stack of 2D images cannot show a NIfTI volume). Without it, or while a
   * series has no assets yet, every layout with a viewer is offered.
   */
  readonly layoutsFor?: (assets: readonly ViewerAsset[]) => readonly string[];
  /** Hanging protocols by ID from `descriptor.hangingProtocols`. */
  readonly hangingProtocols?: Readonly<Record<string, HangingProtocol>>;
  /** Format adapters for export. Export is Phase 2; nothing implements this yet. */
  readonly exporters?: readonly never[];
  /**
   * Sample series the wizard's workspace preview shows for an entry of this plugin (since
   * 1.1.0): real images from a public dataset the plugin ships (since 1.16.0; synthetic ones made
   * in the page before), never project data. `sequences` are the entry's (a volume plugin shows
   * one series per sequence); `entry` (1.16.0) names it, so a plugin of several kinds of images
   * can pick the sample that fits ("Chest X-ray", "Fundus photo"). Called whenever the entry
   * changes, so it only describes the samples: their bytes load when the preview shows them.
   * Without it the preview says it has no sample for the plugin.
   */
  readonly previewSamples?: (
    sequences: readonly PreviewSequence[],
    entry?: PreviewEntry,
  ) => readonly PreviewSeries[];
}

/** A manifest entry's sequence, as the wizard's preview names it. */
export interface PreviewSequence {
  readonly id: string;
  readonly name: string;
}

/** The manifest entry a preview is for (1.16.0). */
export interface PreviewEntry {
  readonly id: string;
  /** Its name in the interface's language, when it has one. */
  readonly name?: string;
}

/** A sample series of {@link ModalityPlugin.previewSamples}. */
export interface PreviewSeries {
  /** Stable for the same sample: the preview keeps one series ID per key. */
  readonly key: string;
  /** The entry's sequence it stands for, when the entry has sequences. */
  readonly sequence?: string;
  readonly assets: readonly PreviewAsset[];
  /**
   * Where the images come from (1.16.0): the preview credits them under the viewer, as their
   * licence asks. Series without one are taken as made by the plugin and shown as synthetic.
   */
  readonly credit?: PreviewCredit;
}

/** The credit of a sample's images (1.16.0), in the words its licence asks for. */
export interface PreviewCredit {
  /** The dataset or work, as its source names it ("LIDC-IDRI"). */
  readonly title: string;
  /** Who made it ("Armato et al., TCIA"), where the licence asks to name them. */
  readonly author?: string;
  /** The dataset's or work's page: a DOI link where it has one. */
  readonly url: string;
  /** The licence's short name ("CC BY 4.0", "CC0"). */
  readonly licence: string;
  /** The licence's text or deed. */
  readonly licenceUrl: string;
  /** The images were changed (cropped, scaled, re-encoded): the credit says so. */
  readonly adapted?: boolean;
}

/** One asset of a sample series: its metadata as ingest would write it, and its bytes. */
export interface PreviewAsset {
  /** Stable for the same bytes: they are loaded once per page and kept in memory. */
  readonly key: string;
  readonly meta: AssetMeta;
  /**
   * The asset's bytes: made in the page, or (since 1.16.0) a promise of them, such as
   * {@link fetchSample} of a file the plugin ships. Called only when the preview shows the series.
   */
  readonly bytes: () => Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>>;
}

/**
 * The bytes of a sample file a plugin ships with its code (1.16.0), from the app's own origin:
 * `fetchSample(new URL("../samples/ct.nii.gz", import.meta.url))`, which bundlers resolve to the
 * emitted file. Fails on any answer but 200. Public sample data only: never a patient's.
 */
export async function fetchSample(url: URL | string): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`sample ${String(url)}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * A hanging protocol (spec §5): a grid of viewers and the rules that assign a study's series to
 * its cells. The viewer shell lays it out (`HangingView`); a manifest entry names the default.
 */
export interface HangingProtocol {
  readonly rows: number;
  readonly columns: number;
  /** The cells, row by row. */
  readonly cells: readonly HangingCell[];
  /** Navigating in one cell moves the others to the same patient position. */
  readonly linked?: boolean;
}

export interface HangingCell {
  /**
   * The manifest sequence this cell shows, matched against each sequence's ID and name, ignoring
   * case and punctuation. Cells left empty then take the study's other series, in manifest
   * sequence order.
   */
  readonly sequence?: string;
  /** The cell's viewer layout; the manifest entry's default when absent. */
  readonly layout?: string;
  /**
   * The volume the cell shows first, from 0, for series that hold several (echoes, phases, a 4D
   * file's volumes; specs/geometry/volume-v1.md §7); the first when absent or past the last.
   */
  readonly volume?: number;
}

/** Catalog IDs of a modality descriptor's texts (1.10.0). */
export interface DescriptorMessageIds {
  /** Translates `descriptor.name`. */
  readonly name?: string;
  /** Translates `descriptor.description`. */
  readonly description?: string;
  /** Translate the formats' names, by format ID. */
  readonly formats?: Readonly<Record<string, string>>;
}

/**
 * De-identification profiles and options as the wizard shows them (spec §7). English text,
 * translated by the catalog IDs each choice names (1.10.0).
 */
export interface DeidCatalog {
  readonly profiles: readonly DeidChoice[];
  readonly options: readonly (DeidChoice & { readonly default: boolean })[];
}

export interface DeidChoice {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** The catalog ID that translates `name` (1.10.0). */
  readonly nameId?: string;
  /** The catalog ID that translates `description` (1.10.0). */
  readonly descriptionId?: string;
}

/** The name, size and first bytes of a candidate file, read into memory. */
export interface FileProbe {
  readonly name: string;
  readonly size: number;
  readonly head: Uint8Array;
}

export interface AcceptRule {
  /** A format ID from the descriptor. */
  readonly format: string;
  /** How many leading bytes `matches` needs in `FileProbe.head`. */
  readonly headBytes: number;
  readonly matches: (probe: FileProbe) => boolean;
}

/**
 * What an ingest worker serves the upload orchestrator (spec §5, §7): parse and group the files
 * of one upload, then de-identify them series by series with the entry's profile, keeping
 * plaintext in memory. The worker calls `serveIngest(pipeline)`; the host may start several
 * workers of one plugin (a pool) and `open`s the same files in each, so calls name files by
 * their index in that list.
 *
 * De-identification comes after the uploader assigned each source patient a pseudonym, because
 * it writes the pseudonym and the patient's date shift (`docs/architecture.md` §3) into the data.
 * Every call must be deterministic for the same files and context: the orchestrator may
 * `prepare` an asset again after an interruption.
 */
export type IngestPipeline = {
  /**
   * The files of this upload; later calls refer to them by index. `paths` holds each file's
   * path relative to the folder the user picked or dropped (`folder/sub/name.ext`), or its bare
   * name: plugins may group files by folder. Paths stay on the device like the files.
   */
  open(files: readonly File[], paths: readonly string[]): void | Promise<void>;
  /**
   * Parses and groups the opened files into series of the given manifest entries. With
   * `progress`, the index of each file is posted on that port once the scan is done with it, so
   * the host shows how far it got; the host transfers the port.
   */
  scan(entries: readonly ManifestModality[], progress?: MessagePort): Promise<ScanResult>;
  /** The de-identified study and series metadata and the receipt of one scanned series. */
  describe(series: ScannedSeries, context: IngestContext): Promise<DescribedSeries>;
  /** What de-identifying each asset of a scanned series removes, for the review screen. */
  review(series: ScannedSeries, context: IngestContext): Promise<AssetReview[]>;
  /** De-identifies asset `index` of a scanned series; its buffer is transferred. */
  prepare(series: ScannedSeries, index: number, context: IngestContext): Promise<PreparedAsset>;
  /**
   * The SOP Instance UID each asset of a DICOM series will carry once de-identified (remapped
   * with the context's key), read without de-identifying the files; null for an asset without
   * one and for every asset of other formats. The host matches assets uploaded before a reload
   * by it, and the other formats by a hash of their prepared bytes.
   */
  identify(series: ScannedSeries, context: IngestContext): Promise<readonly (string | null)[]>;
  /**
   * A picture of asset `index`'s pixels for the review's pixel tools: the first frame,
   * display-ready, read from the file before de-identification touches anything but metadata.
   * Only series the scan marked `pixels` have one; others, and pixels no decoder here reads, fail
   * with the code `no-preview`. Its buffer is transferred; it never leaves the device.
   */
  preview(series: ScannedSeries, index: number): Promise<PixelPreview>;
  /**
   * The series' picture for its thumbnail (1.10.0), called only for series the scan marked
   * `thumbnail`: what the series shows once de-identified (the plugin applies `context.masks`
   * where they concern its pixels), upright and display-ready. The host scales it down, encodes
   * it as a small PNG and uploads it encrypted as the series' `thumbnail` asset, as it does for
   * built-in modalities; a failure leaves the series without one and never fails the upload. Its
   * buffer is transferred; it never leaves the device unencrypted. Pipelines built against older
   * versions have none.
   */
  thumbnail?(series: ScannedSeries, context: IngestContext): Promise<SeriesPicture>;
};

/** A picture of a series for its thumbnail (1.10.0). */
export interface SeriesPicture {
  readonly width: number;
  readonly height: number;
  /** `width` × `height` RGBA pixels, 8 bits per sample. */
  readonly rgba: ArrayBuffer;
}

/** A rectangle of stored pixels, from the top-left pixel: columns `x`… and rows `y`…. */
export interface PixelMask {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One asset's pixels as the review shows them. */
export interface PixelPreview {
  readonly width: number;
  readonly height: number;
  /** `width` × `height` RGBA pixels, 8 bits per sample (DICOM: windowed for display). */
  readonly rgba: ArrayBuffer;
  /**
   * Why masks cannot be applied to these pixels without converting the file: `compressed`
   * (JPEG, HEIC, compressed DICOM: a codec would encode them again) or `layout` (a pixel layout
   * masks do not handle). Absent when they can.
   */
  readonly maskProblem?: "compressed" | "layout";
}

export interface ScanResult {
  readonly series: readonly ScannedSeries[];
  /**
   * Files the plugin accepted by their first bytes but cannot ingest, with a short code and,
   * since 1.2.0, what the reader said (`detail`: English, for the host's logs, never shown as a
   * translated message). Since 1.10.0 a plugin may say why for the uploader (`reason`).
   */
  readonly rejected: readonly {
    readonly file: number;
    readonly code: string;
    readonly detail?: string;
    /**
     * Why, for the uploader (1.10.0): a message of the plugin's catalog with its values, which
     * the upload page shows in the interface's language in place of "could not be read" (an
     * ingest worker has no host: it returns the message, the page formats it). Values must not
     * hold what identifies a patient: the page shows them, and they never leave the device.
     */
    readonly reason?: PluginMessage;
  }[];
}

/**
 * A series found in the files. Its patient and study keys are source identifiers (a DICOM
 * Patient ID, a Study Instance UID): they may identify the patient, so they stay on the device.
 */
export interface ScannedSeries {
  /** Unique within the upload. */
  readonly key: string;
  /** The source patient ID; null when the files name no patient. Never uploaded. */
  readonly patient: string | null;
  /** Groups the patient's series into studies. Never uploaded. */
  readonly study: string;
  /** The manifest modality entry it belongs to: the plugin's best guess among `entries`. */
  readonly modality: string;
  /** The entries it may belong to (their formats and profiles fit); the uploader picks one. */
  readonly entries: readonly string[];
  /** The sequence of `modality` it was matched to, if the entry declares sequences. */
  readonly sequence?: string;
  /** The format ID of its assets. */
  readonly format: string;
  /** The files of each asset, by index into the opened files (`docs/architecture.md` §11). */
  readonly assets: readonly (readonly number[])[];
  /** Plaintext bytes of the files, for progress estimates. */
  readonly bytes: number;
  /** A short label for the uploader (for example the series description). Never uploaded. */
  readonly label: string;
  /**
   * Risks left in the pixels, as the receipt lists them (`specs/deid/receipt-v1`), found before
   * de-identification: the uploader confirms or excludes a flagged series (spec §7 step 4).
   */
  readonly riskFlags: readonly string[];
  /**
   * Attributes the uploader may split the series by, by name: each holds one value per
   * asset (`values[i]` is asset `i`'s; empty where the asset has none). The upload page offers
   * those whose values differ. Read before de-identification, so they never leave the device.
   */
  readonly attributes?: Readonly<Record<string, readonly string[]>>;
  /**
   * Its pixels can be previewed for the review's pixel tools: OCR and masks. Pictures
   * and image DICOM have it; volume files, videos, slides, meshes and signals do not.
   */
  readonly pixels?: boolean;
  /**
   * The plugin's pipeline makes the series' thumbnail picture (`IngestPipeline.thumbnail`,
   * 1.10.0). Without it, the host makes one from the pixel preview of a `pixels` series, and
   * other series get none.
   */
  readonly thumbnail?: boolean;
}

/** What de-identifying a series needs from the orchestrator. */
export interface IngestContext {
  /** The series' manifest entry: its de-identification profile and options. */
  readonly entry: ManifestModality;
  /** The project's `deid-uid` secret (UID mapping and date shifts). */
  readonly uidKey: Uint8Array;
  /** The patient's date shift in days, added to every date (negative: into the past). */
  readonly dateShiftDays: number;
  /** The pseudonym the uploader assigned to the series' patient. */
  readonly pseudonym: string;
  /**
   * Rectangles to black out in every image of the series before it is encrypted (spec §7 step 4).
   * Only pixels stored as they are take them (`PixelPreview.maskProblem`); `prepare`
   * fails with the code `mask` otherwise.
   */
  readonly masks?: readonly PixelMask[];
}

export interface DescribedSeries {
  /** De-identified study fields, for the study row's metadata. */
  readonly study: Pick<StudyMeta, "date" | "description" | "label">;
  /** The series row's metadata; the orchestrator sets `sequence` from the assignment. */
  readonly meta: SeriesMeta;
  /** The de-identification receipt (`specs/deid/receipt-v1`). */
  readonly receipt: DeidReceipt;
}

/** One asset of a reviewed series (spec §7 step 5). */
export interface AssetReview {
  /** The paths of the asset's files, as `open` received them. Never uploaded. */
  readonly files: readonly string[];
  /**
   * What de-identification removed (X), emptied (Z), replaced (D, U) or cleaned (C), and the
   * fields the pseudonym is written over (P).
   */
  readonly changes: readonly AssetChange[];
  /**
   * Where the pixels likely hold burned-in text: an ultrasound image's size and its
   * calibrated regions (Sequence of Ultrasound Regions), outside which scanners write the
   * patient's name, the date and the settings. A hint for the uploader's check, never uploaded.
   */
  readonly scan?: {
    readonly columns: number;
    readonly rows: number;
    readonly regions: readonly UltrasoundRegion[];
  };
}

export interface AssetChange {
  /** The format's name for the field (a DICOM keyword, a NIfTI field, a PNG chunk), never its value. */
  readonly field: string;
  readonly action: "X" | "Z" | "D" | "C" | "U" | "P";
  /**
   * The cleaned text of a C change (Clean Descriptors), for the uploader to check what stays. It is
   * shown on the review screen only and never leaves the device.
   */
  readonly value?: string;
}

export interface PreparedAsset {
  /** The de-identified plaintext of the asset. */
  readonly bytes: ArrayBuffer;
  readonly meta: AssetMeta;
}

/**
 * What the viewer shell hands a viewer component. Inside it, a viewer reaches the shell through
 * `@yggdrasil/viewer-shell`: `ToolbarGroup` and `SidePanel` slots, `useShortcut`, `useUndo`.
 */
export interface ViewerProps extends ViewerData {
  readonly target: Target;
  readonly layout: string;
  /**
   * The volume shown of a series that holds several (specs/geometry/volume-v1.md §7), from 0: the
   * host keeps it (in the URL, or a hanging protocol cell's). The first when absent.
   */
  readonly volume?: number;
  /** The reader picked another volume; without it, the viewer keeps the choice itself. */
  readonly onVolume?: (volume: number) => void;
  /**
   * The view to open on (1.11.0), as the host keeps it (the workspace's address): the viewer
   * applies it once, when the target is shown, where it fits the data.
   */
  readonly view?: ViewerView;
  /** The view changed (1.11.0): the viewer reports it as the reader moves; hosts may debounce. */
  readonly onView?: (view: ViewerView) => void;
}

/** What a viewer shows of its target (1.11.0), for links to "this slice, this window". */
export interface ViewerView {
  /** The slice or image of the main view, from 1 (in a multiplanar layout, the first plane's). */
  readonly slice?: number;
  /** The window of a grey-scale image, in modality values (a CT's Hounsfield units). */
  readonly window?: { readonly width: number; readonly center: number };
  /**
   * The main view's zoom relative to the image fitted to the view (1.12.0): 1, or absent, is
   * fitted; 2 shows it twice as large. Independent of the view's size.
   */
  readonly zoom?: number;
  /**
   * How far the main view is moved from its fitted centre (1.12.0), along the screen's
   * rightward and downward axes, in the image's world units (millimetres where it has a pixel
   * spacing, else pixels); absent is centred.
   */
  readonly pan?: readonly [number, number];
}

/**
 * The target's data as the host decrypts it: plugins cannot reach the API or the keys, so
 * the host lists the assets and reads their plaintext, which stays in memory (never a Blob or URL).
 */
export interface ViewerData {
  /** The target series' complete, readable assets with their decrypted metadata, in upload order. */
  readonly assets: readonly ViewerAsset[];
  /** Plaintext bytes `[start, end)` of an asset (all of it by default), in a fresh buffer. */
  readonly read: (
    assetId: string,
    start?: number,
    end?: number,
  ) => Promise<Uint8Array<ArrayBuffer>>;
}

export interface ViewerAsset {
  readonly id: string;
  readonly meta: AssetMeta;
  /** Plaintext bytes, where the host knows them: videos are read by range. */
  readonly size?: number;
}
