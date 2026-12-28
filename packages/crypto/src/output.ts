import { sha256 } from "@noble/hashes/sha2.js";
import { ascii, concat, isUint, requireLength, u8, u32be } from "./bytes.ts";
import { authenticationFailed, invalidArgument, rejected } from "./errors.ts";
import { SEALED_KEY_BYTES } from "./hpke.ts";
import { SIGNATURE_BYTES, sign, verifySignature } from "./identity.ts";
import type { KeyMode } from "./keys.ts";
import type { LogState, ProcessorEntry } from "./log.ts";
import { uuidToBytes } from "./uuid.ts";

// Key modes by writer (specs/ygg1 §2.3) and processor output signatures (§6.2), YGG1 1.1; the
// version 2 message of YGG1 1.3 binds the statement the output was written under (§6.3).

/** The kinds of encrypted objects whose key mode a reader checks (§2.3). */
export type ObjectKind =
  | "patient"
  | "study"
  | "series"
  | "asset"
  | "folder"
  | "annotation"
  | "job-log"
  | "manifest-text"
  | "audit-reason"
  | "project-secret"
  | "project-text"
  | "export-parameters"
  | "bound-export-parameters"
  | "export-link";
export type Writer = "member" | "processor";

const WRITERS: Readonly<Record<ObjectKind, readonly Writer[]>> = {
  patient: ["member"],
  study: ["member"],
  // A processor's series is a derived series (YGG1 1.8): its metadata is sealed and signed.
  series: ["member", "processor"],
  asset: ["member", "processor"],
  folder: ["member"],
  annotation: ["member", "processor"],
  "job-log": ["processor"],
  "manifest-text": ["member"],
  "audit-reason": ["member"],
  "project-secret": ["member"],
  "project-text": ["member"],
  "export-parameters": ["member"],
  "bound-export-parameters": ["member"],
  "export-link": ["member"],
};
const MODE: Readonly<Record<Writer, KeyMode>> = { member: "derived", processor: "sealed" };

/**
 * Checks that an object's key mode is the one its writer uses (§2.3): members `derived`,
 * processors `sealed`, and only processors write job logs and only members write the other
 * member kinds. Anything else is `rejected`; above all, a `sealed` key on a member-written kind.
 */
export function checkKeyMode(kind: ObjectKind, writer: Writer, keyMode: KeyMode): void {
  const writers = Object.hasOwn(WRITERS, kind) ? WRITERS[kind] : undefined;
  if (!writers) throw invalidArgument("unknown object kind");
  if (writer !== "member" && writer !== "processor") throw invalidArgument("unknown writer");
  if (keyMode !== "derived" && keyMode !== "sealed") throw invalidArgument("unknown key mode");
  if (!writers.includes(writer)) throw rejected(`a ${writer} does not write ${kind} objects`);
  if (MODE[writer] !== keyMode)
    throw rejected(`a ${writer}'s ${kind} uses key mode ${MODE[writer]}`);
}

/** The types of objects a processor writes and signs (§6.2). */
export type OutputType = "asset" | "annotation-payload" | "job-log" | "entity-meta";
/** `entity-meta` since YGG1 1.8: the metadata of a derived series and of its assets. */
const OUTPUT_TYPES: readonly string[] = ["asset", "annotation-payload", "job-log", "entity-meta"];
const OUTPUT_LABEL = ascii("YGG1-OUT");

/** What a processor's output signature covers (§6.2). */
export interface Output {
  /** The project's log root (§14.1). */
  readonly root: Uint8Array;
  /** The processor's registration ID. */
  readonly processorId: string;
  readonly type: OutputType;
  readonly objectId: string;
  /** The annotation revision for `annotation-payload`, the metadata revision for `entity-meta`; 0 otherwise. */
  readonly revision?: number;
  /** The epoch the key is sealed to. */
  readonly epoch: number;
  /** The object key HPKE-sealed to the epoch key (80 bytes). */
  readonly sealedKey: Uint8Array;
  /** The container header (37 bytes) for an asset, the sealed small object otherwise. */
  readonly content: Uint8Array;
  /**
   * `H(statement)` of the job or export statement the output was written under (§6.3, YGG1 1.3):
   * the message is then version 2. Absent (or null) for a version 1 output, as processors wrote
   * them before 1.3.
   */
  readonly statementHash?: Uint8Array | null;
}

/** The signed message of an output (§6.2): version 2 with a statement hash, version 1 without. */
export function outputMessage(output: Output): Uint8Array<ArrayBuffer> {
  const { root, processorId, type, objectId, revision = 0, epoch, sealedKey, content } = output;
  const statementHash = output.statementHash ?? null;
  requireLength(root, 32, "log root");
  if (statementHash !== null) requireLength(statementHash, 32, "statement hash");
  if (!OUTPUT_TYPES.includes(type)) throw invalidArgument("bad output type");
  if (!isUint(revision, 0xffff_ffff)) throw invalidArgument("revision out of range");
  if (!isUint(epoch, 0xffff_ffff) || epoch < 1) throw invalidArgument("epoch out of range");
  requireLength(sealedKey, SEALED_KEY_BYTES, "sealed key");
  if (!(content instanceof Uint8Array)) throw invalidArgument("content must be bytes");
  return concat(
    OUTPUT_LABEL,
    u8(statementHash === null ? 1 : 2),
    root,
    uuidToBytes(processorId),
    ...(statementHash === null ? [] : [statementHash]),
    u8(type.length),
    ascii(type),
    uuidToBytes(objectId),
    u32be(revision),
    u32be(epoch),
    sealedKey,
    sha256(content),
  );
}

/** Signs an output with the processor's Ed25519 seed. */
export function signOutput(seed: Uint8Array, output: Output): Uint8Array {
  return sign(seed, outputMessage(output));
}

/** Checks an output's signature under an Ed25519 public key (`authentication-failed`). */
export function verifyOutputSignature(
  publicKey: Uint8Array,
  output: Output,
  signature: Uint8Array,
): void {
  const message = outputMessage(output);
  if (signature.length !== SIGNATURE_BYTES || !verifySignature(publicKey, message, signature)) {
    throw authenticationFailed("bad output signature");
  }
}

/**
 * Refuses an output a removed processor sealed to an epoch after its removal (§6.2, YGG1 1.3;
 * review finding R1-L2): `rejected`. Its earlier outputs pass.
 */
export function checkNotAfterRemoval(processor: ProcessorEntry, epoch: number): void {
  if (processor.active || processor.removedEpoch === undefined) return;
  if (epoch > processor.removedEpoch) {
    throw rejected(
      `an output of epoch ${epoch} by a processor removed at epoch ${processor.removedEpoch}`,
    );
  }
}

/**
 * Checks an output against a replayed log (§6.2): the root is the log's, the processor is one the
 * log registered (`rejected` otherwise) and, if it was removed, the output's epoch is not later
 * than its removal (`rejected`), and the signature verifies under its Ed25519 key.
 */
export function verifyOutput(
  state: LogState,
  output: Omit<Output, "root">,
  signature: Uint8Array,
): void {
  const processor = state.processors.get(output.processorId);
  if (!processor) throw rejected("the log registers no such processor");
  checkNotAfterRemoval(processor, output.epoch);
  verifyOutputSignature(processor.ed25519, { ...output, root: state.root }, signature);
}
