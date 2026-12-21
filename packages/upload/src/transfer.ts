/**
 * The upload client (architecture §8): slot → PUT or parts → complete, for any encrypted asset.
 * The web app (its upload orchestrator, labelmap saving, attachments and example images) and the
 * `ygg` command line both use it, each through its own API client (`TransferApi`).
 *
 * Sources produce container bytes on demand (`read`), so a transfer holds one part at a time
 * and a retry produces the same bytes again. Transient failures are retried with backoff;
 * expired URLs and objects the server refused are asked for again under the same asset ID, so
 * an interrupted upload resumes without duplicates.
 */
import { isApiFailure, TransferError, withRetry } from "./retry.ts";

/** A slot request (`AssetIn`): the asset's ID and container size, with whatever else it carries. */
export interface SlotRequest {
  readonly id: string;
  readonly size: number;
}

/** Where the server says to send a container (`ygg_api.data.assets.Slot`'s `upload`). */
export type SlotUpload =
  | {
      readonly method: "put";
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
    }
  | {
      readonly method: "multipart";
      readonly partSize: number;
      readonly parts: readonly { readonly number: number; readonly url: string }[];
    };

/** The two API calls of an upload, made by the caller's client; failures are its `ApiError`s. */
export interface TransferApi<S extends SlotRequest> {
  /** `POST …/assets`: slots for the requests, or a 422 naming those already uploaded. */
  slots(
    requests: readonly S[],
    signal?: AbortSignal,
  ): Promise<readonly { readonly id: string; readonly upload: SlotUpload }[]>;
  /** `POST …/assets/{id}/complete`. */
  complete(id: string, signal?: AbortSignal): Promise<unknown>;
}

/** One asset to upload. */
export interface UploadSource<S extends SlotRequest = SlotRequest> {
  /** The slot request: ID, series, container size and SHA-256, chunk size and `enc_meta`. */
  readonly slot: S;
  /** Container bytes `[start, end)`; the same bytes on every call. */
  read(start: number, end: number): Promise<Uint8Array<ArrayBuffer>>;
  /** Called once the asset is complete on the server: `read` is not called again. */
  release?(): void;
}

export interface UploadOptions {
  readonly signal?: AbortSignal;
  /** PUTs (whole objects or parts) in flight at once. */
  readonly concurrency?: number;
  /** Container bytes of an asset stored so far, after each PUT. */
  readonly onProgress?: (id: string, sent: number) => void;
  /** An asset is complete on the server (or was already). */
  readonly onComplete?: (id: string) => void;
  /**
   * Parts already stored, by asset ID. Filled in as parts land; pass the same map to a later
   * call to skip them after an interruption.
   */
  readonly parts?: Map<string, Set<number>>;
}

const MAX_BATCH = 1000;
/** Rounds of re-uploading an asset whose stored object the server refused at completion. */
const MAX_ROUNDS = 3;

/**
 * Bounds the number of operations running at once; the rest wait their turn, an `urgent` one
 * (something a person waits on) ahead of the others.
 */
export class Limit {
  private running = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly size: number) {}

  async run<T>(operation: () => Promise<T>, urgent = false): Promise<T> {
    if (this.running >= this.size) {
      await new Promise<void>((go) => (urgent ? this.queue.unshift(go) : this.queue.push(go)));
    }
    this.running++;
    try {
      return await operation();
    } finally {
      this.running--;
      this.queue.shift()?.();
    }
  }
}

/** The asset IDs a 422 refused as already complete (a completion whose answer was lost). */
function alreadyUploaded(error: unknown, batch: readonly UploadSource<SlotRequest>[]): Set<string> {
  const ids = new Set<string>();
  if (!isApiFailure(error) || error.status !== 422) return ids;
  for (const problem of error.errors ?? []) {
    const match = /^\/body\/assets\/(\d+)\/id$/.exec(problem.pointer);
    const source = match ? batch[Number(match[1])] : undefined;
    if (problem.code === "already-uploaded" && source) ids.add(source.slot.id);
  }
  return ids;
}

/**
 * Asks for slots, in batches. Returns the upload of each source still pending; sources the
 * server already holds complete are left out.
 */
async function requestSlots<S extends SlotRequest>(
  api: TransferApi<S>,
  sources: readonly UploadSource<S>[],
  signal?: AbortSignal,
): Promise<Map<string, SlotUpload>> {
  const uploads = new Map<string, SlotUpload>();
  for (let start = 0; start < sources.length; start += MAX_BATCH) {
    let batch = sources.slice(start, start + MAX_BATCH);
    while (batch.length > 0) {
      try {
        const requests = batch.map((source) => source.slot);
        const slots = await withRetry(() => api.slots(requests, signal), { signal });
        for (const slot of slots) uploads.set(slot.id, slot.upload);
        break;
      } catch (error) {
        const done = alreadyUploaded(error, batch);
        if (done.size === 0) throw error;
        batch = batch.filter((source) => !done.has(source.slot.id));
      }
    }
  }
  return uploads;
}

/**
 * A part sends no headers: its URL signs only its length, and some storage (Ceph RGW) refuses a
 * part that carries an unsigned `Content-Type`. The object keeps the type its multipart upload
 * was created with. A single PUT sends its slot's `headers`, which its URL signs.
 */
const NO_HEADERS: Readonly<Record<string, string>> = {};

/** Where to PUT a range, and the headers its URL signs. */
interface Target {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

async function put(target: Target, body: Uint8Array<ArrayBuffer>, signal?: AbortSignal) {
  const { url, headers } = target;
  const response = await fetch(url, { method: "PUT", body, headers: { ...headers }, signal });
  // Read the (empty or short) answer to its end: a body left unread is cancelled, which browsers
  // log as an aborted request although the object was stored, and Deno reports as a leak.
  await response.arrayBuffer().catch(() => undefined);
  if (!response.ok) {
    throw new TransferError(response.status, `storage answered ${response.status}`);
  }
}

/**
 * Completes an asset; `false` when the server refused the stored object (and dropped it) or
 * found parts missing, unless this was the `last` try, which throws instead.
 */
async function complete<S extends SlotRequest>(
  api: TransferApi<S>,
  id: string,
  last: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await withRetry(() => api.complete(id, signal), { signal });
    return true;
  } catch (error) {
    const redo =
      isApiFailure(error) &&
      (error.slug === "size-mismatch" ||
        error.slug === "checksum-mismatch" ||
        error.slug === "upload-incomplete");
    if (redo && !last) return false;
    throw error;
  }
}

/** Where to PUT; `renew` asks for fresh URLs. Undefined when the asset is complete. */
type UrlOf = (renew: boolean) => Promise<Target | undefined>;

/**
 * Uploads `sources` and completes each. Resolves once every asset is complete on the server;
 * rejects with the first failure that retries could not overcome (an API error such as
 * `quota-exceeded` or `stale-epoch`, a `TransferError`, or the signal's abort).
 */
export async function transferAssets<S extends SlotRequest>(
  api: TransferApi<S>,
  sources: readonly UploadSource<S>[],
  { signal, concurrency = 4, onProgress, onComplete, parts = new Map() }: UploadOptions = {},
): Promise<void> {
  const limit = new Limit(concurrency);
  const byId = new Map(sources.map((source) => [source.slot.id, source]));

  /** PUTs one range of a source; a 403 (an expired URL) gets fresh URLs once per attempt. */
  function send(source: UploadSource<S>, urlOf: UrlOf, start: number, end: number) {
    return limit.run(() =>
      withRetry(
        async () => {
          const body = await source.read(start, end);
          for (const renew of [false, true]) {
            const target = await urlOf(renew);
            if (target === undefined) return false;
            try {
              await put(target, body, signal);
              return true;
            } catch (error) {
              if (renew || !(error instanceof TransferError && error.status === 403)) throw error;
            }
          }
          return false;
        },
        { signal },
      ),
    );
  }

  async function transfer(source: UploadSource<S>, first: SlotUpload): Promise<void> {
    const { id, size } = source.slot;
    let upload: SlotUpload | undefined = first;
    const urlOf =
      (pick: (upload: SlotUpload) => Target | undefined): UrlOf =>
      async (renew) => {
        if (renew) upload = (await requestSlots(api, [source], signal)).get(id);
        return upload ? pick(upload) : undefined;
      };

    if (first.method === "put") {
      await send(
        source,
        urlOf((u) => (u.method === "put" ? { url: u.url, headers: u.headers } : undefined)),
        0,
        size,
      );
      onProgress?.(id, size);
      return;
    }
    const done = parts.get(id) ?? new Set<number>();
    parts.set(id, done);
    const { partSize } = first;
    const bytesOf = (number: number) => Math.min(partSize, size - (number - 1) * partSize);
    let sent = 0;
    for (const number of done) sent += bytesOf(number);
    if (sent > 0) onProgress?.(id, sent);
    await Promise.all(
      first.parts
        .filter((part) => !done.has(part.number))
        .map(async ({ number }) => {
          const start = (number - 1) * partSize;
          const pick = (u: SlotUpload): Target | undefined => {
            const url =
              u.method === "multipart" ? u.parts.find((p) => p.number === number)?.url : undefined;
            return url === undefined ? undefined : { url, headers: NO_HEADERS };
          };
          if (!(await send(source, urlOf(pick), start, start + bytesOf(number)))) return;
          done.add(number);
          sent += bytesOf(number);
          onProgress?.(id, sent);
        }),
    );
  }

  let pending = [...sources];
  for (let round = 1; pending.length > 0; round++) {
    const uploads = await requestSlots(api, pending, signal);
    for (const source of pending) {
      if (uploads.has(source.slot.id)) continue;
      onProgress?.(source.slot.id, source.slot.size);
      source.release?.();
      onComplete?.(source.slot.id);
    }
    const refused: UploadSource<S>[] = [];
    await Promise.all(
      [...uploads].map(async ([id, upload]) => {
        const source = byId.get(id);
        if (!source) return;
        await transfer(source, upload);
        const completed = await complete(api, id, round >= MAX_ROUNDS, signal);
        // Refused: the server dropped the object, or a new multipart upload lost earlier parts.
        parts.delete(id);
        if (completed) {
          source.release?.();
          onComplete?.(id);
        } else refused.push(source);
      }),
    );
    pending = refused;
  }
}
