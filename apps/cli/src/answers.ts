/**
 * Ready answers (`ygg annotate --answers`, `specs/annotation/imported-answer-v1.md`): a JSON Lines
 * file of answers to any task but masks and files, each with the item it is of, its dataset and
 * where it was made (`origin`). Every line is checked before anything is sent: against its schema,
 * against the project (exactly one item), and against its task's type as the web app checks a
 * reader's answer (`validatePayload` with the same annotation-type plugins).
 *
 * The project itself says what an earlier run stored: the datasets' annotations are read back and
 * decrypted, so a run resumes from any machine, sends no answer twice and overwrites none.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { classificationTypes } from "@yggdrasil/annotation-classification";
import { geometryTypes } from "@yggdrasil/annotation-geometry";
import { referenceTypes } from "@yggdrasil/annotation-references";
import { temporalTypes } from "@yggdrasil/annotation-temporal";
import { valueTypes } from "@yggdrasil/annotation-values";
import { type AnnotationTypePlugin, PluginRegistry, validatePayload } from "@yggdrasil/plugin-api";
import {
  type AnnotationPayload,
  type AssetMeta,
  type ImportedAnswer,
  type Manifest,
  type Task,
  validate,
} from "@yggdrasil/specs";
import { isAbort, withRetry } from "@yggdrasil/upload/retry";
import { ATTACHMENT, LABELMAP, newAnnotationId, originProblem } from "./annotate.ts";
import { ApiError, type Schemas, unwrap } from "./api.ts";
import type { Project, ProjectIndex } from "./project.ts";

const ANSWER = "urn:ygg:schema:annotation:imported-answer:1";
/** Requests under way at once. */
const PARALLEL = 4;
/** An import stops after this many answers the server refused: the rest would fare no better. */
const MAX_FAILED = 20;

const types = new PluginRegistry();
for (const type of [
  ...classificationTypes,
  ...valueTypes,
  ...geometryTypes,
  ...referenceTypes,
  ...temporalTypes,
]) {
  types.registerAnnotationType(type);
}

/** Where shapes lie on each built-in modality (its descriptor's `coordinateSpaces`). */
export const SPACES: Readonly<Record<string, readonly string[]>> = {
  "ygg.volume@1": ["voxel", "patient-LPS"],
  "ygg.image2d@1": ["pixel"],
  "ygg.ultrasound@1": ["pixel"],
  "ygg.video@1": ["pixel"],
  "ygg.slide@1": ["slide"],
  "ygg.mesh@1": ["mesh"],
};

type Target = {
  readonly kind: "patient" | "study" | "series" | "asset";
  readonly id: string;
};

/** One annotation to import: an answer, or one part of a `MultiPolygon`. */
export interface Answer {
  readonly line: number;
  readonly task: Task;
  readonly target: Target;
  readonly dataset: string;
  /** The payload's JSON text (kept as text: 88,000 outlines as objects would fill the memory). */
  readonly payload: string;
  /** What tells answers apart: a digest of the body and selector. */
  readonly content: string;
  readonly origin: string;
}

export interface AnswerProject {
  readonly manifest: Manifest;
  readonly index: Pick<ProjectIndex, "patients" | "studies" | "series">;
  /** A series' stored source assets with their metadata. */
  assetsOf(seriesId: string): Promise<readonly { readonly id: string; readonly meta: AssetMeta }[]>;
}

export interface ReadAnswers {
  readonly answers: readonly Answer[];
  /** What is wrong, by line; nothing is imported while there is any. */
  readonly problems: readonly string[];
  /** Lines holding an answer. */
  readonly lines: number;
}

/** `value` as JSON text with every object's keys in order: equal values, equal text. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, inner: unknown) =>
    typeof inner === "object" && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );
}

const digest = (text: string) => createHash("sha256").update(text).digest("base64");

/** What `payload` answers, and where it says it comes from. */
export function contentOf(payload: AnnotationPayload): { content: string; origin: string } {
  const { origin, ...answer } = payload;
  return { content: digest(canonical(answer)), origin: origin ? digest(canonical(origin)) : "" };
}

/** Whether a dataset may answer the task any number of times on an item (shapes). */
export const isGeometry = (task: Pick<Task, "type">) => task.type.startsWith("ygg.geometry.");

/** The place a dataset's answers of a task on an item share. */
export const placeOf = (answer: {
  readonly task: string;
  readonly target: string;
  readonly dataset: string;
}) => `${answer.task}|${answer.target}|${answer.dataset}`;

export const placeOfAnswer = ({ task, target, dataset }: Answer) =>
  placeOf({ task: task.id, target: target.id, dataset });

/** Runs `work` on each of `items`, `PARALLEL` at a time, until done or one throws. */
export async function each<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let stopped = false;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
      while (!stopped && next < items.length) {
        const item = items[next++] as T;
        try {
          await work(item);
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    }),
  );
}

const LEVEL_FIELDS: Readonly<Record<Task["level"], readonly string[]>> = {
  patient: [],
  study: ["study", "timepoint"],
  series: ["study", "timepoint", "series", "sequence"],
  asset: ["study", "timepoint", "series", "sequence"],
  region: [],
};

/** The study or series a line names, by the rules of the format (exactly one is left). */
function locate(
  answer: ImportedAnswer,
  task: Task,
  find: Finder,
): { target: Target; seriesId?: string; plugin?: string } | string {
  const taken = LEVEL_FIELDS[task.level];
  for (const field of ["study", "timepoint", "series", "sequence"] as const) {
    if (answer[field] !== undefined && !taken.includes(field)) {
      return `task ${task.id} is answered on the ${task.level}: leave ${field} out`;
    }
  }
  const patients = find.patients.get(answer.patient) ?? [];
  const [patient] = patients;
  if (!patient) return `no patient ${answer.patient}`;
  if (patients.length > 1) return `${patients.length} patients are named ${answer.patient}`;
  if (task.level === "patient") return { target: { kind: "patient", id: patient.id } };
  const studies = (find.studies.get(patient.id) ?? []).filter(({ meta }) => {
    return (
      (answer.study === undefined || meta.description === answer.study) &&
      (answer.timepoint === undefined || meta.timepoint === answer.timepoint)
    );
  });
  const one = (found: number, what: string) =>
    found === 0
      ? `${answer.patient} has no such ${what}`
      : `${found} ${what} of ${answer.patient} match`;
  if (task.level === "study") {
    const [study] = studies;
    return study && studies.length === 1
      ? { target: { kind: "study", id: study.id } }
      : one(studies.length, studies.length === 0 ? "study" : "studies");
  }
  const series = studies
    .flatMap(({ id }) => find.series.get(id) ?? [])
    .filter(
      ({ modality, meta }) =>
        (!task.modality || modality === task.modality) &&
        (answer.series === undefined || meta.description === answer.series) &&
        (answer.sequence === undefined || meta.sequence === answer.sequence),
    );
  const [found] = series;
  if (!found || series.length !== 1) return one(series.length, "series");
  return { target: { kind: "series", id: found.id }, seriesId: found.id, plugin: found.plugin };
}

type StudyRow = AnswerProject["index"]["studies"] extends ReadonlyMap<string, infer S> ? S : never;
type SeriesRow = AnswerProject["index"]["series"] extends ReadonlyMap<string, infer S> ? S : never;

/** The project's rows by what lines name them by. */
interface Finder {
  readonly patients: ReadonlyMap<string, readonly { readonly id: string }[]>;
  readonly studies: ReadonlyMap<string, readonly StudyRow[]>;
  readonly series: ReadonlyMap<string, readonly SeriesRow[]>;
}

function finderOf(index: AnswerProject["index"]): Finder {
  return {
    patients: Map.groupBy(index.patients.values(), ({ meta }) => meta.pseudonym),
    studies: Map.groupBy(index.studies.values(), ({ patientId }) => patientId),
    series: Map.groupBy(index.series.values(), ({ studyId }) => studyId),
  };
}

/** The payloads an answer makes: one, or one for each polygon of a `MultiPolygon`. */
function payloadsOf({ body, selector, origin }: ImportedAnswer): AnnotationPayload[] {
  const rest = origin ? { origin } : {};
  if (selector?.geometry?.type !== "MultiPolygon") {
    return [{ body, ...(selector && { selector }), ...rest } as AnnotationPayload];
  }
  return selector.geometry.coordinates.map(
    (coordinates) =>
      ({
        body,
        selector: { ...selector, geometry: { type: "Polygon", coordinates } },
        ...rest,
      }) as AnnotationPayload,
  );
}

/** Reads and checks the answers of `lines`, each against the project and its task's type. */
export async function readAnswers(
  lines: AsyncIterable<string> | Iterable<string>,
  project: AnswerProject,
): Promise<ReadAnswers> {
  const problems: string[] = [];
  const tasks = new Map(project.manifest.tasks.map((task) => [task.id, task]));
  const find = finderOf(project.index);
  const refusedTasks = new Map<string, string | undefined>();
  const found: { answer: Answer; seriesId?: string; frames: readonly number[] }[] = [];
  let number = 0;
  let count = 0;

  /** Why no answer of `task` can be imported, whatever it says. */
  const taskProblem = (id: string): string | undefined => {
    if (refusedTasks.has(id)) return refusedTasks.get(id);
    const task = tasks.get(id);
    const type = task && types.annotationType(task.type);
    const problem = !task
      ? `the project has no task ${id}`
      : task.type === LABELMAP || task.type === ATTACHMENT
        ? `task ${id}: masks and files are imported with --plan`
        : !type
          ? `task ${id}: answers of ${task.type} are not imported`
          : task.level === "region"
            ? `task ${id}: answers on shapes and masks are not imported`
            : !type.config.validate(task.config ?? {}).ok
              ? `task ${id}: its settings are not valid; publish the project's settings again`
              : undefined;
    refusedTasks.set(id, problem);
    return problem;
  };

  const check = (text: string): string | undefined => {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch (error) {
      return `not JSON: ${(error as Error).message}`;
    }
    const checked = validate(ANSWER, document);
    if (!checked.ok) {
      // The last error is the outermost: "matches no selector", not each selector's own.
      const error = checked.errors.at(-1);
      const extra = (error?.params as { additionalProperty?: string } | undefined)
        ?.additionalProperty;
      return `${error?.instancePath || "the answer"} ${error?.message ?? "is not valid"}${
        extra === undefined ? "" : ` (${extra})`
      }`;
    }
    const answer = checked.value;
    const refused = taskProblem(answer.task);
    if (refused) return refused;
    const unnamed = originProblem(answer.origin);
    if (unnamed) return `/origin: ${unnamed}`;
    const task = tasks.get(answer.task) as Task;
    const type = types.annotationType(task.type) as AnnotationTypePlugin;
    const place = locate(answer, task, find);
    if (typeof place === "string") return place;
    const { selector } = answer;
    if (selector && !isGeometry(task)) return `task ${task.id}: only shapes have a selector`;
    if (selector && !(SPACES[place.plugin ?? ""] ?? []).includes(selector.space)) {
      return `/selector/space: shapes of this series are not in ${selector.space} coordinates`;
    }
    if ((type.assets?.(answer.body as never) ?? []).length > 0) {
      return "/body: files an answer names are not imported";
    }
    for (const payload of payloadsOf(answer)) {
      const result = validatePayload(type, payload, task.config);
      if (!result.ok) {
        const [problem] = result.problems;
        return `${problem?.pointer || "the answer"}: ${problem?.detail ?? problem?.code}`;
      }
      found.push({
        answer: {
          line: number,
          task,
          target: place.target,
          dataset: answer.dataset.trim(),
          payload: JSON.stringify(payload),
          ...contentOf(payload),
        },
        ...(task.level === "asset" && { seriesId: place.seriesId }),
        frames: framesOf(payload),
      });
    }
    return undefined;
  };

  for await (const line of lines) {
    number++;
    const text = number === 1 ? line.replace(/^﻿/, "") : line;
    if (!text.trim()) continue;
    count++;
    const problem = check(text);
    if (problem) problems.push(`line ${number}: ${problem}`);
  }

  // Image-level answers: the one image of their series.
  const images = new Map<string, { id: string; meta: AssetMeta } | string>();
  await each([...new Set(found.flatMap(({ seriesId }) => seriesId ?? []))], async (id) => {
    const assets = await project.assetsOf(id);
    images.set(
      id,
      assets.length === 1 && assets[0]
        ? assets[0]
        : `answers on images need a series of one image; this one has ${assets.length}`,
    );
  });
  const answers: Answer[] = [];
  const places = new Map<string, Map<string, number>>();
  for (const { answer, seriesId, frames } of found) {
    let placed = answer;
    if (seriesId !== undefined) {
      const image = images.get(seriesId);
      if (image === undefined || typeof image === "string") {
        problems.push(`line ${answer.line}: ${image}`);
        continue;
      }
      const last = image.meta.video?.frames;
      const past = last === undefined ? undefined : frames.find((frame) => frame >= last);
      if (last !== undefined && past !== undefined) {
        problems.push(`line ${answer.line}: frame ${past} is past the video's last (${last - 1})`);
        continue;
      }
      placed = { ...answer, target: { kind: "asset", id: image.id } };
    }
    const place = placeOfAnswer(placed);
    const here = places.get(place) ?? new Map<string, number>();
    places.set(place, here);
    const before = isGeometry(placed.task) ? here.get(placed.content) : [...here.values()][0];
    if (before !== undefined) {
      problems.push(
        isGeometry(placed.task)
          ? `line ${placed.line}: the same shape as line ${before}`
          : `line ${placed.line}: ${placed.dataset} already answers ${placed.task.id} there on line ${before}`,
      );
      continue;
    }
    here.set(placed.content, placed.line);
    answers.push(placed);
  }
  return { answers, problems, lines: count };
}

/** The video frames a payload names: its shape's, or its marks'. */
function framesOf({ body, selector }: AnnotationPayload): number[] {
  const frames: unknown[] = [(selector as { frame?: number } | undefined)?.frame];
  for (const list of ["intervals", "tags", "markers"]) {
    for (const mark of (body[list] as Record<string, unknown>[] | undefined) ?? []) {
      // An interval's `end` is its last frame, and comes after its `start`.
      frames.push(list === "intervals" ? mark.end : mark.frame);
    }
  }
  return frames.filter((frame) => typeof frame === "number");
}

/**
 * The lines of a file, one at a time. The file is opened when the first is asked for: a line that
 * readline reads before anyone listens is lost, and its reader waits for ever.
 */
export async function* linesOf(path: string): AsyncGenerator<string> {
  yield* createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity });
}

/** An annotation a dataset already has in the project. */
export interface Held {
  readonly id: string;
  /** Undefined when it could not be opened. */
  readonly content: string | undefined;
  readonly origin: string;
  /** Whether the importing member's signature verifies against the project's log. */
  readonly signed: boolean;
}

/** The live annotations of the project a list query returns, page after page. */
export async function* annotationsOf(
  project: Pick<Project, "id" | "session">,
  query: { readonly task?: string; readonly dataset?: string },
  signal?: AbortSignal,
): AsyncGenerator<Schemas["AnnotationOut"]> {
  let cursor: string | undefined;
  do {
    const page: Schemas["AnnotationPage"] = await withRetry(
      async () =>
        unwrap(
          await project.session.api.GET("/v1/projects/{project_id}/annotations", {
            params: {
              path: { project_id: project.id },
              query: { ...query, limit: 1000, ...(cursor ? { cursor } : {}) },
            },
            ...(signal && { signal }),
          }),
        ),
      { ...(signal && { signal }) },
    );
    for (const row of page.items) if (!row.deletedAt) yield row;
    cursor = page.next ?? undefined;
  } while (cursor);
}

/** The live annotations of `datasets` in the project, opened, by their place (`placeOf`). */
export async function heldAnswers(
  project: Pick<Project, "id" | "session" | "openAnnotation" | "signatureVerifies">,
  datasets: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Map<string, Held[]>> {
  const held = new Map<string, Held[]>();
  for (const dataset of datasets) {
    for await (const row of annotationsOf(project, { dataset }, signal)) {
      // A server from before the filter answers with every annotation.
      if (row.dataset !== dataset) continue;
      const place = placeOf({
        task: row.task.slice(0, row.task.lastIndexOf("@")),
        target: row.target.id,
        dataset,
      });
      const payload = project.openAnnotation(row);
      const entry: Held = {
        id: row.id,
        ...(payload ? contentOf(payload) : { content: undefined, origin: "" }),
        signed: project.signatureVerifies(row),
      };
      const here = held.get(place);
      if (here) here.push(entry);
      else held.set(place, [entry]);
    }
  }
  return held;
}

export interface Compared {
  /** Not in the project yet. */
  readonly missing: readonly Answer[];
  /** In the project as they are. */
  readonly already: readonly Answer[];
  /** Answers the dataset holds there with another content or origin (or that do not open). */
  readonly differing: readonly Answer[];
}

/** Which answers the project holds. */
export function compareAnswers(
  answers: readonly Answer[],
  held: ReadonlyMap<string, readonly Held[]>,
): Compared {
  const missing: Answer[] = [];
  const already: Answer[] = [];
  const differing: Answer[] = [];
  for (const answer of answers) {
    const here = held.get(placeOfAnswer(answer)) ?? [];
    const same = here.find(({ content }) => content === answer.content);
    if (same) (same.origin === answer.origin ? already : differing).push(answer);
    // Another shape of the dataset's there says nothing about this one, unless it does not open.
    else if (here.some(({ content }) => !isGeometry(answer.task) || content === undefined)) {
      differing.push(answer);
    } else missing.push(answer);
  }
  return { missing, already, differing };
}

/** How many annotations each task takes from each dataset, as lines to print. */
export function countLines(answers: readonly Answer[]): string[] {
  const counts = new Map<string, number>();
  for (const { task, dataset } of answers) {
    const key = JSON.stringify([task.id, dataset]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const rows = [...counts].map(([key, count]) => {
    const [task, dataset] = JSON.parse(key) as [string, string];
    return { task, dataset, count: String(count) };
  });
  const width = (of: (row: (typeof rows)[number]) => string) =>
    Math.max(0, ...rows.map((row) => of(row).length));
  const [task, count] = [width((row) => row.task), width((row) => row.count)];
  return rows.map(
    (row) => `  ${row.count.padStart(count)}  ${row.task.padEnd(task)}  ${row.dataset}`,
  );
}

export interface SendEvents {
  sent?(done: number): void;
  failed?(answer: Answer, error: unknown): void;
}

/**
 * Creates the annotations of `answers`, each sealed and signed as the importing member's and named
 * by its dataset. Stops after `MAX_FAILED` failures, or when `signal` aborts.
 */
export async function sendAnswers(
  answers: readonly Answer[],
  options: {
    readonly project: Project;
    readonly manifestVersion: number;
    readonly signal?: AbortSignal;
  },
  events: SendEvents = {},
): Promise<{ sent: number; failed: number; stopped: boolean }> {
  const { project, manifestVersion, signal } = options;
  let sent = 0;
  let failed = 0;
  /** The keys being read again, once for all the requests a rotation refused. */
  let refreshing: Promise<void> | undefined;

  async function send(answer: Answer): Promise<void> {
    const id = newAnnotationId();
    const task = `${answer.task.id}@${manifestVersion}`;
    const attempt = () => {
      // Sealed once: a retry whose first answer was lost sends the same bytes, and gets it.
      const epoch = project.epoch;
      const payload = project.sealAnnotation(id, answer.target, task, JSON.parse(answer.payload));
      const create = async () =>
        unwrap(
          await project.session.api.POST("/v1/projects/{project_id}/annotations", {
            params: { path: { project_id: project.id } },
            body: {
              id,
              task,
              type: answer.task.type,
              target: answer.target,
              status: "submitted",
              payload,
              dataset: answer.dataset,
              reading: 1,
            },
            ...(signal && { signal }),
          }),
        );
      return { epoch, created: withRetry(create, { ...(signal && { signal }) }) };
    };
    const { epoch, created } = attempt();
    try {
      await created;
    } catch (error) {
      if (!(error instanceof ApiError && error.slug === "stale-epoch")) throw error;
      // The project's key rotated: read the keys again and seal once more.
      if (project.epoch === epoch) {
        refreshing ??= project.refreshKeys().finally(() => {
          refreshing = undefined;
        });
        await refreshing;
      }
      await attempt().created;
    }
  }

  await each(answers, async (answer) => {
    if (failed >= MAX_FAILED) return;
    signal?.throwIfAborted();
    try {
      await send(answer);
      sent++;
      events.sent?.(sent);
    } catch (error) {
      if (isAbort(error) || signal?.aborted) throw error;
      failed++;
      events.failed?.(answer, error);
    }
  });
  return { sent, failed, stopped: failed >= MAX_FAILED };
}
