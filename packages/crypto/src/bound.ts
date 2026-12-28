import { sha256 } from "@noble/hashes/sha2.js";
import { ascii, concat, isUint, requireLength, u8, u32be } from "./bytes.ts";
import { authenticationFailed, invalidArgument, malformed, rejected } from "./errors.ts";
import { KEY_BYTES } from "./keys.ts";
import { SMALL_NONCE_BYTES, SMALL_OVERHEAD } from "./small.ts";
import { lib } from "./sodium.ts";
import { uuidToBytes } from "./uuid.ts";

// Context-bound small objects, version 2 (specs/ygg1 §4.1, YGG1 1.1; job and export parameters
// bound to their job and export since YGG1 1.2; process log batches since YGG1 1.9; folders
// since YGG1 1.18).

export const BOUND_OBJECT_VERSION = 2;

export type EntityKind = "patient" | "study" | "series" | "asset";
export type TargetKind = EntityKind | "annotation";
/** The small-object types whose layout is version 2 (§4.1); readers reject version 1 for them. */
export type ProjectTextType =
  | "manifest-text"
  | "audit-reason"
  | "project-secret"
  | "project-text"
  | "export-parameters"
  | "export-link";
export type BoundType =
  | "entity-meta"
  | "annotation-payload"
  | "job-log"
  | "bound-job-parameters"
  | "bound-export-parameters"
  | "session-message"
  | "annotation-log"
  | ProjectTextType;

/** Who sent a session message (§4.4, YGG1 1.5): the member's client or the processor. */
export type SessionSender = "member" | "processor";

/** What a context-bound small object is bound to, besides its ID and revision (§4.1). */
export type BoundContext =
  | {
      readonly type: "entity-meta";
      readonly projectId: string;
      readonly kind: EntityKind | "folder";
      /**
       * The patient of a study, the study of a series, the series of an asset; null for a patient
       * and a folder.
       */
      readonly parentId: string | null;
    }
  | {
      readonly type: "annotation-payload";
      readonly projectId: string;
      readonly targetKind: TargetKind;
      readonly targetId: string;
      /** The revision's task ref, `<task id>@<manifest version>`. */
      readonly task: string;
    }
  | {
      /** A job's log line or failure details; since 1.2 also its parameters (§4.2). */
      readonly type: "job-log" | "bound-job-parameters";
      readonly projectId: string;
      readonly jobId: string;
    }
  | {
      /** An export's parameters (1.2): bound to the export and its destination. */
      readonly type: "bound-export-parameters";
      readonly projectId: string;
      readonly exportId: string;
      /** Where the archive goes: `host` or `worker` (specs/export/api-v1.md). */
      readonly destination: string;
    }
  | {
      /**
       * A message of an interactive session (1.5, §4.4): bound to its job, its sender and its
       * place in that sender's sequence.
       */
      readonly type: "session-message";
      readonly projectId: string;
      readonly jobId: string;
      readonly sender: SessionSender;
      /** 0 for the sender's first message, one more for each later one. */
      readonly seq: number;
    }
  | {
      /**
       * A batch of a member's process log (1.9): bound to its annotation session and its place
       * in the session's batches.
       */
      readonly type: "annotation-log";
      readonly projectId: string;
      readonly sessionId: string;
      /** 0 for the session's first batch, one more for each later one. */
      readonly seq: number;
    }
  | { readonly type: ProjectTextType; readonly projectId: string };

export interface BoundRef {
  readonly context: BoundContext;
  readonly objectId: string;
  /** The row's metadata revision for `entity-meta`, the annotation revision for payloads; else 0. */
  readonly revision?: number;
}

export const BOUND_TYPES: readonly BoundType[] = [
  "entity-meta",
  "annotation-payload",
  "job-log",
  "manifest-text",
  "audit-reason",
  "project-secret",
  "project-text",
  "export-parameters",
  "export-link",
  "bound-job-parameters",
  "bound-export-parameters",
  "session-message",
  "annotation-log",
];
const PROJECT_TEXT: readonly string[] = [
  "manifest-text",
  "audit-reason",
  "project-secret",
  "project-text",
  "export-parameters",
  "export-link",
];
const ENTITY_KINDS: readonly string[] = ["patient", "study", "series", "asset", "folder"];
const TARGET_KINDS: readonly string[] = ["patient", "study", "series", "asset", "annotation"];
const TASK_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[1-9][0-9]{0,9}$/;
const MAX_U32 = 0xffff_ffff;
const DESTINATION = /^[a-z0-9-]{1,32}$/;
const SENDERS: readonly string[] = ["member", "processor"];

function label(text: string): Uint8Array {
  return concat(u8(text.length), ascii(text));
}

/** The canonical encoding of a context (§4.1); its SHA-256 goes into the AAD. */
export function encodeBoundContext(context: BoundContext): Uint8Array<ArrayBuffer> {
  const project = uuidToBytes(context.projectId);
  switch (context.type) {
    case "entity-meta": {
      if (!ENTITY_KINDS.includes(context.kind)) throw invalidArgument("bad entity kind");
      const isTop = context.kind === "patient" || context.kind === "folder";
      if (isTop !== (context.parentId === null)) {
        throw invalidArgument("a patient and a folder have no parent; every other row has one");
      }
      const parent = context.parentId === null ? new Uint8Array() : uuidToBytes(context.parentId);
      return concat(project, label(context.kind), parent);
    }
    case "annotation-payload": {
      if (!TARGET_KINDS.includes(context.targetKind)) throw invalidArgument("bad target kind");
      const task = context.task;
      if (typeof task !== "string" || !TASK_REF.test(task)) throw invalidArgument("bad task ref");
      if (Number(task.slice(task.indexOf("@") + 1)) > MAX_U32) {
        throw invalidArgument("bad task ref");
      }
      return concat(project, label(context.targetKind), uuidToBytes(context.targetId), label(task));
    }
    case "job-log":
    case "bound-job-parameters":
      return concat(project, uuidToBytes(context.jobId));
    case "bound-export-parameters": {
      const { destination } = context;
      if (typeof destination !== "string" || !DESTINATION.test(destination)) {
        throw invalidArgument("bad export destination");
      }
      return concat(project, uuidToBytes(context.exportId), label(destination));
    }
    case "session-message": {
      if (!SENDERS.includes(context.sender)) throw invalidArgument("bad session sender");
      if (!isUint(context.seq, MAX_U32)) throw invalidArgument("session seq out of range");
      return concat(project, uuidToBytes(context.jobId), label(context.sender), u32be(context.seq));
    }
    case "annotation-log": {
      if (!isUint(context.seq, MAX_U32)) throw invalidArgument("log seq out of range");
      return concat(project, uuidToBytes(context.sessionId), u32be(context.seq));
    }
    default:
      if (!PROJECT_TEXT.includes(context.type)) throw invalidArgument("not a context-bound type");
      return project;
  }
}

/** The AAD of a version 2 small object (§4.1). */
export function boundAad(ref: BoundRef): Uint8Array<ArrayBuffer> {
  const { context, objectId, revision = 0 } = ref;
  if (!isUint(revision, MAX_U32)) throw invalidArgument("revision out of range");
  const contextHash = sha256(encodeBoundContext(context));
  return concat(
    ascii("YGG1"),
    u8(BOUND_OBJECT_VERSION),
    label(context.type),
    uuidToBytes(objectId),
    u32be(revision),
    contextHash,
  );
}

/** `sealBoundObject` with a caller-chosen nonce. For test vectors only: never reuse a nonce. */
export function sealBoundObjectWithNonce(
  key: Uint8Array,
  plaintext: Uint8Array,
  ref: BoundRef,
  nonce: Uint8Array,
): Uint8Array {
  requireLength(key, KEY_BYTES, "key");
  requireLength(nonce, SMALL_NONCE_BYTES, "nonce");
  const aad = boundAad(ref);
  const sealed = lib().crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, null, nonce, key);
  return concat(u8(BOUND_OBJECT_VERSION), nonce, sealed);
}

/** Seals a context-bound small object (version 2). */
export function sealBoundObject(key: Uint8Array, plaintext: Uint8Array, ref: BoundRef): Uint8Array {
  return sealBoundObjectWithNonce(key, plaintext, ref, lib().randombytes_buf(SMALL_NONCE_BYTES));
}

export interface OpenBoundOptions {
  /**
   * The highest revision this reader has verified for the object: a lower one is a rollback
   * (`rejected`), checked after authentication.
   */
  readonly minRevision?: number;
}

/**
 * Opens a context-bound small object. Version 1 is `malformed` for these types; any other
 * context, ID or revision than the writer's is `authentication-failed`.
 */
export function openBoundObject(
  key: Uint8Array,
  sealed: Uint8Array,
  ref: BoundRef,
  options: OpenBoundOptions = {},
): Uint8Array {
  requireLength(key, KEY_BYTES, "key");
  const aad = boundAad(ref);
  const { minRevision } = options;
  if (minRevision !== undefined && !isUint(minRevision, MAX_U32)) {
    throw invalidArgument("minimum revision out of range");
  }
  if (sealed.length < SMALL_OVERHEAD) throw malformed("small object too short");
  if (sealed[0] !== BOUND_OBJECT_VERSION) {
    throw malformed(`small-object version ${sealed[0]} where version 2 is required`);
  }
  let plaintext: Uint8Array;
  try {
    plaintext = lib().crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      sealed.subarray(1 + SMALL_NONCE_BYTES),
      aad,
      sealed.subarray(1, 1 + SMALL_NONCE_BYTES),
      key,
    );
  } catch {
    throw authenticationFailed("small object failed authentication");
  }
  if (minRevision !== undefined && (ref.revision ?? 0) < minRevision) {
    throw rejected(`revision ${ref.revision ?? 0} is older than ${minRevision}`);
  }
  return plaintext;
}
