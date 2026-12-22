/**
 * Interactive sessions (`specs/processor/api-v1.md` §6): a job of an interactive processor
 * that the member keeps open while they work. The page creates the job (`createJob` with
 * `session`: the series' keys granted, the parameters sealed, the statement signed), opens the
 * session's WebSocket and exchanges messages with the processor, each sealed and opened in the
 * crypto worker under the session key (YGG1 1.5 §4.4), which derives from the job's parameters'
 * key. The server relays them and cannot read them.
 *
 * Messages are numbered from 0 on each side and opened in the order received: one that does not
 * open (dropped, repeated, reordered, another job's) ends the session. The member sends nothing
 * before the processor's `ready`. Closing the socket ends the session; the server then cancels a
 * session the processor never reached, and the processor completes one it did.
 */
import type { QueryClient } from "@tanstack/react-query";
import { keyWorker } from "../crypto/keys.ts";
import type { SessionRef } from "../crypto/service.ts";
import { createJob, type Processor, processorsQuery } from "./api.ts";
import type { JobTarget } from "./inputs.ts";

/** One message: a JSON header with a `type`, and a body of bytes (`api-v1.md` §6.3). */
export interface SessionMessage {
  readonly header: { readonly type: string } & Readonly<Record<string, unknown>>;
  readonly body: Uint8Array;
}

/** The largest sealed message the server relays. */
export const MAX_MESSAGE_BYTES = 1 << 20;

/** `u32be(len(header)) ‖ header ‖ body`. */
export function encodeMessage(message: SessionMessage): Uint8Array<ArrayBuffer> {
  const header = new TextEncoder().encode(JSON.stringify(message.header));
  const out = new Uint8Array(4 + header.length + message.body.length);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  out.set(message.body, 4 + header.length);
  return out;
}

export function decodeMessage(data: Uint8Array): SessionMessage {
  if (data.length < 4) throw new Error("a message holds its header's length");
  const length = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0);
  if (4 + length > data.length) throw new Error("the header is longer than the message");
  const header: unknown = JSON.parse(new TextDecoder().decode(data.subarray(4, 4 + length)));
  if (
    typeof header !== "object" ||
    header === null ||
    Array.isArray(header) ||
    typeof (header as { type?: unknown }).type !== "string"
  ) {
    throw new Error("the header is an object with a string type");
  }
  return {
    header: header as SessionMessage["header"],
    body: data.slice(4 + length),
  };
}

/** A slice's mask from its run lengths (the `mask` body): one byte per pixel, 1 inside. */
export function decodeMask(body: Uint8Array, width: number, height: number): Uint8Array {
  return decodeRuns(body, width * height);
}

/**
 * `total` bytes from `u32be` run lengths alternating background and object, from background
 * (the bodies of `mask`, `volume` and a stroke's `add`): 1 inside.
 */
export function decodeRuns(body: Uint8Array, total: number): Uint8Array<ArrayBuffer> {
  if (body.length % 4 !== 0) throw new Error("run lengths are 4 bytes each");
  const out = new Uint8Array(total);
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let at = 0;
  let inside = false;
  for (let offset = 0; offset < body.length; offset += 4) {
    const count = view.getUint32(offset);
    if (at + count > total) throw new Error("the runs cover more than the mask");
    if (inside) out.fill(1, at, at + count);
    at += count;
    inside = !inside;
  }
  if (at !== total) throw new Error("the runs do not cover the mask");
  return out;
}

/** The inverse of `decodeRuns`: non-zero bytes are inside. */
export function encodeRuns(mask: Uint8Array): Uint8Array<ArrayBuffer> {
  const runs: number[] = [];
  let inside = false;
  let run = 0;
  for (const value of mask) {
    if ((value !== 0) === inside) {
      run++;
    } else {
      runs.push(run);
      inside = !inside;
      run = 1;
    }
  }
  runs.push(run);
  const out = new Uint8Array(runs.length * 4);
  const view = new DataView(out.buffer);
  for (const [n, count] of runs.entries()) view.setUint32(n * 4, count);
  return out;
}

/** Where the session stands, as the server and the processor said. */
export type SessionStatus =
  | { readonly kind: "starting" }
  /** The job is queued: no processor took it yet. */
  | { readonly kind: "waiting" }
  /** Queued while the processor serves other sessions, `ahead` more waiting before this one. */
  | { readonly kind: "busy"; readonly ahead: number }
  /** The processor connected and opens the inputs. */
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | { readonly kind: "ended"; readonly reason: string };

export interface SessionListener {
  status(status: SessionStatus): void;
  /** A message of the processor's, opened. */
  message(message: SessionMessage): void;
}

function socketUrl(projectId: string, jobId: string): string {
  const { protocol, host } = globalThis.location;
  const scheme = protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${host}/v1/projects/${projectId}/jobs/${jobId}/session`;
}

/** One interactive session, from the job's creation to its end. */
export class InteractiveSession {
  private socket: WebSocket | null = null;
  private ref: SessionRef | null = null;
  private sent = 0;
  private received = 0;
  /** Frames are opened one at a time, in the order received. */
  private queue: Promise<void> = Promise.resolve();
  private ended = false;
  status: SessionStatus = { kind: "starting" };

  constructor(
    private readonly queryClient: QueryClient,
    readonly projectId: string,
    readonly processor: Processor,
    readonly target: JobTarget,
    private readonly listener: SessionListener,
  ) {}

  get jobId(): string | undefined {
    return this.ref?.jobId;
  }

  /** Creates the job and connects; failures end the session with their message. */
  async start(parameters: Readonly<Record<string, unknown>>): Promise<void> {
    // When the processor was last heard of, as of now and not as of when the page opened: it tells
    // one that is starting from one that is off.
    const { queryKey } = processorsQuery(this.projectId);
    void this.queryClient.invalidateQueries({ queryKey, exact: true });
    try {
      const created = await createJob(
        this.queryClient,
        this.projectId,
        this.processor,
        [this.target],
        parameters,
        undefined,
        { session: true },
      );
      if (this.ended) return;
      this.ref = {
        jobId: created.job.id,
        parametersId: created.parameters.id,
        epoch: created.parameters.epoch,
      };
      this.connect(created.job.id);
    } catch (error) {
      this.end(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private connect(jobId: string): void {
    const socket = new WebSocket(socketUrl(this.projectId, jobId));
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      const { data } = event;
      if (typeof data === "string") {
        this.onEvent(data);
        return;
      }
      const sealed = new Uint8Array(data);
      this.queue = this.queue.then(() => this.onFrame(sealed));
    };
    socket.onclose = (event) => this.end(event.reason || "closed");
  }

  private onEvent(text: string): void {
    let event: { event?: unknown; reason?: unknown; ahead?: unknown };
    try {
      event = JSON.parse(text) as typeof event;
    } catch {
      return;
    }
    if (event.event === "waiting") this.setStatus({ kind: "waiting" });
    else if (event.event === "busy")
      this.setStatus({ kind: "busy", ahead: typeof event.ahead === "number" ? event.ahead : 0 });
    else if (event.event === "connected" && this.status.kind !== "ready") {
      this.setStatus({ kind: "loading" });
    } else if (event.event === "ended") {
      this.end(typeof event.reason === "string" ? event.reason : "ended");
    }
  }

  private async onFrame(sealed: Uint8Array): Promise<void> {
    const ref = this.ref;
    if (!ref || this.ended) return;
    let message: SessionMessage;
    try {
      const plaintext = await keyWorker().openSessionMessage(
        this.projectId,
        ref,
        this.received,
        sealed,
      );
      this.received++;
      message = decodeMessage(plaintext);
    } catch {
      // A message that does not open ends the session (YGG1 1.5 §4.4).
      this.end("not-authentic");
      return;
    }
    if (message.header.type === "ready") this.setStatus({ kind: "ready" });
    this.listener.message(message);
  }

  /** Sends a message once the processor is ready; false when it is not (or the session ended). */
  async send(message: SessionMessage): Promise<boolean> {
    const ref = this.ref;
    const socket = this.socket;
    if (!ref || !socket || this.status.kind !== "ready" || this.ended) return false;
    const seq = this.sent++;
    const sealed = await keyWorker().sealSessionMessage(
      this.projectId,
      ref,
      seq,
      encodeMessage(message),
    );
    if (sealed.length > MAX_MESSAGE_BYTES || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(sealed as Uint8Array<ArrayBuffer>);
    return true;
  }

  /** Ends the session: closes the socket, which ends it for the processor too. */
  close(reason = "member-left"): void {
    this.end(reason);
  }

  private end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    const socket = this.socket;
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000);
    if (this.ref) void keyWorker().endSession(this.projectId, this.ref.jobId);
    this.setStatus({ kind: "ended", reason });
  }

  private setStatus(status: SessionStatus): void {
    if (this.status.kind === "ended") return;
    this.status = status;
    this.listener.status(status);
  }
}
