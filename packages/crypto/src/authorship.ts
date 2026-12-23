import { sha256 } from "@noble/hashes/sha2.js";
import { type BoundContext, encodeBoundContext } from "./bound.ts";
import { ascii, concat, equalBytes, isUint, requireLength, u8, u16be, u32be } from "./bytes.ts";
import { authenticationFailed, invalidArgument, rejected } from "./errors.ts";
import { SIGNATURE_BYTES, sign, verifySignature } from "./identity.ts";
import { adminKeys, type LogState } from "./log.ts";
import { uuidToBytes } from "./uuid.ts";

// Annotation signatures (specs/ygg1 §6.5, YGG1 1.7): the member who writes an annotation
// revision signs it with their identity's Ed25519 key, so that readers can tell who wrote it
// whatever the server's plaintext columns say.

const DOMAIN = ascii("YGG1-ANNOT");
const VERSION = 1;
const LABEL = /^[a-z0-9-]{1,32}$/;
const MAX_DERIVED = 0xffff;

/** The annotation-payload context (§4.1) a revision's payload is bound to. */
export type AnnotationContext = Omit<
  Extract<BoundContext, { readonly type: "annotation-payload" }>,
  "type"
>;

/** What an annotation signature covers (§6.5). */
export interface AnnotationSignature {
  /** The project's log root (§14.1), as the signer replayed it. */
  readonly root: Uint8Array;
  /** The signing member's user ID. */
  readonly signer: string;
  /**
   * The annotation's author: the reader whose opinion it is, or the admin who created a
   * consensus. The signer for a revision they wrote; for a revision a manifest edit migrated,
   * the author the migrating admin kept.
   */
  readonly author: string;
  readonly annotationId: string;
  /** The revision, from 1. */
  readonly revision: number;
  /** The epoch the payload's key is derived for. */
  readonly epoch: number;
  /** The project, target and task ref the payload is bound to. */
  readonly context: AnnotationContext;
  /** A consensus's rule (`majority-vote`, …), or null for a reader's annotation. */
  readonly consensus: string | null;
  /** The annotations the revision was derived from, in any order; distinct. */
  readonly derivedFrom: readonly string[];
  /** The exact sealed `annotation-payload` small object. */
  readonly payload: Uint8Array;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** The signed message of an annotation revision (§6.5). */
export function annotationMessage(a: AnnotationSignature): Uint8Array<ArrayBuffer> {
  requireLength(a.root, 32, "log root");
  if (!isUint(a.revision, 0xffff_ffff) || a.revision < 1) {
    throw invalidArgument("revision out of range");
  }
  if (!isUint(a.epoch, 0xffff_ffff) || a.epoch < 1) throw invalidArgument("epoch out of range");
  const consensus = a.consensus ?? "";
  if (a.consensus !== null && (typeof consensus !== "string" || !LABEL.test(consensus))) {
    throw invalidArgument("bad consensus rule");
  }
  if (!(a.payload instanceof Uint8Array)) throw invalidArgument("payload must be bytes");
  const derived = a.derivedFrom.map(uuidToBytes).sort(compareBytes);
  for (let i = 1; i < derived.length; i++) {
    if (equalBytes(derived[i - 1] ?? new Uint8Array(), derived[i] ?? new Uint8Array())) {
      throw invalidArgument("an annotation is named twice in derivedFrom");
    }
  }
  if (derived.length > MAX_DERIVED) throw invalidArgument("too many derivedFrom");
  const context = encodeBoundContext({ type: "annotation-payload", ...a.context });
  return concat(
    DOMAIN,
    u8(VERSION),
    a.root,
    uuidToBytes(a.signer),
    uuidToBytes(a.author),
    uuidToBytes(a.annotationId),
    u32be(a.revision),
    u32be(a.epoch),
    sha256(context),
    u8(consensus.length),
    ascii(consensus),
    u16be(derived.length),
    ...derived,
    sha256(a.payload),
  );
}

/** Signs an annotation revision with the member's identity Ed25519 seed. */
export function signAnnotation(seed: Uint8Array, a: AnnotationSignature): Uint8Array {
  return sign(seed, annotationMessage(a));
}

/** Which of the signer's keys verified an annotation signature. */
export interface AnnotationSigner {
  /** True under the signer's current key; false under a key the log retired (§14.1). */
  readonly current: boolean;
  /**
   * Whether that key was an admin's (YGG1 1.15): it is now, or it was at the payload's epoch and
   * the task's manifest version, or later. A migration needs an admin (§6.5).
   */
  readonly admin: boolean;
}

/**
 * Verifies an annotation signature against a replayed log (§6.5): the message is rebuilt with the
 * log's root; the signer's keys are their current key, if they are a member, and the keys the log
 * retired at an epoch at or after the payload's (`rejected` when there is none); the signature
 * must verify under one of them (`authentication-failed`).
 */
export function verifyAnnotation(
  state: LogState,
  a: Omit<AnnotationSignature, "root">,
  signature: Uint8Array,
): AnnotationSigner {
  const message = annotationMessage({ ...a, root: state.root });
  const member = state.members.get(a.signer);
  const keys: { ed25519: Uint8Array; current: boolean }[] = [];
  if (member) keys.push({ ed25519: member.ed25519, current: true });
  for (const retired of state.retiredKeys.get(a.signer) ?? []) {
    if (retired.untilEpoch >= a.epoch) keys.push({ ed25519: retired.ed25519, current: false });
  }
  if (keys.length === 0) {
    throw rejected("the log bound no key to the signer for the payload's epoch");
  }
  if (signature.length === SIGNATURE_BYTES) {
    for (const key of keys) {
      if (!verifySignature(key.ed25519, message, signature)) continue;
      const version = Number(a.context.task.slice(a.context.task.lastIndexOf("@") + 1));
      const admins = adminKeys(
        state,
        a.signer,
        (former) => former.untilEpoch >= a.epoch && former.untilManifest >= version,
      );
      return {
        current: key.current,
        admin: admins.some((admin) => equalBytes(admin, key.ed25519)),
      };
    }
  }
  throw authenticationFailed("bad annotation signature");
}
