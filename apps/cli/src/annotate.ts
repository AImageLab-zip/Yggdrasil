/**
 * `ygg annotate` (spec §6, contracts 1.66.0): a dataset's own annotations (segmentation masks,
 * polygons, boxes and attached files) brought in as imported annotations, the dataset's ground
 * truth that annotators see as the task's `importedVisibility` says, start from, and that counts
 * as no reading.
 *
 * An **import plan** (JSON) is the SDK importer's (`yggdrasil_processor.importer`), so one file
 * serves both: `dataset` names the dataset (shown as the annotations' author), and each output
 * names the `task` it fills (the SDK's `id`, a processor output bound to a task, is read as the
 * task's ID) and where its files are:
 *
 * ```json
 * {
 *   "dataset": "CholecSeg8k",
 *   "outputs": [
 *     {"task": "anatomy", "file": "labelsTr/{patient}.nii.gz", "labels": {"1": "liver"}},
 *     {"task": "tools", "file": "masks/{series}/frame_{frame}.png", "labels": {"#ff0000": "grasper"}},
 *     {"task": "trace", "files": "replays/{seriesId}/*.json.gz",
 *      "mediaType": "application/vnd.yggdrasil.agent-replay+gzip"}
 *   ]
 * }
 * ```
 *
 * - `file`: a path under the folder with placeholders: `{patient}` (the pseudonym), `{study}` and
 *   `{series}` (their descriptions; `ygg upload --name-series` keeps each file's name there),
 *   `{seriesId}` (the series' ID), `{source}` (with `ygg upload --annotations`: the name, without
 *   extension, of the file the series was uploaded from) and `{frame}` (a video's frame number,
 *   for its masks); `*` and `?` match as in a shell, within one folder.
 * - `labels` maps the file's values to the task's label IDs: grey values or palette indices of a
 *   PNG, voxel values of a NIfTI file, or `#rrggbb` colours of a colour PNG. `ignore` lists values
 *   left as background; any other value fails the file. `0` (and `#000000`) is background unless
 *   `labels` names it.
 * - `authorship`: who made the output's annotations, when and in which system
 *   (`specs/annotation/origin-v1.schema.json`), kept with each and shown to readers.
 * - Masks of a series-level labelmap task are NIfTI files on the series' geometry (the same
 *   dimensions, spacing, origin and axes); those of an asset-level task are PNG or NIfTI masks of
 *   the picture's or the video frame's pixels.
 * - `files` (an attachment task, `ygg.attachment.file@1`): the pattern of files attached as they
 *   are, never read. Every file a series' pattern takes goes into one annotation of that series
 *   (or of its one image, for an asset-level task), at most the task's `maxFiles`; `mediaType`
 *   is what they are stored as (by default from the file's extension, else
 *   `application/octet-stream`), which the task's `mediaTypes` must accept.
 *
 * Masks are read, checked and written again on this machine as the platform's own labelmaps
 * (`specs/geometry/volume-v1.md` §6: a gzipped NIfTI with nothing of the file's header but its
 * geometry), attached files sent byte for byte, each encrypted as a derived asset of its series,
 * and their annotations sealed and signed as the importing member's, named by the dataset.
 * Classifications and tables of the SDK's plans are not read: the command says which outputs it
 * skips. Those come as ready answers (`answers.ts`).
 */
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { assetPixelGeometry, sameGeometry, writeLabelmap } from "@yggdrasil/cornerstone/labelmap";
import { pngSamples } from "@yggdrasil/cornerstone/png";
import { readVolumeFile } from "@yggdrasil/cornerstone/volume-file";
import { uuidv7 } from "@yggdrasil/crypto";
import {
  type AnnotationOrigin,
  type AssetMeta,
  type AttachedFile,
  type AttachmentFileBody,
  type Manifest,
  type Task,
  type VolumeGeometry,
  validate,
} from "@yggdrasil/specs";

export const LABELMAP = "ygg.segmentation.labelmap@1";
export const POLYGON = "ygg.geometry.polygon@1";
export const BOX = "ygg.geometry.box@1";
export const ATTACHMENT = "ygg.attachment.file@1";
const IMPORTED_TYPES = new Set([LABELMAP, POLYGON, BOX, ATTACHMENT]);
const PLACEHOLDER = /\{(patient|study|seriesId|series|source|frame)\}/g;
/** The attachment body's media type pattern. */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
/** The largest file attached, as in the web app: it is held whole in memory while sealed. */
export const MAX_ATTACHMENT_BYTES = 200 * 1000 * 1000;
/** An attachment task's `maxFiles` when its configuration sets none. */
const MAX_FILES = 20;
const MAX_DATASET = 120;

export class ImportPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportPlanError";
  }
}

export interface PlanOutput {
  /** The task the masks go to. */
  readonly task: string;
  /** The files' path pattern, under the folder. */
  readonly file: string;
  /**
   * File values → label IDs: a mask's values (`"3"`, `"#ff0000"`), or a shape's class (`"11"`,
   * `"Tumor"`; `"*"` for every other class).
   */
  readonly labels: ReadonlyMap<string, string>;
  /** Values (or shape classes) left out: background for masks, skipped shapes. */
  readonly ignore: ReadonlySet<string>;
  /** Shapes: the property holding each shape's class (`label`; QuPath `classification.name`). */
  readonly label: string;
  /** Shapes: whether coordinates count from pixel corners (`corner`, the default) or centres. */
  readonly origin: "corner" | "center";
  /** Shapes: added to every coordinate first, for shapes drawn on a crop. */
  readonly offset: readonly [number, number];
  /** Files attached as they are (`"files"`, an attachment task), not masks or shapes. */
  readonly attach?: boolean;
  /** Attached files: the media type they are stored as (else by extension). */
  readonly mediaType?: string;
  /** Where the output's annotations were made (`authorship` in the plan), kept with each. */
  readonly made?: AnnotationOrigin;
}

export interface ImportPlan {
  readonly dataset: string;
  readonly outputs: readonly PlanOutput[];
  /** Outputs of the plan this command does not import yet (classifications, tables), by task. */
  readonly skipped: readonly string[];
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ImportPlanError(`${where} is not an object`);
  }
  return value as Record<string, unknown>;
}

/** Reads an import plan; `fallbackName` names the dataset when the plan names none. */
export function parseImportPlan(text: string, fallbackName?: string): ImportPlan {
  let document: Record<string, unknown>;
  try {
    document = record(JSON.parse(text), "the plan");
  } catch (error) {
    if (error instanceof ImportPlanError) throw error;
    throw new ImportPlanError(`the plan is not JSON: ${(error as Error).message}`);
  }
  const named = document.dataset ?? document.name ?? fallbackName;
  const control = (text: string) =>
    [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
  if (typeof named !== "string" || !named.trim() || control(named)) {
    throw new ImportPlanError('name the dataset: "dataset": "<name>"');
  }
  const dataset = named.trim();
  if (dataset.length > MAX_DATASET) {
    throw new ImportPlanError(`the dataset's name is longer than ${MAX_DATASET} characters`);
  }
  if (!Array.isArray(document.outputs) || document.outputs.length === 0) {
    throw new ImportPlanError('the plan lists no "outputs"');
  }
  const outputs: PlanOutput[] = [];
  const skipped: string[] = [];
  document.outputs.forEach((raw, i) => {
    const spec = record(raw, `output ${i + 1}`);
    const task = spec.task ?? spec.id;
    if (typeof task !== "string" || !task) {
      throw new ImportPlanError(`output ${i + 1} names no "task"`);
    }
    if (spec.type !== undefined && !IMPORTED_TYPES.has(String(spec.type))) {
      skipped.push(task);
      return;
    }
    if (typeof spec.files === "string" || spec.type === ATTACHMENT) {
      outputs.push(attachOutput(task, spec));
      return;
    }
    if (typeof spec.file !== "string" || !spec.file) {
      if (spec.table !== undefined) {
        skipped.push(task);
        return;
      }
      throw new ImportPlanError(`output ${task}: name its files ("file")`);
    }
    const labels = new Map<string, string>();
    for (const [value, label] of Object.entries(
      record(spec.labels ?? {}, `output ${task}'s labels`),
    )) {
      if (typeof label !== "string") {
        throw new ImportPlanError(`output ${task}: label of ${value} is not a label ID`);
      }
      labels.set(value.trim(), label);
    }
    if (labels.size === 0) throw new ImportPlanError(`output ${task}: map values to labels`);
    const ignore = new Set<string>();
    for (const value of Array.isArray(spec.ignore) ? spec.ignore : []) {
      ignore.add(String(value).trim());
    }
    const origin = spec.origin ?? "corner";
    if (origin !== "corner" && origin !== "center") {
      throw new ImportPlanError(`output ${task}: "origin" is "corner" or "center"`);
    }
    const offset = spec.offset ?? [0, 0];
    if (
      !Array.isArray(offset) ||
      offset.length !== 2 ||
      !offset.every((v) => typeof v === "number" && Number.isFinite(v))
    ) {
      throw new ImportPlanError(`output ${task}: "offset" is [x, y]`);
    }
    if (spec.file.split("{frame}").length > 2) {
      throw new ImportPlanError(`output ${task}: {frame} appears more than once`);
    }
    outputs.push({
      task,
      file: spec.file.split(sep).join("/"),
      labels,
      ignore,
      label: typeof spec.label === "string" && spec.label ? spec.label : "label",
      origin,
      offset: [offset[0] as number, offset[1] as number],
      ...madeOf(task, spec),
    });
  });
  return { dataset, outputs, skipped };
}

/** An output's `authorship`: who made its annotations, when and where (`origin-v1`). */
function madeOf(task: string, spec: Record<string, unknown>): { made?: AnnotationOrigin } {
  if (spec.authorship === undefined) return {};
  const checked = validate("urn:ygg:schema:annotation:origin:1", spec.authorship);
  if (!checked.ok) {
    const error = checked.errors.at(-1);
    throw new ImportPlanError(
      `output ${task}: "authorship"${error?.instancePath ?? ""} ${error?.message ?? "is not valid"}`,
    );
  }
  const problem = originProblem(checked.value);
  if (problem) throw new ImportPlanError(`output ${task}: "authorship": ${problem}`);
  return { made: checked.value };
}

/** What is wrong with an origin beyond its schema: a person has a name. */
export function originProblem(origin: AnnotationOrigin | undefined): string | undefined {
  return origin?.authorKind === "person" && origin.author === undefined
    ? "a person needs an author"
    : undefined;
}

/** An output of files attached as they are: `files` (or `file`) and an optional `mediaType`. */
function attachOutput(task: string, spec: Record<string, unknown>): PlanOutput {
  const files = spec.files ?? spec.file;
  if (typeof files !== "string" || !files) {
    throw new ImportPlanError(`output ${task}: name its files ("files")`);
  }
  if (files.includes("{frame}")) {
    throw new ImportPlanError(`output ${task}: {frame} is for masks of video frames`);
  }
  let mediaType: string | undefined;
  if (spec.mediaType !== undefined) {
    const type = typeof spec.mediaType === "string" ? spec.mediaType.trim().toLowerCase() : "";
    if (!MEDIA_TYPE.test(type) || type.length > 127) {
      throw new ImportPlanError(`output ${task}: "mediaType" is a media type (type/subtype)`);
    }
    mediaType = type;
  }
  return {
    task,
    file: files.split(sep).join("/"),
    labels: new Map(),
    ignore: new Set(),
    label: "label",
    origin: "corner",
    offset: [0, 0],
    attach: true,
    ...(mediaType !== undefined && { mediaType }),
    ...madeOf(task, spec),
  };
}

const MEDIA_TYPES: readonly (readonly [RegExp, string])[] = [
  [/\.json$/i, "application/json"],
  [/\.(gz|tgz)$/i, "application/gzip"],
  [/\.zip$/i, "application/zip"],
  [/\.pdf$/i, "application/pdf"],
  [/\.txt$/i, "text/plain"],
  [/\.csv$/i, "text/csv"],
  [/\.md$/i, "text/markdown"],
  [/\.png$/i, "image/png"],
  [/\.jpe?g$/i, "image/jpeg"],
];

/** A file's media type by its extension; `application/octet-stream` when unknown. */
export function mediaTypeByName(name: string): string {
  return MEDIA_TYPES.find(([pattern]) => pattern.test(name))?.[1] ?? "application/octet-stream";
}

/** Whether `mediaType` is among `accepted` (`type/subtype` or `type/*`); any when absent. */
export function mediaTypeAccepted(mediaType: string, accepted: readonly string[] | undefined) {
  if (!accepted) return true;
  const [type] = mediaType.split("/");
  return accepted.some((entry) => entry === mediaType || entry === `${type}/*`);
}

/** A file name as an attachment's body records it: no folders or control characters, ≤ 255. */
export function attachedName(path: string): string {
  const base = path.split(/[/\\]/).pop() ?? "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are removed.
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return [...(clean || "file")].slice(0, 255).join("");
}

/** A mask's file value as a plan writes it: a number, or a lower-case `#rrggbb`. */
function valueKey(value: unknown): string | undefined {
  const text = String(value).trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(text)) return text;
  const n = Number(text);
  return Number.isInteger(n) && n >= 0 && text !== "" ? String(n) : undefined;
}

// --- Matching -------------------------------------------------------------------------------------

/** What `match` needs to know of the project. */
export interface ImportTargets {
  readonly manifest: Manifest;
  readonly patients: readonly { readonly id: string; readonly pseudonym: string }[];
  readonly studies: readonly {
    readonly id: string;
    readonly patientId: string;
    readonly description?: string;
  }[];
  readonly series: readonly {
    readonly id: string;
    readonly studyId: string;
    readonly modality: string;
    readonly description?: string;
    readonly geometry?: VolumeGeometry;
  }[];
  /** A series' stored source assets with their metadata. */
  assetsOf(seriesId: string): Promise<readonly { readonly id: string; readonly meta: AssetMeta }[]>;
  /** `{source}`: the uploaded file's name each series came from, by series ID. */
  readonly sources?: ReadonlyMap<string, string>;
}

interface CandidateBase {
  /** Stable across runs: the output's task, the target and the frame (or the file). */
  readonly key: string;
  readonly task: Task;
  readonly target: { readonly kind: "series" | "asset"; readonly id: string };
  readonly seriesId: string;
  /** The file, under the folder (`/`-separated); of attached files, the first. */
  readonly file: string;
  readonly frame?: number;
  readonly output: PlanOutput;
}

/** One mask or shapes file and where it goes. */
export interface MaskCandidate extends CandidateBase {
  /** A mask (labelmap task), or a file of shapes (polygon or box task). */
  readonly kind: "mask" | "shapes";
  readonly geometry: VolumeGeometry;
}

/** A file attached as it is, as an attachment's body names it, and where it is. */
export interface FileToAttach {
  /** Under the folder (`/`-separated). */
  readonly path: string;
  readonly name: string;
  readonly mediaType: string;
}

/** The files attached to one target: one annotation of an attachment task. */
export interface FilesCandidate extends CandidateBase {
  readonly kind: "files";
  readonly files: readonly FileToAttach[];
}

export type Candidate = MaskCandidate | FilesCandidate;

export interface Matched {
  readonly candidates: readonly Candidate[];
  /** Files the outputs' patterns take that belong to no target. */
  readonly unmatched: readonly string[];
  /** Why an output or a target cannot be imported. */
  readonly problems: readonly string[];
}

function escapeRegex(text: string): string {
  return text.replace(/[.+^$()|[\]\\]/g, "\\$&");
}

/** The pattern as a regular expression, its placeholders filled, `{frame}` captured. */
function patternOf(
  pattern: string,
  values: Readonly<Record<string, string | undefined>>,
): RegExp | null {
  let source = "";
  let at = 0;
  for (const match of pattern.matchAll(PLACEHOLDER)) {
    source += glob(pattern.slice(at, match.index));
    const name = match[1] ?? "";
    if (name === "frame") source += "(\\d+)";
    else {
      const value = values[name];
      if (value === undefined) return null;
      source += escapeRegex(value);
    }
    at = (match.index ?? 0) + match[0].length;
  }
  source += glob(pattern.slice(at));
  return new RegExp(`^${source}$`);
}

function glob(text: string): string {
  return escapeRegex(text).replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
}

/** Every file under `root`, as `/`-separated paths from it, in a stable order. */
export async function filesUnder(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) found.push(relative(root, path).split(sep).join("/"));
    }
  }
  await walk(root);
  return found;
}

/** As a label in a shape output's `labels`: each class is its own label ID. */
const IDENTITY = "*";

/** Which file goes to which target, for every output of `plan`. */
export async function match(
  plan: ImportPlan,
  project: ImportTargets,
  files: readonly string[],
): Promise<Matched> {
  const candidates: Candidate[] = [];
  const problems: string[] = [];
  const claimed = new Set<string>();
  const tasks = new Map(project.manifest.tasks.map((task) => [task.id, task]));
  const studies = new Map(project.studies.map((study) => [study.id, study]));
  const patients = new Map(project.patients.map((patient) => [patient.id, patient]));
  const anyValue = (pattern: string) => patternOf(pattern.replace(PLACEHOLDER, "*"), {});
  // Outputs refused for a problem of the plan: their files are not reported as unmatched too.
  const refused = new Set<PlanOutput>();

  const refuse = (output: PlanOutput, problem: string) => {
    problems.push(problem);
    refused.add(output);
  };
  for (const output of plan.outputs) {
    const task = tasks.get(output.task);
    if (!task) {
      refuse(output, `task ${output.task}: the project has no such task`);
      continue;
    }
    if (!IMPORTED_TYPES.has(task.type)) {
      refuse(
        output,
        `task ${output.task}: only masks, polygons, boxes and files are imported for now`,
      );
      continue;
    }
    if ((task.type === ATTACHMENT) !== (output.attach === true)) {
      refuse(
        output,
        output.attach
          ? `task ${output.task}: files are attached to an attachment task (${ATTACHMENT})`
          : `task ${output.task}: an attachment task: name its files with "files"`,
      );
      continue;
    }
    const shapes = task.type === POLYGON || task.type === BOX;
    if (task.type === LABELMAP) {
      const bad = [...output.labels.keys(), ...output.ignore].filter((v) => !valueKey(v));
      if (bad.length > 0) {
        refuse(
          output,
          `task ${output.task}: ${bad.join(", ")}: no mask value (a number or #rrggbb)`,
        );
        continue;
      }
    }
    const known = new Set(
      ((task.config as { labels?: { id: string }[] } | undefined)?.labels ?? []).map(
        ({ id }) => id,
      ),
    );
    const unknown = [...output.labels.values()].filter(
      (label) => !known.has(label) && !(shapes && label === IDENTITY),
    );
    if (unknown.length > 0) {
      refuse(output, `task ${output.task}: no label ${[...new Set(unknown)].join(", ")}`);
      continue;
    }
    if (task.level !== "series" && task.level !== "asset") {
      refuse(
        output,
        output.attach
          ? `task ${output.task}: files are attached to series or images only for now`
          : `task ${output.task}: masks go on series or images only`,
      );
      continue;
    }
    const attachConfig = task.config as { mediaTypes?: string[]; maxFiles?: number } | undefined;
    if (
      output.mediaType !== undefined &&
      !mediaTypeAccepted(output.mediaType, attachConfig?.mediaTypes)
    ) {
      refuse(output, `task ${output.task}: the task takes no ${output.mediaType} files`);
      continue;
    }
    if (shapes && (task.level !== "asset" || output.file.includes("{frame}"))) {
      refuse(output, `task ${output.task}: shapes are imported on pictures (asset-level tasks)`);
      continue;
    }
    const framed = output.file.includes("{frame}");
    for (const series of project.series) {
      if (task.modality && series.modality !== task.modality) continue;
      const study = studies.get(series.studyId);
      const patient = study ? patients.get(study.patientId) : undefined;
      if (!study || !patient) continue;
      const pattern = patternOf(output.file, {
        patient: patient.pseudonym,
        study: study.description,
        series: series.description,
        seriesId: series.id,
        source: project.sources?.get(series.id),
      });
      if (!pattern) continue;
      const found = files.filter((file) => pattern.test(file));
      if (found.length === 0) continue;
      const where = `${patient.pseudonym}${series.description ? ` / ${series.description}` : ""}`;
      if (output.attach) {
        let target: Candidate["target"] = { kind: "series", id: series.id };
        if (task.level === "asset") {
          const assets = await project.assetsOf(series.id);
          const [asset] = assets;
          if (assets.length !== 1 || !asset) {
            problems.push(`${where}: files of images are attached on series of one image`);
            continue;
          }
          target = { kind: "asset", id: asset.id };
        }
        const max = attachConfig?.maxFiles ?? MAX_FILES;
        if (found.length > max) {
          problems.push(
            `${where}: ${found.length} files for task ${output.task}, which takes at most ${max}`,
          );
          continue;
        }
        const attached = found.map((path) => ({
          path,
          name: attachedName(path),
          mediaType: output.mediaType ?? mediaTypeByName(path),
        }));
        const refusedType = attached.find(
          ({ mediaType }) => !mediaTypeAccepted(mediaType, attachConfig?.mediaTypes),
        );
        if (refusedType) {
          problems.push(
            `${refusedType.path}: task ${output.task} takes no ${refusedType.mediaType} files`,
          );
          continue;
        }
        for (const path of found) claimed.add(path);
        candidates.push({
          kind: "files",
          // The server keeps one of the dataset's attachments per task and target.
          key: `${output.task}|${target.id}`,
          task,
          target,
          seriesId: series.id,
          file: found[0] as string,
          files: attached,
          output,
        });
        continue;
      }
      if (task.level === "series") {
        if (framed) {
          problems.push(`task ${output.task}: {frame} is for masks of video frames`);
          break;
        }
        if (!series.geometry) {
          problems.push(`${where}: the series is no volume, its masks cannot be imported`);
          continue;
        }
        if (found.length > 1) {
          problems.push(`${where}: several files for task ${output.task}: ${found.join(", ")}`);
          continue;
        }
        const file = found[0] as string;
        claimed.add(file);
        candidates.push({
          kind: "mask",
          key: `${output.task}|${series.id}`,
          task,
          target: { kind: "series", id: series.id },
          seriesId: series.id,
          file,
          geometry: series.geometry,
          output,
        });
        continue;
      }
      const assets = await project.assetsOf(series.id);
      const [asset] = assets;
      if (assets.length !== 1 || !asset) {
        problems.push(`${where}: masks of images go on series of one image or video`);
        continue;
      }
      const geometry = assetPixelGeometry(asset.meta);
      if (!geometry) {
        problems.push(`${where}: its image's size is not known`);
        continue;
      }
      if (shapes) {
        // Every file found holds shapes of this picture: QuPath and LabelMe write one per image.
        for (const file of found) {
          claimed.add(file);
          candidates.push({
            kind: "shapes",
            key: `${output.task}|${asset.id}|${file}`,
            task,
            target: { kind: "asset", id: asset.id },
            seriesId: series.id,
            file,
            geometry,
            output,
          });
        }
        continue;
      }
      const video = asset.meta.video !== undefined;
      if (video !== framed) {
        problems.push(
          video
            ? `${where}: a video's masks name their frame: put {frame} in the file pattern`
            : `${where}: {frame} is for masks of video frames`,
        );
        continue;
      }
      if (!video && found.length > 1) {
        problems.push(`${where}: several files for task ${output.task}: ${found.join(", ")}`);
        continue;
      }
      const frames = video ? asset.meta.video?.frames : undefined;
      for (const file of found) {
        const frame = video ? Number(pattern.exec(file)?.[1]) : undefined;
        if (frame !== undefined && frames !== undefined && frame >= frames) {
          problems.push(`${file}: frame ${frame} is past the video's last (${frames - 1})`);
          continue;
        }
        claimed.add(file);
        candidates.push({
          kind: "mask",
          key: `${output.task}|${asset.id}|${frame ?? ""}`,
          task,
          target: { kind: "asset", id: asset.id },
          seriesId: series.id,
          file,
          ...(frame !== undefined && { frame }),
          geometry,
          output,
        });
      }
    }
  }
  const taken = plan.outputs
    .filter((output) => !refused.has(output))
    .map(({ file }) => anyValue(file))
    .filter((p) => p !== null);
  const unmatched = files.filter(
    (file) => !claimed.has(file) && taken.some((pattern) => pattern.test(file)),
  );
  return { candidates, unmatched, problems };
}

// --- Masks ----------------------------------------------------------------------------------------

export class MaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaskError";
  }
}

/** A mask on its target's geometry: the platform's values and what they stand for. */
export interface Mask {
  readonly voxels: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;
  /** `value` → label ID, for the values present. */
  readonly segments: readonly { readonly value: number; readonly label: string }[];
}

/** The file's values, one key per voxel or pixel, on `geometry`. */
async function fileValues(
  bytes: Uint8Array,
  name: string,
  geometry: VolumeGeometry,
): Promise<string[]> {
  const [width, height, depth] = geometry.dimensions;
  if (/\.png$/i.test(name)) {
    if (depth !== 1) throw new MaskError("a PNG mask is for a picture or a video frame");
    const { header, channels, samples } = await pngSamples(bytes);
    if (header.width !== width || header.height !== height) {
      throw new MaskError(
        `the mask is ${header.width} × ${header.height}, the image ${width} × ${height}`,
      );
    }
    const values = new Array<string>(width * height);
    const wide = header.bitDepth === 16;
    for (let i = 0; i < values.length; i++) {
      const at = channels * i;
      if (channels >= 3) {
        const byte = (c: number) => {
          const sample = samples[at + c] ?? 0;
          return (wide ? sample >> 8 : sample).toString(16).padStart(2, "0");
        };
        values[i] = `#${byte(0)}${byte(1)}${byte(2)}`;
      } else values[i] = String(samples[at] ?? 0);
    }
    return values;
  }
  if (/\.nii(\.gz)?$/i.test(name)) {
    let volume: Awaited<ReturnType<typeof readVolumeFile>>;
    try {
      volume = await readVolumeFile(bytes, "nifti", { dimensions: geometry.dimensions });
    } catch (error) {
      throw new MaskError(`not a mask of the target's size: ${(error as Error).message}`);
    }
    if (!sameGeometry(geometry, volume.geometry)) {
      throw new MaskError(
        "the mask does not lie on its series' geometry (spacing, origin or axes)",
      );
    }
    const count = width * height * depth;
    const values = new Array<string>(count);
    for (let i = 0; i < count; i++) {
      const value = volume.scalars[i] ?? 0;
      if (!Number.isInteger(value) || value < 0) {
        throw new MaskError(`the mask holds ${value}, not a label value`);
      }
      values[i] = String(value);
    }
    return values;
  }
  throw new MaskError("masks are PNG or NIfTI (.nii, .nii.gz) files");
}

/**
 * Reads a mask file and maps its values onto the task's labels: each label the plan maps a value
 * to gets one value of the platform's mask (1, 2, … in the task's label order).
 */
export async function readMask(
  bytes: Uint8Array,
  name: string,
  candidate: Pick<MaskCandidate, "geometry" | "task" | "output">,
): Promise<Mask> {
  const { output, task, geometry } = candidate;
  // A copy: a Node Buffer may be a view of a larger pool, which the readers would misread.
  const values = await fileValues(new Uint8Array(bytes), name, geometry);
  const order = ((task.config as { labels?: { id: string }[] } | undefined)?.labels ?? []).map(
    ({ id }) => id,
  );
  const numberOf = new Map(order.map((label, i) => [label, i + 1]));
  const labels = new Map<string, string>();
  for (const [value, label] of output.labels) {
    const key = valueKey(value);
    if (key) labels.set(key, label);
  }
  const ignore = new Set([...output.ignore].flatMap((value) => valueKey(value) ?? []));
  const wide = order.length > 255;
  const voxels = wide ? new Uint16Array(values.length) : new Uint8Array(values.length);
  const present = new Set<string>();
  const unknown = new Set<string>();
  for (let i = 0; i < values.length; i++) {
    const value = values[i] ?? "0";
    const label = labels.get(value);
    if (label === undefined) {
      if (value !== "0" && value !== "#000000" && !ignore.has(value)) unknown.add(value);
      continue;
    }
    present.add(label);
    voxels[i] = numberOf.get(label) ?? 0;
  }
  if (unknown.size > 0) {
    const shown = [...unknown].slice(0, 5).join(", ");
    throw new MaskError(
      `values the plan maps to no label: ${shown}${unknown.size > 5 ? ", …" : ""}`,
    );
  }
  const segments = order
    .filter((label) => present.has(label))
    .map((label) => ({ value: numberOf.get(label) ?? 0, label }));
  return { voxels, segments };
}

/** The platform's labelmap of `mask` (`nifti+gzip`): only its geometry from the file. */
export function labelmapOf(mask: Mask, geometry: VolumeGeometry): Promise<Uint8Array<ArrayBuffer>> {
  return writeLabelmap({ geometry, voxels: mask.voxels });
}

/** The annotation payload of a mask stored as asset `assetId`. */
export function maskPayload(candidate: MaskCandidate, assetId: string, mask: Mask): unknown {
  return {
    body: { mask: { asset: assetId, encoding: "nifti+gzip" }, segments: mask.segments },
    selector:
      candidate.target.kind === "series"
        ? { space: "voxel", frameOfReference: "series" }
        : { space: "pixel", ...(candidate.frame !== undefined && { frame: candidate.frame }) },
    ...originOf(candidate.output),
  };
}

/** The payload's `origin`, when the output says where its annotations were made. */
const originOf = ({ made }: Pick<PlanOutput, "made">) => (made ? { origin: made } : {});

// --- Shapes ---------------------------------------------------------------------------------------

/** A shape read from a GeoJSON or LabelMe file: its label and selector geometry (pixel space). */
export interface ImportedShape {
  readonly label: string;
  readonly geometry:
    | { readonly type: "Polygon"; readonly coordinates: number[][][] }
    | { readonly type: "Box"; readonly min: [number, number]; readonly max: [number, number] };
}

function lookup(value: unknown, dotted: string): unknown {
  let at = value;
  for (const part of dotted.split(".")) {
    if (typeof at !== "object" || at === null) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

type Ring = [number, number][];

function ringOf(points: unknown): Ring | undefined {
  if (!Array.isArray(points)) return undefined;
  const ring: Ring = [];
  for (const point of points) {
    if (!Array.isArray(point) || point.length < 2) return undefined;
    const [x, y] = point.map(Number);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    ring.push([x as number, y as number]);
  }
  return ring;
}

/**
 * The shapes of a GeoJSON (a feature collection, QuPath's export among them, or a list of
 * features) or LabelMe file, as the SDK importer reads them: polygons (holes kept), LabelMe
 * rectangles as boxes, each with its class from `output.label`, mapped by `output.labels`
 * (`"*"` for every other class; mapped to `"*"`, a class is its own label ID, which must be one of
 * `known` when given); classes in `output.ignore` are left out, any other class fails the file.
 * Coordinates move by `offset`, then by half a pixel from corners to centres.
 */
export function readShapes(
  bytes: Uint8Array,
  output: PlanOutput,
  type: string,
  known?: ReadonlySet<string>,
): ImportedShape[] {
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new MaskError(`not JSON: ${(error as Error).message}`);
  }
  const found: { kind: "polygon" | "box"; rings: Ring[]; cls: string }[] = [];
  const classOf = (value: unknown) => {
    const named = typeof value === "object" && value !== null ? lookup(value, "name") : value;
    return named === undefined || named === null ? "" : String(named).trim();
  };
  if (typeof document === "object" && document !== null && "shapes" in document) {
    for (const item of ((document as { shapes?: unknown[] }).shapes ?? []) as unknown[]) {
      const ring = ringOf(lookup(item, "points"));
      const cls = classOf(lookup(item, output.label));
      const kind = String(lookup(item, "shape_type") ?? "polygon");
      if (ring && kind === "rectangle" && ring.length === 2)
        found.push({ kind: "box", rings: [ring], cls });
      else if (ring && kind === "polygon" && ring.length >= 3) {
        found.push({ kind: "polygon", rings: [ring], cls });
      }
    }
  } else {
    const type_ = lookup(document, "type");
    const features: unknown[] = Array.isArray(document)
      ? document
      : type_ === "FeatureCollection"
        ? ((lookup(document, "features") as unknown[] | undefined) ?? [])
        : type_ === "Feature"
          ? [document]
          : (() => {
              throw new MaskError("neither GeoJSON nor LabelMe");
            })();
    for (const feature of features) {
      const geometry = lookup(feature, "geometry");
      const cls = classOf(lookup(lookup(feature, "properties") ?? {}, output.label));
      const kind = lookup(geometry, "type");
      const coordinates = lookup(geometry, "coordinates");
      const polygons =
        kind === "Polygon"
          ? [coordinates]
          : kind === "MultiPolygon"
            ? (coordinates as unknown[])
            : [];
      for (const polygon of polygons ?? []) {
        if (!Array.isArray(polygon)) continue;
        const rings = polygon.map(ringOf);
        if (rings.every((ring) => ring !== undefined) && (rings[0]?.length ?? 0) >= 3) {
          found.push({ kind: "polygon", rings: rings as Ring[], cls });
        }
      }
    }
  }
  const [dx, dy] = output.offset;
  const shift = output.origin === "corner" ? 0.5 : 0;
  const at = ([x, y]: [number, number]): [number, number] => [
    Math.round((x + dx - shift) * 1000) / 1000,
    Math.round((y + dy - shift) * 1000) / 1000,
  ];
  const shapes: ImportedShape[] = [];
  const unknown = new Set<string>();
  for (const shape of found) {
    if (output.ignore.has(shape.cls)) continue;
    const mapped = output.labels.get(shape.cls) ?? output.labels.get("*");
    const label = mapped === IDENTITY ? shape.cls : mapped;
    if (label === undefined || (mapped === IDENTITY && known && !known.has(label))) {
      unknown.add(shape.cls || "(no class)");
      continue;
    }
    if (type === BOX) {
      const points = shape.rings.flat();
      const xs = points.map(([x]) => x);
      const ys = points.map(([, y]) => y);
      shapes.push({
        label,
        geometry: {
          type: "Box",
          min: at([Math.min(...xs), Math.min(...ys)]),
          max: at([Math.max(...xs), Math.max(...ys)]),
        },
      });
      continue;
    }
    let rings = shape.rings;
    if (shape.kind === "box") {
      const [[x0, y0], [x1, y1]] = shape.rings[0] as [[number, number], [number, number]];
      rings = [
        [
          [x0, y0],
          [x1, y0],
          [x1, y1],
          [x0, y1],
        ],
      ];
    }
    const closed = rings
      .map((ring) => {
        const points = ring.map(at);
        const [first] = points;
        const last = points[points.length - 1];
        if (first && last && (first[0] !== last[0] || first[1] !== last[1])) points.push(first);
        return points;
      })
      .filter((ring) => ring.length >= 4);
    if (closed.length === 0) throw new MaskError("a polygon has fewer than three distinct points");
    shapes.push({ label, geometry: { type: "Polygon", coordinates: closed } });
  }
  if (unknown.size > 0) {
    throw new MaskError(
      `classes the plan maps to no label: ${[...unknown].slice(0, 5).join(", ")}`,
    );
  }
  return shapes;
}

/** The annotation payload of attached files (`ygg.attachment.file@1`: a body, no selector). */
export function filesPayload(
  files: readonly AttachedFile[],
  output: Pick<PlanOutput, "made"> = {},
): { body: AttachmentFileBody; origin?: AnnotationOrigin } {
  const [first, ...rest] = files;
  if (!first) throw new MaskError("no file to attach");
  return { body: { files: [first, ...rest] }, ...originOf(output) };
}

/** The annotation payload of one imported shape. */
export function shapePayload(shape: ImportedShape, output: Pick<PlanOutput, "made"> = {}): unknown {
  return {
    body: { label: shape.label },
    selector: { space: "pixel", geometry: shape.geometry },
    ...originOf(output),
  };
}

/** Reads a plan file; the plan's folder is where its relative `root` is. */
export async function loadPlan(path: string): Promise<{ plan: ImportPlan; folder: string }> {
  const full = resolve(path);
  let text: string;
  try {
    text = await readFile(full, "utf8");
  } catch (error) {
    throw new ImportPlanError(`cannot read the plan ${full}: ${(error as Error).message}`);
  }
  return { plan: parseImportPlan(text), folder: dirname(full) };
}

export const newAnnotationId = uuidv7;
