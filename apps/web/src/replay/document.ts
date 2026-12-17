/**
 * Agent replays (`ygg.agent-replay@1`, `specs/replay/agent-v1.md`): the step-by-step record of
 * one AI agent run on one series (what it said, every view it looked at, every prompt it gave the
 * segmentation model, the mask after each prompt, each commit), stored as the gzip of a JSON
 * document in an attachment (`ygg.attachment.file@1`) of the series, media type
 * `application/vnd.yggdrasil.agent-replay+gzip`.
 *
 * The document is checked against its schema (`urn:ygg:schema:replay:agent:1`, the generated
 * validator), then against the rules the schema cannot state (agent-v1 §7), and the masks' bits
 * are decoded when they are first drawn.
 */
import {
  type AgentReplay,
  type AgentReplayMask,
  type AgentReplayPosition,
  type AgentReplayStep,
  validate,
} from "@yggdrasil/specs";

export const REPLAY_FORMAT = "ygg.agent-replay@1";
export const REPLAY_MEDIA_TYPE = "application/vnd.yggdrasil.agent-replay+gzip";
const SCHEMA = "urn:ygg:schema:replay:agent:1";

export type ReplayDocument = AgentReplay;
export type ReplayStep = AgentReplayStep;
export type ReplayMask = AgentReplayMask;
/** A position in the agent's array `(a0, a1, a2)`. */
export type ReplayPoint = AgentReplayPosition | readonly [number, number, number];

/** Why a document was refused: where, and what, for the reader and for tests. */
export class ReplayFormatError extends Error {
  override readonly name = "ReplayFormatError";
}

/** The most voxels a grid may hold (a video's frames or a large CT). */
const MAX_VOXELS = 2 ** 33;

function fail(where: string, what: string): never {
  throw new ReplayFormatError(`${where}: ${what}`);
}

/** How many bytes `base64` decodes to, without decoding it (the schema checked the alphabet). */
function base64Length(base64: string, where: string): number {
  if (base64.length % 4 !== 0) fail(where, "not base64");
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

/** A mask's box lies in the grid, `lo < hi`, and its bits have the box's length (rule 3). */
function checkMask(mask: ReplayMask, where: string, shape: readonly number[]): void {
  if (mask.bbox === null) {
    if (mask.voxels !== 0 || mask.bits !== "") fail(where, "voxels without a box");
    return;
  }
  let count = 1;
  for (const [axis, [lo, hi]] of mask.bbox.entries()) {
    if (hi <= lo || hi > (shape[axis] ?? 0)) fail(`${where}/bbox`, "outside the grid");
    count *= hi - lo;
  }
  if (mask.voxels > count) fail(where, "more voxels than the box");
  if (base64Length(mask.bits, `${where}/bits`) !== Math.ceil(count / 8)) {
    fail(`${where}/bits`, "length does not match the box");
  }
}

/**
 * Checks a parsed JSON value and returns the replay it holds; throws `ReplayFormatError` when it
 * does not validate against the schema, or breaks a rule of agent-v1 §7: an object index out of
 * range or `new-object` steps out of order, a time that goes back or a `duration` that is not the
 * last step's time, a mask whose box or bits do not add up, an `id` that is not its object's. (A
 * mask's `voxels` is not counted against its bits: it is only shown.)
 */
export function parseReplay(value: unknown): ReplayDocument {
  const result = validate(SCHEMA, value);
  if (!result.ok) {
    // The deepest error names the field: a step's `oneOf` also lists every other kind's.
    const [deepest] = [...result.errors].sort(
      (x, y) => y.instancePath.length - x.instancePath.length,
    );
    fail(deepest?.instancePath || "document", deepest?.message ?? "not an agent replay");
  }
  const doc = result.value as ReplayDocument;
  const { shape } = doc.grid;
  if (shape[0] * shape[1] * shape[2] > MAX_VOXELS) fail("/grid/shape", "too large");
  let last = 0;
  let started = 0;
  for (const [n, step] of doc.steps.entries()) {
    const where = `/steps/${n}`;
    if (step.t < last) fail(`${where}/t`, "goes back");
    last = step.t;
    if ("object" in step) {
      const object = doc.objects[step.object];
      if (!object) fail(`${where}/object`, "no such object");
      // The k-th new-object starts object k (rule 1).
      if (step.kind === "new-object") {
        if (step.object !== started) fail(`${where}/object`, "not the next object");
        started++;
      }
      // A commit, edit or delete names its object's id (rule 4).
      if ("id" in step && step.id !== object.id) fail(`${where}/id`, "not its object's");
    }
    if ("mask" in step && step.mask) checkMask(step.mask, `${where}/mask`, shape);
  }
  if (Math.abs(doc.duration - last) > 1e-3) fail("/duration", "not the last step's t");
  return doc;
}

/** Decodes standard base64 (checked by `parseReplay`) into bytes. */
function fromBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let n = 0; n < binary.length; n++) bytes[n] = binary.charCodeAt(n);
  return bytes;
}

const decoded = new WeakMap<ReplayMask, Uint8Array<ArrayBuffer>>();

/**
 * The packed bits of a mask's box, decoded once and kept while the mask is (scrubbing back and
 * forth draws the same masks again).
 */
export function maskBits(mask: ReplayMask): Uint8Array<ArrayBuffer> {
  let bytes = decoded.get(mask);
  if (!bytes) {
    bytes = fromBase64(mask.bits);
    decoded.set(mask, bytes);
  }
  return bytes;
}

/** Packs a box's voxels (non-zero inside) as a mask's `bits`: for fixtures and tests. */
export function packBits(voxels: ArrayLike<number>): string {
  const bytes = new Uint8Array(Math.ceil(voxels.length / 8));
  for (let n = 0; n < voxels.length; n++) {
    if (voxels[n]) bytes[n >> 3] = (bytes[n >> 3] ?? 0) | (0x80 >> (n & 7));
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
