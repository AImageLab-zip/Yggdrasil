/**
 * `ygg check`: whether the project holds what it should. Each stored file is downloaded, decrypted
 * and hashed on this machine, and its SHA-256 compared with a list; the answers of a `ygg annotate
 * --answers` file are opened, their signatures verified, and compared with it. Nothing is changed.
 *
 * The list is JSON Lines, a line for each file: `patient` (the pseudonym) and `sha256` (of the
 * de-identified file, as it is stored), and `series` (its series' description), `sequence` and
 * `file` (a name to report it by) where known. `ygg upload --record` writes one as it uploads, and
 * `--record` here writes what was read back, which a later run of the check does not read again.
 */
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { chunkSpan, decryptChunk, HEADER_BYTES, parseAssetHeader } from "@yggdrasil/crypto";
import type { AttachmentFileBody, Manifest } from "@yggdrasil/specs";
import { TransferError, withRetry } from "@yggdrasil/upload/retry";
import { ATTACHMENT } from "./annotate.ts";
import {
  type Answer,
  annotationsOf,
  compareAnswers,
  each,
  type Held,
  placeOfAnswer,
} from "./answers.ts";
import { unwrap } from "./api.ts";
import type { Project, ProjectIndex, SeriesEntry } from "./project.ts";

/** Download URLs asked for at once: they live a few minutes. */
const URLS = 16;

export class ListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ListError";
  }
}

/** A line of a list of files. */
export interface FileRecord {
  readonly patient: string;
  readonly sha256: string;
  readonly series?: string;
  readonly sequence?: string;
  readonly file?: string;
  /** The stored asset's ID, in a list a check wrote. */
  readonly asset?: string;
}

/** Reads a list of files; its first bad line stops it. */
export async function readFileList(
  lines: AsyncIterable<string> | Iterable<string>,
): Promise<FileRecord[]> {
  const records: FileRecord[] = [];
  let number = 0;
  for await (const line of lines) {
    number++;
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new ListError(`line ${number} is not JSON`);
    }
    const { patient, sha256, series, sequence, file, asset } = record ?? {};
    const text = (value: unknown) => value === undefined || typeof value === "string";
    if (typeof patient !== "string" || !patient) throw new ListError(`line ${number}: no patient`);
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
      throw new ListError(`line ${number}: "sha256" is not a SHA-256 in hexadecimal`);
    }
    if (![series, sequence, file, asset].every(text)) {
      throw new ListError(`line ${number}: series, sequence and file are text`);
    }
    records.push({ ...(record as unknown as FileRecord), sha256: sha256.toLowerCase() });
  }
  return records;
}

/** Appends `record` to the list at `path`, which only this account may read. */
export function appendRecord(path: string, record: FileRecord): void {
  appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** The SHA-256 of an asset's plaintext, decrypted a chunk at a time as `container` streams in. */
export async function plaintextDigest(
  keyOf: (epoch: number) => Uint8Array,
  assetId: string,
  container: AsyncIterable<Uint8Array>,
): Promise<string> {
  const hash = createHash("sha256");
  let key: Uint8Array = new Uint8Array(0);
  let held = new Uint8Array(0);
  let header: Awaited<ReturnType<typeof parseAssetHeader>> | undefined;
  let index = 0;
  for await (const bytes of container) {
    const joined = new Uint8Array(held.length + bytes.length);
    joined.set(held);
    joined.set(bytes, held.length);
    held = joined;
    if (!header) {
      if (held.length < HEADER_BYTES) continue;
      header = await parseAssetHeader(held.subarray(0, HEADER_BYTES));
      held = held.subarray(HEADER_BYTES);
      if (header.keyMode !== "derived") throw new Error("not sealed by a member");
      key = keyOf(header.epoch);
    }
    while (index < header.chunkCount) {
      const { start, end } = chunkSpan(header, index);
      if (held.length < end - start) break;
      hash.update(decryptChunk(key, assetId, header, index, held.subarray(0, end - start)));
      held = held.subarray(end - start);
      index++;
    }
  }
  if (!header || index < header.chunkCount || held.length > 0) {
    throw new Error("the stored file has another length than it says");
  }
  return hash.digest("hex");
}

/** A file an import attached: its asset and its name. */
export interface AttachedAsset {
  readonly id: string;
  readonly name: string;
}

/** The files imports attached to the project's series (`ygg annotate`, `files` outputs). */
export async function attachedFiles(
  project: Pick<Project, "id" | "session" | "openAnnotation">,
  manifest: Manifest,
  signal?: AbortSignal,
): Promise<Map<string, AttachedAsset[]>> {
  const attached = new Map<string, AttachedAsset[]>();
  for (const { id: task } of manifest.tasks.filter(({ type }) => type === ATTACHMENT)) {
    for await (const row of annotationsOf(project, { task }, signal)) {
      if (!row.dataset || !row.seriesId) continue;
      const body = project.openAnnotation(row)?.body as AttachmentFileBody | undefined;
      const files = (body?.files ?? []).map(({ asset, name }) => ({ id: asset, name }));
      attached.set(row.seriesId, [...(attached.get(row.seriesId) ?? []), ...files]);
    }
  }
  return attached;
}

export interface FileCheck {
  /** Stored files whose SHA-256 the list has. */
  readonly same: number;
  /** What is wrong, one line each. */
  readonly problems: readonly string[];
  /** Patients of the project the list does not name: their files were not read. */
  readonly unlisted: number;
}

/**
 * Reads back every stored file of the patients `expected` names (of every patient without it) and
 * compares. `before` holds the records of an earlier check, whose files are not read again.
 */
export async function checkFiles(
  project: Pick<Project, "id" | "session" | "storedAssets" | "assetKey">,
  index: ProjectIndex,
  expected: readonly FileRecord[] | undefined,
  options: {
    readonly before?: readonly FileRecord[];
    /** Files imports attached to each series (`attachedFiles`), by series ID. */
    readonly attached?: ReadonlyMap<string, readonly AttachedAsset[]>;
    readonly onRead?: (record: FileRecord) => void;
    readonly signal?: AbortSignal;
  } = {},
): Promise<FileCheck> {
  const { signal, onRead } = options;
  const problems: string[] = [];
  const known = new Map((options.before ?? []).flatMap((r) => (r.asset ? [[r.asset, r]] : [])));
  const listed = expected && Map.groupBy(expected, ({ patient }) => patient);
  const wanted = [...index.patients.values()].filter(
    ({ meta }) => !listed || listed.has(meta.pseudonym),
  );
  if (listed) {
    for (const patient of listed.keys()) {
      if (!index.byPseudonym(patient)) problems.push(`${patient}: not in the project`);
    }
  }
  /** The names of attached files, by asset ID. */
  const attachments = new Map<string, string>();
  let same = 0;

  const read = async (
    patient: string,
    series: SeriesEntry,
    id: string,
    url: string,
  ): Promise<FileRecord> => {
    const sha256 = await withRetry(
      async () => {
        const response = await fetch(url, { ...(signal && { signal }) });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new TransferError(response.status, `HTTP ${response.status} from the storage`);
        }
        return plaintextDigest(
          (epoch) => project.assetKey(id, epoch),
          id,
          response.body as unknown as AsyncIterable<Uint8Array>,
        );
      },
      { ...(signal && { signal }) },
    );
    const { description, sequence } = series.meta;
    const record: FileRecord = {
      patient,
      ...(description !== undefined && { series: description }),
      ...(sequence !== undefined && { sequence }),
      ...(attachments.has(id) && { file: attachments.get(id) }),
      sha256,
      asset: id,
    };
    onRead?.(record);
    return record;
  };

  for (const patient of wanted) {
    const { pseudonym } = patient.meta;
    const stored: FileRecord[] = [];
    for (const series of index.studiesOf(patient.id).flatMap((study) => index.seriesOf(study.id))) {
      signal?.throwIfAborted();
      const sources = await withRetry(() => project.storedAssets(series.id), {
        ...(signal && { signal }),
      });
      // Files attached with an import go up byte for byte too; masks are written anew.
      const attached = options.attached?.get(series.id) ?? [];
      for (const { id, name } of attached) attachments.set(id, name);
      const assets = [...sources, ...attached];
      const name = [pseudonym, series.meta.description ?? series.meta.sequence]
        .filter(Boolean)
        .join(" / ");
      if (sources.length !== series.assetCount) {
        problems.push(`${name}: ${sources.length} of ${series.assetCount} files can be read`);
      }
      const unread = assets.filter(({ id }) => !known.has(id));
      for (const { id } of assets) {
        const before = known.get(id);
        if (before) stored.push(before);
      }
      for (let at = 0; at < unread.length; at += URLS) {
        const some = unread.slice(at, at + URLS);
        const { downloads } = await withRetry(
          async () =>
            unwrap(
              await project.session.api.POST("/v1/projects/{project_id}/assets/downloads", {
                params: { path: { project_id: project.id } },
                body: { ids: some.map(({ id }) => id) },
                ...(signal && { signal }),
              }),
            ),
          { ...(signal && { signal }) },
        );
        const urls = new Map(downloads.map(({ id, url }) => [id, url]));
        await each(some, async ({ id }) => {
          try {
            stored.push(await read(pseudonym, series, id, urls.get(id) ?? ""));
          } catch (error) {
            if (signal?.aborted) throw error;
            problems.push(
              `${name}: a stored file cannot be read back: ${(error as Error).message}`,
            );
          }
        });
      }
    }
    if (!listed) {
      same += stored.length;
      continue;
    }
    const lines = listed.get(pseudonym) ?? [];
    const matches = (line: FileRecord, file: FileRecord) =>
      line.sha256 === file.sha256 &&
      (line.series === undefined || line.series === file.series) &&
      (line.sequence === undefined || line.sequence === file.sequence);
    for (const line of lines) {
      if (stored.some((file) => matches(line, file))) continue;
      const what = line.file ?? line.series ?? line.sequence ?? line.sha256;
      problems.push(`${pseudonym}: ${what} is not stored as listed`);
    }
    for (const file of stored) {
      if (lines.some((line) => matches(line, file))) same++;
      // An attachment is no upload: a list of uploads need not name it.
      else if (!attachments.has(file.asset ?? "")) {
        const what = file.series ?? file.sequence ?? "a file";
        problems.push(`${pseudonym}: ${what} is stored but not as listed (${file.sha256})`);
      }
    }
  }
  return { same, problems, unlisted: index.patients.size - wanted.length };
}

export interface AnswerCheck {
  readonly same: number;
  readonly problems: readonly string[];
}

/** Compares the answers of a file with what their datasets hold in the project, both ways. */
export function checkAnswers(
  answers: readonly Answer[],
  held: ReadonlyMap<string, readonly Held[]>,
): AnswerCheck {
  const { missing, already, differing } = compareAnswers(answers, held);
  const named = ({ line, task, dataset }: Answer) => `line ${line} (${task.id}, ${dataset})`;
  const problems = [
    ...missing.map((answer) => `${named(answer)}: not in the project`),
    ...differing.map((answer) => `${named(answer)}: another answer or origin is in the project`),
  ];
  const listed = new Set(answers.map((answer) => `${placeOfAnswer(answer)}|${answer.content}`));
  for (const [place, entries] of held) {
    const [task, , ...dataset] = place.split("|");
    for (const { id, content, signed } of entries) {
      const what = `annotation ${id} (${task}, ${dataset.join("|")})`;
      if (content === undefined) problems.push(`${what}: cannot be opened`);
      else if (!signed) problems.push(`${what}: its importer's signature does not verify`);
      else if (!listed.has(`${place}|${content}`)) {
        problems.push(`${what}: not in the file`);
      }
    }
  }
  return { same: already.length, problems };
}
