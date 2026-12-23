/**
 * The crypto worker's functions. Everything secret — the identity private keys, the bundle key,
 * PRF outputs, device keys, the ephemeral keys of device approvals — stays in this closure;
 * callers get public keys, bundles (which are ciphertext), and the commitments, nonces and codes
 * of device approvals (specs/ygg1 §11.6).
 *
 * Bundles go in and out as `StoredBundle`s: the server's `/v1/me/keys` shape with bytes. The
 * page fetches and stores them; slot changes take the latest bundle and return the next one.
 * Key operations are added (open wraps, derive keys, decrypt) here, behind
 * `requireUnlocked`.
 *
 * Projects (specs/ygg1 §12, §14): the page hands over the project's log, and the service replays
 * it against the trust store (`trust.ts`): the root is pinned on first contact, and a changed
 * root, a fork or a rollback stops the project until the member resets its trust after comparing
 * a safety code with an admin (`resetTrust`). The key changes replayed are kept with their
 * signers (`keyHistory`). Epoch keys opened from the caller's wrap stay here; the page gets
 * operations on small objects, never a key.
 *
 * Admins (§13, §14.3): records are signed on the verified head and replayed before they leave,
 * so the page can only submit what the log accepts. Setting a project up starts its log (the
 * creator's `genesis` record) and creates epoch 1; drafts made before that are kept encrypted
 * under the draft-store key (§10.2, `drafts.ts`). The worker also owns the wrap policy: a
 * member key is wrapped without asking only for a pending invitation whose keys this client has
 * never seen; every other key needs the admin's confirmation of the safety code.
 *
 * Data (`data.ts`): rows' `enc_meta` and asset chunks the page fetched are decrypted here, and the
 * page's decrypted index is kept sealed under the device key on trusted devices (§10.3).
 * Annotation drafts are kept on the device under each annotation's object key (§10.4,
 * `annotationDrafts.ts`); sealed process log batches wait on the device until the server has
 * them (`logBatches.ts`).
 */
import {
  APPROVAL_NONCE_BYTES,
  addSlot,
  adminSet,
  approvalCode,
  approvalCommitment,
  type BoundContext,
  type BoundRef,
  checkApprovalCommitment,
  checkNotAfterRemoval,
  createKeyBundle,
  createProjectEpoch,
  decodeJobStatement,
  decodeRecord,
  deriveObjectKey,
  draftStoreKey,
  type EpochKey,
  type EpochWrap,
  entriesDigest,
  epochSecret,
  generateIdentity,
  grantsDigest,
  type Identity,
  type IdentityPublicKeys,
  type KeyBundle,
  type KeySlot,
  type LogRecord,
  type LogState,
  type OpenBoundOptions,
  openApproval,
  openBoundObject,
  openBundle,
  openEpochChain,
  openKey,
  openSessionMessage,
  openSmallObject,
  openUnderDeviceKey,
  type ProcessorAccess,
  parametersHash,
  passwordSalt,
  projectSafetyCode,
  publicKeyOf,
  type RecordBody,
  recordHash,
  replayLog,
  rotateEpoch,
  type SignedRecordBytes,
  type SignedStatement,
  type SlotKind,
  type SlotSecret,
  type SnapshotEntry,
  type StatementTarget,
  type StoredKeys,
  sealApproval,
  sealBoundObject,
  sealSessionMessage,
  sealUnderDeviceKey,
  serverIsAdmin,
  sessionKey,
  signAnnotation,
  signBundleUpdate,
  signExportStatement,
  signJobStatement,
  signRecord,
  signSnapshotStatement,
  statementParameters,
  stretchPassword,
  type TargetKind,
  trustStoreKey,
  unlockBundle,
  uuidv7,
  verifyAnnotation,
  verifyJobStatement,
  verifySnapshotStatement,
  wrapEpochKeyFor,
  wrapEpochKeyForProcessor,
  Ygg1Error,
} from "@yggdrasil/crypto";
import { RpcError, transfer } from "@yggdrasil/plugin-api/rpc";
import { ProjectIndex } from "../data/projectIndex.ts";
import { annotationDrafts, type OpenedDraft } from "./annotationDrafts.ts";
import {
  type AssetSeal,
  assetHeader,
  decryptChunks,
  type EncryptedPayload,
  type EncryptedRow,
  encryptChunks,
  errorCode,
  fromBase64,
  type ObjectKeyRef,
  type OpenedPayload,
  type OpenedRow,
  openPayloads,
  openRows,
  outputVerifier,
  type RowKind,
  type SealedAsset,
  sealAsset,
  type VerifyOutput,
  verifyAsset,
} from "./data.ts";
import { deleteDeviceKey, generateDeviceKey, getDeviceKey, putDeviceKey } from "./deviceKeys.ts";
import { type DraftKind, type DraftStore, draftStore } from "./drafts.ts";
import {
  addIndexDelta,
  cachedProjectIds,
  deleteIndexEntries,
  getIndexParts,
  putIndexSnapshot,
} from "./indexCache.ts";
import { emailKey, historyCurrent, keyChanges, keysSeenIn, pendingRotation } from "./keyChanges.ts";
import { labelmapDrafts, type OpenedLabelmapDraft } from "./labelmapDrafts.ts";
import { type KeptLogBatch, logBatches } from "./logBatches.ts";
import {
  type Grant,
  type GrantedParameters,
  grantKeys,
  type LogJob,
  type OpenedLogEntry,
  type OpenedParameters,
  openLogEntries,
  openParameters,
  type SealedLogEntry,
  type StoredParameters,
  sealParameters,
} from "./processors.ts";
import {
  type KeyChange,
  type LogAlert,
  type PinAlert,
  type ProjectTrust,
  type TrustReset,
  type TrustStore,
  trustStore,
  UNREADABLE,
} from "./trust.ts";

export type { OpenedDraft } from "./annotationDrafts.ts";
export type {
  EncryptedPayload,
  EncryptedRow,
  ObjectKeyRef,
  OpenedRow,
  RowKind,
  SealedAsset,
} from "./data.ts";
export type { DraftKind } from "./drafts.ts";
export type { OpenedLabelmapDraft } from "./labelmapDrafts.ts";
export type { KeptLogBatch } from "./logBatches.ts";
export type {
  Grant,
  GrantedParameters,
  LogJob,
  OpenedLogEntry,
  OpenedParameters,
  SealedLogEntry,
  StoredParameters,
} from "./processors.ts";
export type { KeyChange, LogAlert, TrustReset } from "./trust.ts";

/** An interactive session: its job, and the parameters its key derives from. */
export interface SessionRef {
  readonly jobId: string;
  readonly parametersId: string;
  readonly epoch: number;
}

export interface BundleSlot {
  readonly kind: SlotKind;
  readonly id: string;
  readonly wrapped: Uint8Array;
  /** Raw WebAuthn credential ID of a `passkey-prf` slot. */
  readonly credentialId?: Uint8Array;
  /** Plaintext browser and system a `device` slot was made on; display only, never signed. */
  readonly label?: string;
}

/** An account's public identity and key bundle, as `/v1/me/keys` stores it. */
export interface StoredBundle {
  readonly userId: string;
  /** When the server stored this bundle (`updatedAt`), for the next change's `previous`. */
  readonly updatedAt?: string;
  readonly x25519: Uint8Array;
  readonly ed25519: Uint8Array;
  /** The identity secret sealed under the bundle key. */
  readonly sealed: Uint8Array;
  readonly slots: readonly BundleSlot[];
}

export type KeyStatus =
  | { readonly unlocked: false }
  | {
      readonly unlocked: true;
      readonly userId: string;
      readonly x25519: Uint8Array;
      readonly ed25519: Uint8Array;
    };

/** A record of a project's log as `GET …/log` returns it, with bytes. */
export interface LogEntryBytes extends SignedRecordBytes {
  readonly seq: number;
  /** When the server says it logged the record (not signed): shown with key changes. */
  readonly loggedAt?: string;
}

/** A project's key changes and this browser's trust resets (`keyHistory`). */
export interface KeyHistory {
  readonly changes: readonly KeyChange[];
  readonly resets: readonly TrustReset[];
}

/** What the page may know about a project's verified log. */
export type LogStatus =
  | { readonly alert: LogAlert }
  | {
      readonly alert: null;
      /** `seq` of the last verified record. */
      readonly head: number;
      /** The pinned root: hash of the genesis record. */
      readonly root: Uint8Array;
      /** The current epoch; 0 before the project is keyed. */
      readonly epoch: number;
      /** User IDs of the admin set. */
      readonly admins: readonly string[];
      /** User IDs of the log's members: removing one rotates the epoch. */
      readonly members: readonly string[];
      /** IDs of the log's pending invitations. */
      readonly pendingInvitations: readonly string[];
      /** The log's processor registrations, as admins signed them. */
      readonly processors: readonly SignedProcessor[];
      /** The version of the log's latest `manifest` record; 0 before the first. */
      readonly manifestVersion: number;
      /**
       * The version of the log's latest `pipeline` record (YGG1 1.14); 0 while the project's
       * processors, if any, are still its manifest's entries.
       */
      readonly pipelineVersion: number;
      /** Whether the log makes the project open, not end-to-end encrypted (YGG1 1.10). */
      readonly open: boolean;
      /**
       * Whether the log names the server's escrow signer (YGG1 1.11): in an open project, the
       * server admits invitees itself.
       */
      readonly serverAdmits: boolean;
      /**
       * Whether the server is an admin of the log (YGG1 1.16), which replay accepts in an open
       * project only: nobody waits for a person's app there.
       */
      readonly serverIsAdmin: boolean;
    };

/** A processor registration of the verified log: what an admin signed for it. */
export interface SignedProcessor {
  readonly id: string;
  readonly entryId: string;
  readonly access: ProcessorAccess;
  /** SHA-256 of the exact descriptor bytes the admin registered. */
  readonly descriptorSha256: Uint8Array;
  readonly active: boolean;
}

/**
 * Records an admin's page has the worker sign as they are; the others have their own operation.
 * A `processor` record is a registration: the page chose its ID and hashed the descriptor's
 * exact bytes, and the record names the keys the operator handed over.
 */
export type AdminRecordBody = Extract<
  RecordBody,
  { readonly type: "invitation" | "role-change" | "manifest" | "pipeline" | "processor" }
>;

/** A record signed by the unlocked identity on the verified head, as the API takes it. */
export interface SignedByMe extends SignedRecordBytes {
  readonly signer: string;
}

/** An account waiting for the project key, as the members list shows it. */
export interface KeyCandidate extends IdentityPublicKeys {
  readonly userId: string;
  readonly email: string;
  /** The invitation of the membership; null for the project's creator. */
  readonly invitationId: string | null;
}

/**
 * Whether this client may wrap the project key to a candidate (specs/ygg1 §14.3):
 * - `auto`: a pending, admin-signed invitation for keys this client has never seen;
 * - `confirm`: a key change, or keys it has seen before (`known-person`: other keys of the
 *   same account, or of the same signed invitation email under any account, removed members'
 *   included (review finding R1-L5); `keys-of-another`: the keys of another account or email;
 *   `trust-unreadable`: this
 *   browser's record of the keys it has seen does not open); the admin compares
 *   `safetyCode` with the person first;
 * - `bound`: the log already binds these keys to the member; nothing to do;
 * - `unknown`: neither a member nor a pending invitation of the log, or the email differs from
 *   the signed invitation's, or (YGG1 1.3; review finding R1-M2) the account's ID is an ID the
 *   log uses for an invitation or a processor, which the server chose so that a later removal
 *   would mean something else; nothing can be wrapped.
 */
export type KeyReview =
  | { readonly kind: "auto" }
  | {
      readonly kind: "confirm";
      readonly reason: "key-change" | "known-person" | "keys-of-another" | "trust-unreadable";
      readonly safetyCode: string;
    }
  | { readonly kind: "bound" }
  | { readonly kind: "unknown" };

/** The `email` of the invitation that makes the server an admin (YGG1 1.16): no person's. */
const SERVER_LABEL = "server";

/** A `member-key` record and the wrap of the current epoch key that go with it. */
export interface Admission {
  readonly record: SignedByMe;
  readonly wrap: { readonly epoch: number; readonly key: Uint8Array };
}

/** Epoch 1 of a project (§12.1): its record and a wrap per recipient. */
export interface FirstEpoch {
  readonly record: SignedByMe;
  readonly wraps: readonly { readonly recipientId: string; readonly key: Uint8Array }[];
  /**
   * In an open project (the verified log has an `escrow` record, YGG1 1.10), the epoch key
   * wrapped to the server's escrow key; null in an end-to-end encrypted project.
   */
  readonly escrow: Uint8Array | null;
}

/** The next epoch (§12.5): its record, the chain entry and a wrap per recipient. */
export interface Rotation extends FirstEpoch {
  readonly chain: Uint8Array;
}

/**
 * A `removal` record: of a member, with the rotation signed on top of it; or of a pending
 * invitation (`rotation` null), which held no key.
 */
export interface Removal {
  readonly removal: SignedByMe;
  readonly rotation: Rotation | null;
}

type WithoutProject<T> = T extends unknown ? Omit<T, "projectId"> : never;

/** What a member's small object of a project is bound to besides the project (specs/ygg1 §4.1). */
export type ProjectContext = WithoutProject<BoundContext>;

/**
 * A member-written small object of a project (YGG1 1.1 version 2), under the key derived for
 * `objectId` (key mode `derived`); the worker binds it to the project it is asked about.
 */
/** What `sealAnnotation` seals and signs: an annotation revision's payload (§4.1, §6.5). */
export interface AnnotationToSeal {
  readonly annotationId: string;
  /**
   * The annotation's author, when not this member: an admin migrating someone's annotation, a
   * admin revising a consensus another admin created.
   */
  readonly author?: string;
  readonly revision: number;
  /** The target and task ref the payload is bound to. */
  readonly context: {
    readonly targetKind: TargetKind;
    readonly targetId: string;
    readonly task: string;
  };
  /** A consensus's rule, or null for a reader's annotation. */
  readonly consensus: string | null;
  readonly derivedFrom: readonly string[];
}

/** A sealed payload with its writer's annotation signature (YGG1 1.7 §6.5). */
export interface SealedAnnotation {
  readonly epoch: number;
  readonly sealed: Uint8Array;
  readonly signedBy: { readonly user: string; readonly signature: Uint8Array };
}

export interface ProjectObject {
  readonly context: ProjectContext;
  readonly objectId: string;
  /** The row's metadata revision for `entity-meta`, the annotation revision for payloads. */
  readonly revision?: number;
}

function bound(projectId: string, object: ProjectObject): BoundRef {
  const context = { ...object.context, projectId } as BoundContext;
  return { context, objectId: object.objectId, revision: object.revision ?? 0 };
}

export type UnlockMethod =
  | { readonly kind: "device" }
  /** The PRF output handed over with `stashPasskeyOutput`. */
  | { readonly kind: "passkey" }
  /** The data password the person typed (specs/ygg1 §11.3). */
  | { readonly kind: "password"; readonly password: string };

/** Failure codes besides the YGG1 ones (`authentication-failed`, `invalid-argument`, …). */
export type KeyErrorCode =
  | "locked"
  | "no-device-key"
  | "no-passkey-output"
  | "no-matching-slot"
  /** A device approval this worker did not start, or a step out of order (specs/ygg1 §11.6). */
  | "no-approval"
  | "wrong-bundle"
  /** The project's log has not been verified in this worker yet. */
  | "log-unverified"
  /** The project's log raised an alert: key operations stay blocked. */
  | "log-alert"
  /** The log changed while the page fetched it, or must be read whole: fetch from `logCursor`. */
  | "log-stale"
  /** No key of that epoch was opened. */
  | "no-epoch-key"
  /** A record to sign does not apply to the verified log (stale page data, or a bad request). */
  | "record-refused"
  /**
   * The project's log is not the one this account founded, or is not of the kind the project was
   * created as (specs/ygg1 §14.2, 1.16): no key is made on it.
   */
  | "not-the-founder"
  /** Wrapping to these keys needs the admin's confirmation of the safety code. */
  | "confirmation-required"
  /** The verified log has no active processor with that ID (or not with the access needed). */
  | "no-processor"
  /** A trust reset for a project whose log raised no alert. */
  | "no-alert"
  /** A trust reset whose log does not replay from `seq` 1, or names no such admin. */
  | "reset-refused"
  /**
   * A trust reset with a history of the pinned root that does not contain the pinned head (a
   * rollback or a fork of the same genesis): a safety code binds the root only, so no code
   * clears it (YGG1 1.3 §14.2, review finding R1-M1).
   */
  | "reset-rollback"
  /** The project safety code entered for a trust reset is not the one of these keys and root. */
  | "safety-code-mismatch"
  /** A removal waits for its rotation in the verified log: nothing new is sealed (G2-I2). */
  | "rotation-pending"
  | "epoch-behind"
  /**
   * A manifest the server served is not the verified log's latest `manifest` record: another
   * text, or an older version (G2-M7).
   */
  | "manifest-mismatch"
  /** A pipeline the server served is not the verified log's latest `pipeline` record (1.14). */
  | "pipeline-mismatch";

function keyError(code: KeyErrorCode, message: string): RpcError {
  return new RpcError(code, message, "KeyError");
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  return !!a && !!b && a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function toKeyBundle(bundle: StoredBundle): KeyBundle {
  return {
    userId: bundle.userId,
    publicKeys: { x25519: bundle.x25519, ed25519: bundle.ed25519 },
    sealed: bundle.sealed,
    slots: bundle.slots.map(({ kind, id, wrapped }) => ({ kind, id, wrapped })),
  };
}

/** A bundle as specs/ygg1 §11.5 encodes it. */
function storedKeys(bundle: StoredBundle): StoredKeys {
  return {
    userId: bundle.userId,
    x25519: bundle.x25519,
    ed25519: bundle.ed25519,
    bundle: bundle.sealed,
    slots: bundle.slots.map(({ kind, id, wrapped, credentialId }) => ({
      kind,
      id,
      wrapped,
      credentialId: credentialId ?? null,
    })),
  };
}

function withSlots(bundle: StoredBundle, slots: readonly BundleSlot[]): StoredBundle {
  return { ...bundle, slots };
}

function wipeIdentity(identity: Identity): void {
  identity.x25519.privateKey.fill(0);
  identity.ed25519.privateKey.fill(0);
}

interface Unlocked {
  readonly userId: string;
  readonly identity: Identity;
  readonly bundleKey: Uint8Array;
}

interface PasskeyOutput {
  readonly credentialId: Uint8Array;
  readonly output: Uint8Array;
}

/** A project as this worker knows it: its verified log and the epoch keys opened for it. */
interface ProjectKeys {
  readonly trust: ProjectTrust;
  readonly keys: Map<number, EpochKey>;
  /** Epoch secrets derived so far. */
  readonly secrets: Map<number, Uint8Array>;
  /**
   * Processors' assets whose signature was verified: ID, sealed key, signature, statement hash
   * and header.
   */
  readonly verifiedAssets: Set<string>;
  /**
   * Processors' outputs (`sealed` annotation payloads and assets) whose signature this worker
   * verified, by `outputKey`, with the registration that signed each and its epoch: the only
   * `sealed` objects whose keys are granted (review finding R1-L7).
   */
  readonly verifiedOutputs: Map<string, { readonly signer: string; readonly epoch: number }>;
  /**
   * The highest revision of each annotation whose payload this worker opened (review finding
   * R1-L9): an older one is `rejected`. Kept while the keys are unlocked, across log syncs.
   */
  readonly annotationFloors: Map<string, number>;
  /**
   * The highest epoch of any object this worker was asked to open (review finding L19, threat-
   * model limit 17). An object of an epoch beyond the verified log's current one shows
   * that the project rotated past what this log says: the server is withholding the rotation, or
   * this tab has not read it yet. Until the log catches up, nothing is sealed under the older
   * epoch, which a removed member may still hold (`epoch-behind`).
   */
  readonly epochSeen: { highest: number };
  /**
   * A demo project this account visits without being a member (spec §9): its state is the
   * server's word (`openVisit`), not a verified log, and nothing is sealed or signed in it.
   */
  readonly visitor?: boolean;
}

/** What a visitor's client holds in place of the verified log (`GET …/visit`, spec §9). */
export interface Visit {
  readonly root: Uint8Array;
  readonly escrow: Uint8Array;
  readonly epoch: number;
  readonly epochs: readonly { readonly epoch: number; readonly publicKey: Uint8Array }[];
  readonly manifest: { readonly version: number; readonly sha256: Uint8Array } | null;
  readonly wrap: EpochWrap;
}

/** A `sealed` object as `verifiedOutputs` knows it: its ID, epoch and the exact sealed key. */
function outputKey(id: string, epoch: number, sealedKey: Uint8Array): string {
  return `${id}:${epoch}:${hex(sealedKey)}`;
}

/** A project whose log is verified and raised no alert (`requireProject`). */
type VerifiedProject = ProjectKeys & {
  readonly trust: ProjectTrust & { readonly state: LogState; readonly alert: null };
};

/** Zeroes and drops the project's epoch keys and the secrets derived from them. */
function dropKeys(project: ProjectKeys): void {
  for (const key of project.keys.values()) key.privateKey.fill(0);
  for (const secret of project.secrets.values()) secret.fill(0);
  project.keys.clear();
  project.secrets.clear();
}

function wipeProject(project: ProjectKeys): void {
  dropKeys(project);
  project.verifiedAssets.clear();
  project.verifiedOutputs.clear();
  project.annotationFloors.clear();
}

/**
 * Refuses to grant a `sealed` object (a processor's output) whose signature this worker has not
 * verified, for exactly that sealed key (`verifiedOutputs`; review finding R1-L7): the sealed key
 * is a column the server could replace with a key of its own, or a member's object it could
 * relabel `sealed`. The signer is checked again against the current log: an output of a
 * processor removed since, for an epoch after its removal, is refused (§6.2).
 */
function checkGrantable(project: VerifiedProject, objects: readonly ObjectKeyRef[]): void {
  for (const ref of objects) {
    if (ref.keyMode !== "sealed") continue;
    const seen =
      ref.sealedKey && project.verifiedOutputs.get(outputKey(ref.id, ref.epoch, ref.sealedKey));
    if (!seen) {
      throw new Ygg1Error(
        "authentication-failed",
        `object ${ref.id} is a processor's output whose signature was not verified`,
      );
    }
    const signer = project.trust.state.processors.get(seen.signer);
    if (!signer) throw new Ygg1Error("rejected", "the output's processor is not in the log");
    checkNotAfterRemoval(signer, seen.epoch);
  }
}

/** Checks processors' outputs against the project's verified log (specs/ygg1 §6.2). */
/**
 * The signer a visitor's worker records for a processor's output of a demo project: it holds no
 * log, so no registrations to verify one against, and takes the outputs the project publishes on
 * the server's word (spec §9), as it takes the key. The page shows them as published by the
 * project, not verified against the log.
 */
const PUBLISHED_SIGNER = "published";

function verifierOf(project: VerifiedProject): VerifyOutput {
  if (project.visitor) return () => PUBLISHED_SIGNER;
  const { root, processors } = project.trust.state;
  return outputVerifier(root, processors);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Where a page fetches the log from: just before the pinned head; 0 on first contact, after the
 * project went away (only its pin is left) and for a state kept before key changes were
 * or before YGG1 1.3, whose history and state are then read from `seq` 1.
 */
function cursorOf(trust: ProjectTrust | undefined): number {
  if (trust && awaitsRestored(trust)) return 0;
  if (!trust?.state || !trust.history || !current(trust.state) || !historyCurrent(trust.history)) {
    return 0;
  }
  return Math.max(0, trust.state.head.seq - 1);
}

/**
 * Whether a stored state has what replay keeps since YGG1 1.3 (former members for the ID
 * namespace, removal epochs for outputs, §14.1), since 1.11 (the escrow signer) and since 1.15
 * (former admins): a state kept before is replayed again from `seq` 1.
 */
function current(state: LogState): boolean {
  return (
    state.formerMembers instanceof Map &&
    state.retiredKeys instanceof Map &&
    state.formerAdmins instanceof Map &&
    state.escrowSigner !== undefined
  );
}

function statusOf({ state, alert }: ProjectTrust): LogStatus {
  if (alert) return { alert };
  if (!state) throw keyError("log-unverified", "the project's log was not verified");
  return {
    alert: null,
    head: state.head.seq,
    root: state.root,
    epoch: state.epoch,
    admins: [...adminSet(state).keys()],
    members: [...state.members.keys()],
    pendingInvitations: [...state.invitations]
      .filter(([, invitation]) => invitation.status === "pending")
      .map(([id]) => id),
    processors: [...state.processors].map(([id, p]) => ({
      id,
      entryId: p.entryId,
      access: p.access,
      descriptorSha256: p.descriptorSha256,
      active: p.active,
    })),
    manifestVersion: state.manifest?.version ?? 0,
    pipelineVersion: state.pipeline?.version ?? 0,
    open: !!state.escrow,
    serverAdmits: !!state.escrowSigner,
    serverIsAdmin: serverIsAdmin(state),
  };
}

/** The signed invitation email `userId` was last admitted under in `history`, lower-cased. */
function emailOfMember(history: readonly KeyChange[], userId: string): string | undefined {
  let email: string | undefined;
  for (const change of history) {
    if (change.kind === "admitted" && change.subjectId === userId && change.email !== undefined) {
      email = emailKey(change.email);
    }
  }
  return email;
}

function keysHex(keys: IdentityPublicKeys): string {
  return hex(new Uint8Array([...keys.x25519, ...keys.ed25519]));
}

/** Who receives a new epoch's key: the members and active full-project processors of `state`. */
function recipientsOf(state: LogState): Map<string, { x25519: Uint8Array; processor: boolean }> {
  const recipients = new Map<string, { x25519: Uint8Array; processor: boolean }>();
  for (const [userId, member] of state.members) {
    recipients.set(userId, { x25519: member.x25519, processor: false });
  }
  for (const [processorId, processor] of state.processors) {
    if (processor.active && processor.access === "full-project") {
      recipients.set(processorId, { x25519: processor.x25519, processor: true });
    }
  }
  return recipients;
}

/**
 * An epoch key wrapped to every recipient of `state`: members with `epoch-key`, full-project
 * processors with `bound-epoch-key`, bound to the log's root (YGG1 1.1 §6.1, §12.3); and, only
 * when the verified log has an `escrow` record (an open project, YGG1 1.10), to its escrow key
 * with `bound-epoch-key`. The server's word never adds that last wrap.
 */
async function wrapsFor(
  projectId: string,
  state: LogState,
  key: EpochKey,
): Promise<Pick<FirstEpoch, "wraps" | "escrow">> {
  const wraps = await Promise.all(
    [...recipientsOf(state)].map(async ([recipientId, { x25519, processor }]) => ({
      recipientId,
      key: processor
        ? await wrapEpochKeyForProcessor(projectId, key, x25519, state.root)
        : await wrapEpochKeyFor(projectId, key, x25519),
    })),
  );
  const escrow = state.escrow
    ? await wrapEpochKeyForProcessor(projectId, key, state.escrow, state.root)
    : null;
  return { wraps, escrow };
}

/** What continuing a pinned state with new records leads to. */
interface Continued {
  readonly state: LogState;
  readonly history: readonly KeyChange[];
}

/** The entry at the pinned head must be the pinned record: else `rollback` or `fork`. */
async function checkPin(
  pin: { readonly seq: number; readonly hash: Uint8Array },
  entries: readonly LogEntryBytes[],
): Promise<PinAlert | null> {
  const pinned = entries.find((entry) => entry.seq === pin.seq);
  if (!pinned) {
    if (entries.every((entry) => entry.seq < pin.seq)) return "rollback";
    throw keyError("log-stale", "the log was fetched from after the pinned head");
  }
  if (!sameBytes(await recordHash(pinned.record), pin.hash)) {
    return pin.seq === 1 ? "root-changed" : "fork";
  }
  return null;
}

/**
 * Continues the stored `trust` with `entries`, which start at or before its head (§14.2), or at
 * `seq` 1 when `cursorOf` said so. Returns the new state and its key changes, or the alert the
 * entries raise. A first contact (nothing stored) pins the root; its failures throw, since
 * nothing was trusted yet. A project that went away and comes back (only its `pin` is left) is
 * replayed from `seq` 1 and must contain the pinned root and head.
 */
async function continueLog(
  projectId: string,
  trust: ProjectTrust | undefined,
  entries: readonly LogEntryBytes[],
): Promise<Continued | PinAlert> {
  try {
    if (!trust) {
      const state = await replayLog(projectId, entries);
      return { state, history: keyChanges(entries) };
    }
    const state = trust.state;
    if (!state) {
      const pin = trust.pin;
      if (!pin) throw keyError("log-unverified", "nothing pinned for the project");
      const genesis = entries.find((entry) => entry.seq === 1);
      if (genesis && !sameBytes(await recordHash(genesis.record), pin.root)) return "root-changed";
      const alert = await checkPin(pin.head, entries);
      if (alert) return alert;
      const replayed = await replayLog(projectId, entries, { root: pin.root });
      return { state: replayed, history: keyChanges(entries) };
    }
    const { seq, hash } = state.head;
    const alert = await checkPin(state.head, entries);
    if (alert) return alert;
    let history = trust.history;
    let pinned = state;
    if (!history || !current(state) || !historyCurrent(history)) {
      // A state pinned by an older client kept no key changes, one pinned before YGG1 1.3 lacks what
      // replay now keeps (former members, removal epochs), and a history kept before review
      // finding R1-L5 lacks the invitation emails of admissions: the records up to the head,
      // which the pinned head's hash commits to through their `previous` links, are read again.
      const prefix = entries.filter((entry) => entry.seq <= seq);
      if (prefix[0]?.seq !== 1) throw keyError("log-stale", "fetch the log from seq 1");
      const again = await replayLog(projectId, prefix, { root: state.root });
      if (!sameBytes(again.head.hash, hash)) return "fork";
      history = keyChanges(prefix);
      pinned = again;
    }
    const next = entries.filter((entry) => entry.seq > seq);
    const first = next[0];
    if (!first) return { state: pinned, history };
    const record = decodeRecord(first.record);
    if (record.seq !== seq + 1 || !sameBytes(record.previous, hash)) return "fork";
    const continued = await replayLog(projectId, next, { state: pinned });
    return { state: continued, history: [...history, ...keyChanges(next, pinned)] };
  } catch (error) {
    // A first contact pins nothing, so its failures are errors rather than alerts.
    if (error instanceof Ygg1Error && trust) return "invalid";
    throw error;
  }
}

/** Whether `trust` has the alert a history that went back raises, in a project it knows is open. */
function awaitsRestored({ state, alert }: ProjectTrust): boolean {
  return wentBack(alert) && !!state?.escrow;
}

function wentBack(alert: LogAlert | null): boolean {
  return alert === "rollback" || alert === "fork";
}

/**
 * What `entries` establish when they are the history of the open project in `trust` as a restored
 * backup leaves it (YGG1 1.15 §14.2): shorter than what this browser saw, or gone on from an
 * earlier point. The server holds an open project's key and answers for its history, so it is
 * taken again if every record verifies from the pinned root and the log names the escrow key this
 * browser knew. Null for anything else, and then the alert stays: an end-to-end encrypted log has
 * no `escrow` record, and only its admin could have signed one, before its first epoch.
 */
async function restoredLog(
  projectId: string,
  { state: pinned, pin, alert }: ProjectTrust,
  entries: readonly LogEntryBytes[],
): Promise<Continued | null> {
  const root = pinned?.root ?? pin?.root;
  if (!wentBack(alert) || !root || entries[0]?.seq !== 1) return null;
  try {
    const state = await replayLog(projectId, entries, { root });
    if (!state.escrow) return null;
    if (pinned && !(pinned.escrow && sameBytes(state.escrow, pinned.escrow))) return null;
    return { state, history: keyChanges(entries) };
  } catch (error) {
    if (error instanceof Ygg1Error) return null;
    throw error;
  }
}

/** An active processor of the verified log, with `access` when the operation needs it. */
function processorOf(state: LogState, processorId: string, access?: ProcessorAccess) {
  const entry = state.processors.get(processorId);
  if (!entry?.active) throw keyError("no-processor", "no active processor with that ID");
  if (access && entry.access !== access) {
    throw keyError("no-processor", `the processor has ${entry.access} access`);
  }
  return entry;
}

/** The manifest entry ID of export workers (specs/export/api-v1.md). */
const EXPORT_ENTRY = "export";
/** The fixed object ID whose derived key tags runs (`jobRunTag`); no object has it. */
const RUN_TAG_OBJECT = "00000000-0000-7000-8000-000000000001";

/** An active processor that runs jobs: never an export worker, whose grants are export-bound. */
function jobProcessorOf(state: LogState, processorId: string, access?: ProcessorAccess) {
  const entry = processorOf(state, processorId, access);
  if (entry.entryId === EXPORT_ENTRY) {
    throw keyError("no-processor", "the registration is an export worker, which runs no jobs");
  }
  return entry;
}

/** An active export worker of the verified log (entry `export`, per-job access). */
function exportWorkerOf(state: LogState, workerId: string) {
  const entry = processorOf(state, workerId, "per-job");
  if (entry.entryId !== EXPORT_ENTRY) {
    throw keyError("no-processor", "the registration is not an export worker");
  }
  return entry;
}

/** What `loadIndex` returns: the snapshot and the deltas written on top of it, in order. */
export interface KeptIndex {
  readonly snapshot: Uint8Array<ArrayBuffer>;
  readonly deltas: readonly Uint8Array<ArrayBuffer>[];
}

/** Deltas kept on one snapshot at most; the next save writes a snapshot. */
const MAX_INDEX_PARTS = 64;
const INDEX_CONTEXT = "index-cache";

function indexKey(userId: string, projectId: string): string {
  return `${userId} ${projectId}`;
}

function randomGeneration(): string {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}

/** A part's plaintext: its generation (16 bytes) and number (u32be), then the page's bytes. */
function sealIndexPart(
  key: CryptoKey,
  projectId: string,
  generation: string,
  part: number,
  payload: Uint8Array,
): Promise<Uint8Array> {
  const plaintext = new Uint8Array(20 + payload.length);
  plaintext.set(
    Uint8Array.from(generation.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16)),
  );
  new DataView(plaintext.buffer).setUint32(16, part);
  plaintext.set(payload, 20);
  return sealUnderDeviceKey(key, plaintext, { type: INDEX_CONTEXT, objectId: projectId });
}

async function openIndexPart(
  key: CryptoKey,
  projectId: string,
  generation: string,
  part: number,
  sealed: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const plaintext = await openUnderDeviceKey(key, sealed, {
    type: INDEX_CONTEXT,
    objectId: projectId,
  });
  const ours =
    plaintext.length >= 20 &&
    hex(plaintext.subarray(0, 16)) === generation &&
    new DataView(plaintext.buffer, plaintext.byteOffset).getUint32(16) === part;
  if (!ours) throw new Ygg1Error("malformed", "an index part of another snapshot");
  return plaintext.slice(20);
}

/** A device approval this worker asked for (the new device): its ephemeral key pair. */
interface ApprovalAsked {
  readonly userId: string;
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
  nonce?: Uint8Array;
}

/** A device approval this worker answers (the trusted device). */
interface ApprovalAnswered {
  readonly userId: string;
  readonly commitment: Uint8Array;
  readonly nonce: Uint8Array;
  /** Set once the revealed key matched the commitment. */
  publicKey?: Uint8Array;
}

export function createKeyService() {
  let unlocked: Unlocked | undefined;
  let passkey: PasskeyOutput | undefined;
  const asked = new Map<string, ApprovalAsked>();
  const answered = new Map<string, ApprovalAnswered>();
  let trust: { readonly key: Uint8Array; readonly store: TrustStore } | undefined;
  let drafts: { readonly key: Uint8Array; readonly store: DraftStore } | undefined;
  const projects = new Map<string, ProjectKeys>();
  /** The index cache's generation per account and project (`saveIndex`, `loadIndex`). */
  const indexGenerations = new Map<
    string,
    { generation: string; parts: number; snapshotBytes: number; deltaBytes: number }
  >();
  /** The last sync of each project (`serialized`). */
  const syncing = new Map<string, Promise<unknown>>();
  /**
   * Assets `sealAsset` sealed in this session, by the handle it returned: the only containers
   * `encryptChunks` seals ranges of (G2-L1). Dropped on lock, with the plaintext the page held.
   */
  const seals = new Map<
    number,
    { readonly projectId: string; readonly epoch: number } & AssetSeal
  >();
  let nextSeal = 1;

  /**
   * The index cache kept for a project on this device, opened: its snapshot and the deltas on it,
   * and its generation recorded for later deltas. Null when nothing is kept; parts that do not
   * open, or do not form one generation in order, are all deleted.
   */
  async function openKeptIndex(
    userId: string,
    projectId: string,
  ): Promise<{ snapshot: Uint8Array<ArrayBuffer>; deltas: Uint8Array<ArrayBuffer>[] } | null> {
    const key = indexKey(userId, projectId);
    indexGenerations.delete(key);
    const [device, parts] = await Promise.all([
      getDeviceKey(userId),
      getIndexParts(userId, projectId),
    ]);
    if (parts.length === 0) return null;
    try {
      if (!device) throw new Ygg1Error("authentication-failed", "no device key");
      const generation = parts[0]?.generation ?? "";
      const opened: Uint8Array<ArrayBuffer>[] = [];
      for (const [number, part] of parts.entries()) {
        if (part.part !== number || part.generation !== generation) {
          throw new Ygg1Error("malformed", "the index cache's parts do not follow each other");
        }
        opened.push(await openIndexPart(device.key, projectId, generation, number, part.sealed));
      }
      const [snapshot, ...deltas] = opened;
      if (!snapshot) throw new Ygg1Error("malformed", "no snapshot");
      indexGenerations.set(key, {
        generation,
        parts: parts.length,
        snapshotBytes: parts[0]?.sealed.length ?? 0,
        deltaBytes: parts.slice(1).reduce((sum, part) => sum + part.sealed.length, 0),
      });
      return { snapshot, deltas };
    } catch (error) {
      if (!(error instanceof Ygg1Error)) throw error;
      await deleteIndexEntries(userId, projectId);
      return null;
    }
  }

  /** The keys of open interactive sessions, by project and job. */
  const sessionKeys = new Map<string, Uint8Array>();

  async function sessionKeyOf(projectId: string, session: SessionRef): Promise<Uint8Array> {
    const id = `${projectId}|${session.jobId}`;
    let key = sessionKeys.get(id);
    if (!key) {
      const project = requireProject(projectId);
      const parametersKey = await objectKey(projectId, project, {
        id: session.parametersId,
        epoch: session.epoch,
        keyMode: "derived",
      });
      key = await sessionKey(parametersKey, session.jobId);
      parametersKey.fill(0);
      sessionKeys.set(id, key);
    }
    return key;
  }

  /** Drops the trust store key and every project's keys: on lock, or for another identity. */
  function forgetProjects(): void {
    for (const key of sessionKeys.values()) key.fill(0);
    sessionKeys.clear();
    for (const project of projects.values()) wipeProject(project);
    projects.clear();
    syncing.clear();
    seals.clear();
    trust?.key.fill(0);
    trust = undefined;
    drafts?.key.fill(0);
    drafts = undefined;
  }

  /** The trust store of the unlocked identity. */
  async function requireTrust(): Promise<TrustStore> {
    const { identity, userId } = requireUnlocked();
    if (!trust) {
      const key = await trustStoreKey(identity, userId);
      trust = { key, store: trustStore(key, userId, hex(identity.ed25519.publicKey)) };
    }
    return trust.store;
  }

  /** The draft store of the unlocked identity. */
  async function requireDrafts(): Promise<DraftStore> {
    const { identity, userId } = requireUnlocked();
    if (!drafts) {
      const key = await draftStoreKey(identity, userId);
      drafts = { key, store: draftStore(key, userId) };
    }
    return drafts.store;
  }

  /** The project's verified log and keys; refuses projects whose log raised an alert. */
  function requireProject(projectId: string): VerifiedProject {
    requireUnlocked();
    const project = projects.get(projectId);
    if (!project) throw keyError("log-unverified", "the project's log was not verified");
    if (project.trust.alert)
      throw keyError("log-alert", `the project's log: ${project.trust.alert}`);
    return project as VerifiedProject;
  }

  /** The epoch secret of `epoch`, derived once from its opened key. */
  async function secretOf(projectId: string, project: ProjectKeys, epoch: number) {
    if (epoch > project.epochSeen.highest) project.epochSeen.highest = epoch;
    const cached = project.secrets.get(epoch);
    if (cached) return cached;
    const key = project.keys.get(epoch);
    if (!key) throw keyError("no-epoch-key", `no key of epoch ${epoch} was opened`);
    const secret = await epochSecret(projectId, key);
    project.secrets.set(epoch, secret);
    return secret;
  }

  /** The key of a project object: derived from its epoch's secret, or opened from its seal. */
  async function objectKey(projectId: string, project: ProjectKeys, ref: ObjectKeyRef) {
    if (ref.epoch > project.epochSeen.highest) project.epochSeen.highest = ref.epoch;
    if (ref.keyMode === "derived") {
      return deriveObjectKey(await secretOf(projectId, project, ref.epoch), ref.id);
    }
    const epochKey = project.keys.get(ref.epoch);
    if (!epochKey) throw keyError("no-epoch-key", `no key of epoch ${ref.epoch} was opened`);
    if (!ref.sealedKey) throw new Ygg1Error("malformed", "a sealed object without its sealed key");
    return openKey(epochKey.privateKey, ref.sealedKey, {
      purpose: "object-key",
      subjectId: ref.id,
      epoch: ref.epoch,
    });
  }

  /** The annotation drafts of the unlocked identity in a project, under derived object keys. */
  function draftsOf(userId: string, projectId: string, project: ProjectKeys) {
    return annotationDrafts(userId, projectId, (annotationId, epoch) =>
      objectKey(projectId, project, { id: annotationId, epoch, keyMode: "derived" }),
    );
  }

  /** The labelmap drafts of the identity in a project, under their assets' derived keys. */
  function maskDraftsOf(userId: string, projectId: string, project: ProjectKeys) {
    return labelmapDrafts(userId, projectId, (assetId, epoch) =>
      objectKey(projectId, project, { id: assetId, epoch, keyMode: "derived" }),
    );
  }

  /**
   * Remembers every member key of a replayed `history` as seen (§14.3), by account and by the
   * signed invitation email it was admitted under, removed members' included (review finding
   * R1-L5).
   */
  async function noteSeenKeys(store: TrustStore, history: readonly KeyChange[]): Promise<void> {
    const stored = await store.seenKeys();
    // A damaged entry stays as it is: rewriting it would forget silently what it held (L18).
    if (stored === UNREADABLE) return;
    const found = keysSeenIn(history);
    let changed = false;
    const merge = (into: ReadonlyMap<string, readonly string[]>, from: Map<string, string[]>) => {
      const merged = new Map(into);
      for (const [id, keys] of from) {
        const known = merged.get(id) ?? [];
        const added = keys.filter((k) => !known.includes(k));
        if (added.length > 0) {
          merged.set(id, [...known, ...added]);
          changed = true;
        }
      }
      return merged;
    };
    const byUser = merge(stored.byUser, found.byUser);
    const byEmail = merge(stored.byEmail, found.byEmail);
    if (changed) await store.saveSeenKeys({ byUser, byEmail });
  }

  /**
   * Signs `body` as the next record of `state`, and replays it there: a record the log would
   * refuse never leaves the worker. Returns the record and the state it leads to.
   */
  async function signOnHead(
    projectId: string,
    state: LogState,
    body: RecordBody,
  ): Promise<{ signed: SignedByMe; state: LogState }> {
    const { identity, userId } = requireUnlocked();
    const record = {
      ...body,
      projectId,
      seq: state.head.seq + 1,
      previous: state.head.hash,
      signer: userId,
    } as LogRecord;
    const signed = signRecord(identity.ed25519.privateKey, record);
    try {
      return {
        signed: { ...signed, signer: userId },
        state: await replayLog(projectId, [signed], { state }),
      };
    } catch (error) {
      if (error instanceof Ygg1Error) throw keyError("record-refused", error.message);
      throw error;
    }
  }

  /**
   * The project safety code of the unlocked identity and `other` within the project whose log
   * root is `root` (§15.1, YGG1 1.2): it binds the root this client replayed, so a forged
   * history of the project that lists the real people's real keys gives another code (review
   * finding G2-H1).
   */
  function safetyCodeWith(root: Uint8Array, other: IdentityPublicKeys): Promise<string> {
    const { identity } = requireUnlocked();
    const own = { x25519: identity.x25519.publicKey, ed25519: identity.ed25519.publicKey };
    return projectSafetyCode(root, own, other);
  }

  /**
   * The current epoch of a project this client may seal new data under: refused
   * (`rotation-pending`) while the replayed log shows a removal of a member or a full-project
   * processor not followed by its rotation (specs/ygg1 §12.5, review finding G2-I2), since the
   * removed party still holds that epoch's key.
   */
  function sealingEpoch(project: VerifiedProject): number {
    if (project.visitor) {
      throw keyError("record-refused", "a visitor of a demo project seals nothing");
    }
    const { state, history } = project.trust;
    const pending = history ? pendingRotation(history, state) : null;
    if (pending) {
      throw keyError(
        "rotation-pending",
        `record ${pending.seq} removed ${pending.subjectId} without the rotation it requires`,
      );
    }
    if (project.epochSeen.highest > state.epoch) {
      // Rows sealed under a later epoch exist, so the project rotated past this log's head:
      // writing under `state.epoch` could hand new data to a removed member (L19).
      throw keyError(
        "epoch-behind",
        `objects of epoch ${project.epochSeen.highest} exist, but the verified log ends at epoch ${state.epoch}`,
      );
    }
    return state.epoch;
  }

  /** The current epoch's key, which an admin needs to wrap or rotate. */
  function currentKey(project: VerifiedProject): EpochKey {
    const { epoch } = project.trust.state;
    const key = project.keys.get(epoch);
    if (!key) throw keyError("no-epoch-key", `no key of the current epoch ${epoch} was opened`);
    return key;
  }

  /** Applies the wrap policy of §14.3 to `candidate` (see `KeyReview`). */
  async function review(project: VerifiedProject, candidate: KeyCandidate): Promise<KeyReview> {
    const { state } = project.trust;
    const member = state.members.get(candidate.userId);
    const keys = keysHex(candidate);
    if (member && keysHex(member) === keys) return { kind: "bound" };
    const invitation = candidate.invitationId
      ? state.invitations.get(candidate.invitationId)
      : undefined;
    const invited = invitation?.status === "pending" && invitation.email === candidate.email;
    if (!member && !invited) return { kind: "unknown" };
    // One ID namespace per log (§14.1): never admit an account whose ID names something else.
    if (
      !member &&
      (state.invitations.has(candidate.userId) || state.processors.has(candidate.userId))
    ) {
      return { kind: "unknown" };
    }
    const seen = await (await requireTrust()).seenKeys();
    // What this client saw is unknown: nothing is wrapped without a safety code (L18).
    if (seen === UNREADABLE) {
      return {
        kind: "confirm",
        reason: "trust-unreadable",
        safetyCode: await safetyCodeWith(state.root, candidate),
      };
    }
    // The email the person is known by in this log: the pending invitation's, or the one the
    // member was admitted under. Accounts are minted by the server; the email is signed.
    const email =
      invited && invitation
        ? emailKey(invitation.email)
        : emailOfMember(project.trust.history ?? [], candidate.userId);
    const ofAccount = seen.byUser.get(candidate.userId) ?? [];
    const ofOthers =
      [...seen.byUser].some(
        ([userId, known]) => userId !== candidate.userId && known.includes(keys),
      ) ||
      (!ofAccount.includes(keys) &&
        [...seen.byEmail].some(([other, known]) => other !== email && known.includes(keys)));
    const ofPerson = [
      ...ofAccount,
      ...(email === undefined ? [] : (seen.byEmail.get(email) ?? [])),
    ];
    if (!member && !ofOthers && ofPerson.length === 0) return { kind: "auto" };
    return {
      kind: "confirm",
      reason: ofOthers ? "keys-of-another" : member ? "key-change" : "known-person",
      safetyCode: await safetyCodeWith(state.root, candidate),
    };
  }

  /** Runs `task` after the project's earlier syncs, so each reads what the last one stored. */
  function serialized<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const run = (syncing.get(projectId) ?? Promise.resolve()).then(task);
    syncing.set(
      projectId,
      run.catch(() => undefined),
    );
    return run;
  }

  /** Keeps `next` as the project's trust in this worker; an alert wipes its keys. */
  function keep(projectId: string, next: ProjectTrust): void {
    let project = projects.get(projectId);
    if (project && (next.alert || project.visitor)) wipeProject(project);
    // A visit's keys and state were the server's word: a verified log starts afresh.
    if (project?.visitor) project = undefined;
    projects.set(projectId, {
      trust: next,
      keys: project?.keys ?? new Map(),
      secrets: project?.secrets ?? new Map(),
      verifiedAssets: project?.verifiedAssets ?? new Set(),
      verifiedOutputs: project?.verifiedOutputs ?? new Map(),
      annotationFloors: project?.annotationFloors ?? new Map(),
      epochSeen: project?.epochSeen ?? { highest: 0 },
    });
  }

  /**
   * `trust`, whose log raised an alert, or what replaces it when `entries` are an open project's
   * restored history (`restoredLog`): pinned in its place, and what this browser kept of rows and
   * epochs, which may be ahead of the restored project, dropped.
   */
  async function takeRestored(
    projectId: string,
    store: TrustStore,
    trust: ProjectTrust,
    entries: readonly LogEntryBytes[],
  ): Promise<ProjectTrust> {
    const restored = await restoredLog(projectId, trust, entries);
    if (!restored) return trust;
    const { userId } = requireUnlocked();
    const next = { ...restored, alert: null, ...(trust.resets ? { resets: trust.resets } : {}) };
    await store.saveProject(projectId, next);
    await noteSeenKeys(store, restored.history);
    indexGenerations.delete(indexKey(userId, projectId));
    await deleteIndexEntries(userId, projectId);
    const project = projects.get(projectId);
    if (project) wipeProject(project);
    projects.delete(projectId);
    return next;
  }

  /** `syncLog` itself (see there). */
  async function sync(
    projectId: string,
    after: number,
    entries: readonly LogEntryBytes[],
  ): Promise<LogStatus> {
    const store = await requireTrust();
    const stored = await store.project(projectId);
    if ((!stored?.alert || awaitsRestored(stored)) && after !== cursorOf(stored)) {
      throw keyError("log-stale", "the log was fetched before the head moved: fetch it again");
    }
    let next: ProjectTrust;
    if (stored?.alert) next = await takeRestored(projectId, store, stored, entries);
    else {
      const result = await continueLog(projectId, stored, entries);
      if (typeof result === "string") {
        // `stored` exists and opened: a first contact throws instead of alerting.
        next = { ...(stored as ProjectTrust), alert: result };
        await store.saveProject(projectId, next);
        next = await takeRestored(projectId, store, next, entries);
        if (awaitsRestored(next) && entries[0]?.seq !== 1) {
          throw keyError("log-stale", "an open project's history went back: fetch it from seq 1");
        }
      } else {
        next = { state: result.state, alert: null, history: result.history };
        if (stored?.resets) next = { ...next, resets: stored.resets };
        // Another tab may have stored a later head meanwhile; never move the pin back.
        const latest = await store.project(projectId);
        const latestHead = latest?.state && latest.history ? latest.state.head.seq : 0;
        if (!latest?.alert && latestHead <= result.state.head.seq) {
          await store.saveProject(projectId, next);
        }
        await noteSeenKeys(store, result.history);
      }
    }
    keep(projectId, next);
    return statusOf(next);
  }

  /** `resetTrust` itself (see there). */
  async function reset(
    projectId: string,
    entries: readonly LogEntryBytes[],
    admin: { readonly userId: string; readonly email?: string; readonly code: string },
  ): Promise<LogStatus> {
    const store = await requireTrust();
    const stored = await store.project(projectId);
    if (!stored?.alert) throw keyError("no-alert", "the project's log raised no alert");
    let state: LogState;
    try {
      state = await replayLog(projectId, entries);
    } catch (error) {
      if (error instanceof Ygg1Error) throw keyError("reset-refused", error.message);
      throw error;
    }
    const keys = state.members.get(admin.userId);
    if (keys?.role !== "admin") {
      throw keyError("reset-refused", "the log names no such admin");
    }
    // A code binds the root only (§14.2, §15.1; YGG1 1.3, review finding R1-M1): a history of
    // the pinned root must contain the pinned head and continue from it, which a rolled-back
    // or forked history of the same genesis does not, whatever code the admin reads.
    const pinned = stored.state ? { root: stored.state.root, head: stored.state.head } : stored.pin;
    if (pinned && sameBytes(pinned.root, state.root)) {
      const at = entries.find((entry) => entry.seq === pinned.head.seq);
      if (!at || !sameBytes(await recordHash(at.record), pinned.head.hash)) {
        throw keyError(
          "reset-rollback",
          "the history has the pinned root but not the pinned head: no code clears that",
        );
      }
    }
    // The project safety code over the root just replayed (§14.2, §15.1): the admin's app
    // computes it over the root it pinned, so a forged history, even one listing the real
    // admin's real keys, gives another code and is not pinned (review finding G2-H1).
    const digits = (code: string) => code.replace(/\D/g, "");
    if (digits(admin.code) !== digits(await safetyCodeWith(state.root, keys))) {
      throw keyError("safety-code-mismatch", "the safety code is not the one of these keys");
    }
    const done: TrustReset = {
      at: new Date().toISOString(),
      adminId: admin.userId,
      ...(admin.email ? { adminEmail: admin.email } : {}),
      alert: stored.alert,
      head: state.head.seq,
    };
    const next: ProjectTrust = {
      state,
      alert: null,
      history: keyChanges(entries),
      resets: [...(stored.resets ?? []), done],
    };
    await store.saveProject(projectId, next);
    await noteSeenKeys(store, next.history ?? []);
    const project = projects.get(projectId);
    if (project) wipeProject(project);
    projects.delete(projectId);
    keep(projectId, next);
    return statusOf(next);
  }

  /** The unlocked identity; with `bundle`, also checks that the bundle is this identity's. */
  function requireUnlocked(bundle?: StoredBundle): Unlocked {
    if (!unlocked) throw keyError("locked", "the keys are locked");
    if (bundle) {
      const { identity, bundleKey, userId } = unlocked;
      const ours =
        bundle.userId === userId &&
        sameBytes(bundle.x25519, identity.x25519.publicKey) &&
        sameBytes(bundle.ed25519, identity.ed25519.publicKey);
      if (!ours) throw keyError("wrong-bundle", "the bundle belongs to another identity");
      // The bundle key must still open it: slots added under another key would be useless.
      openSmallObject(bundleKey, bundle.sealed, { type: "key-bundle", objectId: userId }).fill(0);
    }
    return unlocked;
  }

  function takePasskeyOutput(): PasskeyOutput {
    if (!passkey) throw keyError("no-passkey-output", "no passkey output was handed over");
    const taken = passkey;
    passkey = undefined;
    return taken;
  }

  function passkeySecret({ credentialId, output }: PasskeyOutput): SlotSecret {
    return { kind: "passkey-prf", prfOutput: output, credentialId };
  }

  /** A new device key for `userId`, stored at once; its slot goes into the returned bundle. */
  async function newDeviceSlot(bundleKey: Uint8Array, userId: string): Promise<KeySlot> {
    const key = await generateDeviceKey();
    const slot = await addSlot(bundleKey, { kind: "device", key });
    await putDeviceKey({ userId, slotId: slot.id, key });
    return slot;
  }

  async function open(bundle: StoredBundle, method: UnlockMethod): Promise<Unlocked> {
    const keyBundle = toKeyBundle(bundle);
    const { userId } = bundle;
    if (method.kind === "device") {
      const record = await getDeviceKey(userId);
      if (!record || !bundle.slots.some((s) => s.id === record.slotId && s.kind === "device")) {
        throw keyError("no-device-key", "this browser holds no key for this bundle");
      }
      // A slot that fails to open keeps the key: the bundle may be wrong rather than the key
      // (review finding M1). Forgetting the device is the user's choice (`forgetDevice`).
      const secret = { kind: "device", key: record.key } as const;
      return { userId, ...(await unlockBundle(keyBundle, record.slotId, secret)) };
    }
    if (method.kind === "password") {
      const slot = keyBundle.slots.find((s) => s.kind === "password");
      if (!slot) throw keyError("no-matching-slot", "these keys have no data password");
      const secret = await stretchPassword(method.password, passwordSalt(slot));
      try {
        return {
          userId,
          ...(await unlockBundle(keyBundle, slot.id, { kind: "password", ...secret })),
        };
      } finally {
        secret.stretched.fill(0);
      }
    }
    const output = takePasskeyOutput();
    try {
      const slot = bundle.slots.find(
        (s) => s.kind === "passkey-prf" && sameBytes(s.credentialId, output.credentialId),
      );
      if (!slot) throw keyError("no-matching-slot", "this passkey does not unlock the keys");
      return { userId, ...(await unlockBundle(keyBundle, slot.id, passkeySecret(output))) };
    } finally {
      output.output.fill(0);
    }
  }

  /**
   * A new identity for `userId` with its bundle, unlocked: a device key for this browser and, if
   * a passkey ceremony handed over a PRF output, a slot for that passkey. Any earlier device key
   * of the account in this browser, and what it sealed, is forgotten.
   */
  async function newIdentity(userId: string): Promise<StoredBundle> {
    await forgetDevice(userId);
    const identity = generateIdentity();
    const output = passkey ? takePasskeyOutput() : undefined;
    try {
      const deviceKey = await generateDeviceKey();
      const secrets: SlotSecret[] = [{ kind: "device", key: deviceKey }];
      if (output) secrets.push(passkeySecret(output));
      const { bundle, bundleKey } = await createKeyBundle(identity, userId, secrets);
      const [deviceSlot] = bundle.slots;
      if (!deviceSlot) throw keyError("no-device-key", "the bundle has no device slot");
      await putDeviceKey({ userId, slotId: deviceSlot.id, key: deviceKey });
      const slots: BundleSlot[] = bundle.slots.map((slot) =>
        slot.kind === "passkey-prf" && output
          ? { ...slot, credentialId: output.credentialId }
          : slot,
      );
      if (unlocked) wipeIdentity(unlocked.identity);
      forgetProjects();
      unlocked = { userId, identity, bundleKey };
      return {
        userId,
        x25519: identity.x25519.publicKey,
        ed25519: identity.ed25519.publicKey,
        sealed: bundle.sealed,
        slots,
      };
    } finally {
      output?.output.fill(0);
    }
  }

  /** Deletes this browser's device key for `userId` and the index it sealed. */
  async function forgetDevice(userId: string): Promise<void> {
    await deleteDeviceKey(userId);
    for (const key of [...indexGenerations.keys()]) {
      if (key.startsWith(`${userId} `)) indexGenerations.delete(key);
    }
    await deleteIndexEntries(userId);
  }

  function wipeAsked(requestId: string): void {
    const request = asked.get(requestId);
    request?.privateKey.fill(0);
    asked.delete(requestId);
  }

  function status(): KeyStatus {
    if (!unlocked) return { unlocked: false };
    const { userId, identity } = unlocked;
    return {
      unlocked: true,
      userId,
      x25519: identity.x25519.publicKey,
      ed25519: identity.ed25519.publicKey,
    };
  }

  /** `forgetProject` (see there). */
  async function forgetOne(projectId: string): Promise<boolean> {
    const { userId } = requireUnlocked();
    const kept = await openKeptIndex(userId, projectId);
    const index = kept && ProjectIndex.fromKept(kept.snapshot, kept.deltas);
    indexGenerations.delete(indexKey(userId, projectId));
    const deleted = (await deleteIndexEntries(userId, projectId)) > 0;
    const dropped = deleted && !(index && !index.holdsRows());
    const floors = index?.floorsOnly();
    const device = floors && (await getDeviceKey(userId));
    if (floors && device) {
      const generation = randomGeneration();
      const sealed = await sealIndexPart(device.key, projectId, generation, 0, floors.serialize());
      await putIndexSnapshot({ userId, projectId, part: 0, generation, sealed });
    }
    const project = projects.get(projectId);
    if (project) wipeProject(project);
    projects.delete(projectId);
    return serialized(projectId, async () => {
      const store = await requireTrust();
      const stored = await store.project(projectId);
      if (!stored?.state) return dropped;
      const { root, head } = stored.state;
      await store.saveProject(projectId, {
        state: null,
        alert: stored.alert,
        pin: { root, head },
        ...(stored.resets ? { resets: stored.resets } : {}),
      });
      return true;
    });
  }

  return {
    status,

    /** The slot of this browser's device key for `userId`, if it has one. */
    async deviceSlot(userId: string): Promise<string | null> {
      return (await getDeviceKey(userId))?.slotId ?? null;
    },

    /**
     * Hands over a PRF output from a passkey ceremony (transfer the buffer). The next setup,
     * unlock or `addPasskey` consumes it; `lock` drops it.
     */
    stashPasskeyOutput(credentialId: Uint8Array, output: Uint8Array): void {
      passkey?.output.fill(0);
      passkey = { credentialId, output };
    },

    /** The credential ID of the handed-over passkey output, if any. */
    stashedPasskey(): Uint8Array | null {
      return passkey?.credentialId ?? null;
    },

    /**
     * First-time setup: a new identity, unlocked, whose bundle a device key for this browser (and
     * a handed-over passkey output, if any) opens. Store the returned bundle (`PUT /v1/me/keys`).
     */
    setUp(userId: string): Promise<StoredBundle> {
      return newIdentity(userId);
    },

    /**
     * Starting over, for a person who lost every way to unlock: a new identity as `setUp` makes
     * one, replacing the stored one (`POST /v1/me/keys/start-over`). Admins confirm it by safety
     * code before they share project keys with it again (specs/ygg1 §10, §14.3).
     */
    startOver(userId: string): Promise<StoredBundle> {
      return newIdentity(userId);
    },

    /**
     * Device approval, new device, step 1 (specs/ygg1 §11.6): a request ID and an ephemeral key
     * pair, of which only the commitment leaves the worker for now.
     */
    async askApproval(userId: string): Promise<{ requestId: string; commitment: Uint8Array }> {
      const requestId = uuidv7();
      const privateKey = crypto.getRandomValues(new Uint8Array(32));
      const publicKey = publicKeyOf(privateKey);
      asked.set(requestId, { userId, privateKey, publicKey });
      return { requestId, commitment: await approvalCommitment(userId, requestId, publicKey) };
    },

    /**
     * New device, step 3: the trusted device's nonce arrived; the public key to reveal and the
     * verification code to show. The nonce cannot change afterwards.
     */
    async revealApproval(
      requestId: string,
      nonce: Uint8Array,
    ): Promise<{ publicKey: Uint8Array; code: string }> {
      const request = asked.get(requestId);
      if (!request) throw keyError("no-approval", "this worker did not ask for this approval");
      if (request.nonce && !sameBytes(request.nonce, nonce)) {
        throw keyError("no-approval", "the nonce changed");
      }
      request.nonce = nonce.slice();
      const { userId, publicKey } = request;
      return { publicKey, code: await approvalCode(userId, requestId, publicKey, nonce) };
    },

    /**
     * New device, last step: opens the bundle key the trusted device sealed, unlocks `bundle`
     * with it and adds a device key for this browser. Returns the bundle with its new slot, to
     * store as a change signed from `bundle` (`signBundleChange`).
     */
    async finishApproval(
      bundle: StoredBundle,
      requestId: string,
      wrapped: Uint8Array,
    ): Promise<StoredBundle> {
      const request = asked.get(requestId);
      if (!request?.nonce || request.userId !== bundle.userId) {
        throw keyError("no-approval", "this worker did not reveal a key for this approval");
      }
      const bundleKey = await openApproval(request.privateKey, wrapped, requestId);
      wipeAsked(requestId);
      const { identity } = openBundle(toKeyBundle(bundle), bundleKey);
      if (unlocked) wipeIdentity(unlocked.identity);
      forgetProjects();
      unlocked = { userId: bundle.userId, identity, bundleKey };
      const previous = await getDeviceKey(bundle.userId);
      const slots = bundle.slots.filter((s) => s.id !== previous?.slotId);
      return withSlots(bundle, [...slots, await newDeviceSlot(bundleKey, bundle.userId)]);
    },

    /** Forgets an approval this worker asked for (cancelled or expired). */
    dropApproval(requestId: string): void {
      wipeAsked(requestId);
      answered.delete(requestId);
    },

    /**
     * Device approval, trusted device, step 2: the request's commitment was read; the nonce to
     * send. Needs the keys unlocked, since only this device can approve.
     */
    answerApproval(userId: string, requestId: string, commitment: Uint8Array): Uint8Array {
      if (requireUnlocked().userId !== userId) {
        throw keyError("wrong-bundle", "the request belongs to another account");
      }
      const nonce = crypto.getRandomValues(new Uint8Array(APPROVAL_NONCE_BYTES));
      answered.set(requestId, { userId, commitment: commitment.slice(), nonce });
      return nonce.slice();
    },

    /**
     * Trusted device, step 4: the new device revealed `publicKey`; checks it against the
     * commitment read before the nonce went out and returns the code to compare.
     */
    async checkApproval(requestId: string, publicKey: Uint8Array): Promise<string> {
      const request = answered.get(requestId);
      if (!request) throw keyError("no-approval", "this worker did not answer this approval");
      await checkApprovalCommitment(request.userId, requestId, publicKey, request.commitment);
      request.publicKey = publicKey.slice();
      return approvalCode(request.userId, requestId, publicKey, request.nonce);
    },

    /**
     * Trusted device, step 5, once the person confirmed the codes match: the bundle key sealed
     * to the new device's checked key.
     */
    async approve(bundle: StoredBundle, requestId: string): Promise<Uint8Array> {
      const { bundleKey } = requireUnlocked(bundle);
      const request = answered.get(requestId);
      if (!request?.publicKey) {
        throw keyError("no-approval", "the new device's key has not been checked");
      }
      answered.delete(requestId);
      return sealApproval(request.publicKey, bundleKey, requestId);
    },

    async unlock(bundle: StoredBundle, method: UnlockMethod): Promise<KeyStatus> {
      const opened = await open(bundle, method);
      if (unlocked) wipeIdentity(unlocked.identity);
      forgetProjects();
      unlocked = opened;
      return status();
    },

    /** Adds a device key for this browser, replacing its earlier one. */
    async trustDevice(bundle: StoredBundle): Promise<StoredBundle> {
      const { bundleKey, userId } = requireUnlocked(bundle);
      const previous = await getDeviceKey(userId);
      const slots = bundle.slots.filter((s) => s.id !== previous?.slotId);
      return withSlots(bundle, [...slots, await newDeviceSlot(bundleKey, userId)]);
    },

    /**
     * Sets the data password (specs/ygg1 §11.3): a new password slot for the same bundle key,
     * replacing the earlier one, so changing it re-encrypts nothing and loses nothing.
     */
    async setPassword(bundle: StoredBundle, password: string): Promise<StoredBundle> {
      const { bundleKey } = requireUnlocked(bundle);
      const secret = await stretchPassword(password);
      try {
        const slot = await addSlot(bundleKey, { kind: "password", ...secret });
        return withSlots(bundle, [...bundle.slots.filter((s) => s.kind !== "password"), slot]);
      } finally {
        secret.stretched.fill(0);
      }
    },

    /** Adds a slot for the handed-over passkey output, replacing that passkey's earlier slot. */
    async addPasskey(bundle: StoredBundle): Promise<StoredBundle> {
      const { bundleKey } = requireUnlocked(bundle);
      const output = takePasskeyOutput();
      try {
        const slot = await addSlot(bundleKey, passkeySecret(output));
        const slots = bundle.slots.filter(
          (s) => !(s.kind === "passkey-prf" && sameBytes(s.credentialId, output.credentialId)),
        );
        return withSlots(bundle, [...slots, { ...slot, credentialId: output.credentialId }]);
      } finally {
        output.output.fill(0);
      }
    },

    /**
     * Signs the change from the stored keys `previous` (as read from the server) to `next`
     * (specs/ygg1 §11.5), which the server requires once the identity exists. Both must be this
     * identity's, and `next` must still hold it under this bundle key.
     */
    async signBundleChange(previous: StoredBundle, next: StoredBundle): Promise<Uint8Array> {
      const { identity } = requireUnlocked(next);
      requireUnlocked({ ...previous, sealed: next.sealed });
      return signBundleUpdate(identity.ed25519.privateKey, storedKeys(previous), storedKeys(next));
    },

    /** Deletes this browser's device key for `userId`. */
    forgetDevice,

    /**
     * Where the page fetches the project's log from (`GET …/log?after=`): just before the pinned
     * head, so `syncLog` sees whether the log still holds it. 0 on first contact.
     */
    async logCursor(projectId: string): Promise<number> {
      return cursorOf(await (await requireTrust()).project(projectId));
    },

    /**
     * Verifies the project's log fetched from `after` (every page of it, in order) and keeps the
     * new head. An alert is stored and blocks the project's key operations from then on; but in an
     * open project a history that went back, as after a restore from a backup, is `log-stale`,
     * and then read again from `seq` 1 and pinned in its place if it verifies (YGG1 1.15).
     *
     * Syncs of a project run one at a time, and `after` must still be the cursor: a fetch that
     * started before another sync (in this tab or another) moved the head is `log-stale`, never a
     * rollback.
     */
    syncLog(projectId: string, after: number, entries: readonly LogEntryBytes[]) {
      return serialized(projectId, () => sync(projectId, after, entries));
    },

    /**
     * Opens a visitor's key to a demo project (`GET …/visit`, spec §9), checking it against the
     * epoch public keys the server sent with it: a visitor reads no log (its invitation records
     * name members' emails), so in place of a verified state it holds the server's word, as
     * everything in an open project is. Nothing is pinned or kept on the device, and nothing can
     * be sealed or signed with it. A later `syncLog` (the visitor became a member) starts afresh.
     */
    async openVisit(projectId: string, visit: Visit): Promise<LogStatus> {
      const { identity } = requireUnlocked();
      const epochs = new Map(
        visit.epochs.map((entry) => [
          entry.epoch,
          { publicKey: entry.publicKey, recordHash: new Uint8Array(32) },
        ]),
      );
      const keys = await openEpochChain(projectId, identity.x25519.privateKey, visit.wrap, epochs);
      const state: LogState = {
        projectId,
        root: visit.root,
        head: { seq: 0, hash: new Uint8Array(32) },
        members: new Map(),
        formerMembers: new Map(),
        retiredKeys: new Map(),
        formerAdmins: new Map(),
        invitations: new Map(),
        processors: new Map(),
        epochs,
        epoch: visit.epoch,
        manifest: visit.manifest,
        escrow: visit.escrow,
        escrowSigner: null,
      };
      const previous = projects.get(projectId);
      if (previous) wipeProject(previous);
      const trust: ProjectTrust = { state, alert: null, history: [] };
      projects.set(projectId, {
        trust,
        keys,
        secrets: new Map(),
        verifiedAssets: new Set(),
        verifiedOutputs: new Map(),
        annotationFloors: new Map(),
        epochSeen: { highest: 0 },
        visitor: true,
      });
      return statusOf(trust);
    },

    /**
     * Opens the caller's wrap and its chain (`GET …/wrap`), checking every key against the
     * verified log. Returns the epochs whose keys this worker now holds.
     */
    async openWrap(projectId: string, wrap: EpochWrap): Promise<number[]> {
      const { identity } = requireUnlocked();
      const project = requireProject(projectId);
      const keys = await openEpochChain(
        projectId,
        identity.x25519.privateKey,
        wrap,
        project.trust.state.epochs,
      );
      // The keys are replaced and the revision floors reset, as before; what this worker
      // verified against the same log (processors' outputs, asset headers) still holds. Wiping
      // that made a job's grant refuse the processor outputs its scope had just verified, since
      // creating a job reads the wrap again (stacked processors, contracts 1.34.0).
      dropKeys(project);
      project.annotationFloors.clear();
      for (const [epoch, key] of keys) project.keys.set(epoch, key);
      return [...keys.keys()].sort((a, b) => a - b);
    },

    /**
     * Opens a member's context-bound small object of the project encrypted under `epoch`; with
     * `minRevision`, an older revision is `rejected`.
     */
    async openSmall(
      projectId: string,
      epoch: number,
      object: ProjectObject,
      sealed: Uint8Array,
      options: OpenBoundOptions = {},
    ): Promise<Uint8Array> {
      const project = requireProject(projectId);
      const ref = bound(projectId, object);
      const key = deriveObjectKey(await secretOf(projectId, project, epoch), object.objectId);
      try {
        return openBoundObject(key, sealed, ref, options);
      } finally {
        key.fill(0);
      }
    },

    /** Seals a member's context-bound small object of the project under the current epoch. */
    async sealSmall(
      projectId: string,
      object: ProjectObject,
      plaintext: Uint8Array,
    ): Promise<{ epoch: number; sealed: Uint8Array }> {
      const project = requireProject(projectId);
      const ref = bound(projectId, object);
      const epoch = sealingEpoch(project);
      const key = deriveObjectKey(await secretOf(projectId, project, epoch), object.objectId);
      try {
        return { epoch, sealed: sealBoundObject(key, plaintext, ref) };
      } finally {
        key.fill(0);
      }
    },

    /**
     * Seals revision `revision` of annotation `annotationId`'s payload under the current epoch,
     * bound to its target and task ref (§4.1), and signs it as this member (YGG1 1.7 §6.5) over
     * the verified log's root: the consensus rule (null for a reader's annotation) and the
     * annotations it names as derived from are part of what is signed.
     */
    async sealAnnotation(
      projectId: string,
      annotation: AnnotationToSeal,
      plaintext: Uint8Array,
    ): Promise<SealedAnnotation> {
      const { identity, userId } = requireUnlocked();
      const project = requireProject(projectId);
      const context = { type: "annotation-payload", ...annotation.context } as const;
      const ref = bound(projectId, {
        context,
        objectId: annotation.annotationId,
        revision: annotation.revision,
      });
      const epoch = sealingEpoch(project);
      const key = deriveObjectKey(
        await secretOf(projectId, project, epoch),
        annotation.annotationId,
      );
      let sealed: Uint8Array;
      try {
        sealed = sealBoundObject(key, plaintext, ref);
      } finally {
        key.fill(0);
      }
      const signature = signAnnotation(identity.ed25519.privateKey, {
        root: project.trust.state.root,
        signer: userId,
        author: annotation.author ?? userId,
        annotationId: annotation.annotationId,
        revision: annotation.revision,
        epoch,
        context: { ...annotation.context, projectId },
        consensus: annotation.consensus,
        derivedFrom: annotation.derivedFrom,
        payload: sealed,
      });
      return { epoch, sealed, signedBy: { user: userId, signature } };
    },

    /**
     * Decrypts the `enc_meta` of rows of one kind (`entity-meta-v1`). A row that fails to open
     * or validate comes back with its error and never fails the others.
     */
    async openRows(
      projectId: string,
      kind: RowKind,
      rows: readonly EncryptedRow[],
    ): Promise<OpenedRow[]> {
      const project = requireProject(projectId);
      return openRows(
        projectId,
        kind,
        rows,
        (ref) => objectKey(projectId, project, ref),
        verifierOf(project),
        // A derived series' (or its asset's) key, verified: grantable to a later job (§39).
        (id, epoch, sealedKey, signer) =>
          project.verifiedOutputs.set(outputKey(id, epoch, sealedKey), { signer, epoch }),
      );
    },

    /**
     * Decrypts annotation payloads of the project (`annotation/payload-v1`), with derived or
     * sealed keys; processors' only with the signature of a processor the log registered. One
     * that fails to open, verify or validate comes back with its error.
     */
    async openAnnotations(
      projectId: string,
      items: readonly EncryptedPayload[],
    ): Promise<OpenedPayload[]> {
      const project = requireProject(projectId);
      const opened = await openPayloads(
        projectId,
        items,
        (ref) => objectKey(projectId, project, ref),
        verifierOf(project),
        project.annotationFloors,
        // A visitor has no log to check members' signatures against: what a demo project
        // publishes is the server's word (spec §9), and the server leaves the signatures out.
        project.visitor
          ? undefined
          : (claim, signature) => verifyAnnotation(project.trust.state, claim, signature),
      );
      // A processor's payload that opened had its signature verified: its key may be granted.
      items.forEach((item, i) => {
        const result = opened[i];
        const { epoch, sealedKey } = item.payload;
        if (result && "signer" in result && result.signer && sealedKey) {
          project.verifiedOutputs.set(outputKey(item.id, epoch, fromBase64(sealedKey)), {
            signer: result.signer,
            epoch,
          });
        }
      });
      return opened;
    },

    /**
     * Decrypts past revisions of members' annotations that the caller asked for by number (an
     * item's history, `annotate/history.ts`), checked as `openAnnotations` checks them but outside
     * the revision floors: the payload is bound to the revision it is asked as, so the server
     * cannot pass one revision off as another, and opening an old one neither fails on nor lowers
     * the floor of what this reader has seen as current.
     */
    async openAnnotationRevisions(
      projectId: string,
      items: readonly EncryptedPayload[],
    ): Promise<OpenedPayload[]> {
      const project = requireProject(projectId);
      const opened = await openPayloads(
        projectId,
        items,
        (ref) => objectKey(projectId, project, ref),
        verifierOf(project),
        new Map(),
        (claim, signature) => verifyAnnotation(project.trust.state, claim, signature),
      );
      // Members' revisions only: a processor's output is granted from its current one.
      return opened.map((result, i) =>
        items[i]?.writer === "member"
          ? result
          : { id: result.id, revision: result.revision, error: "rejected" },
      );
    },

    /**
     * Keeps `text` on this device as the draft of annotation `annotationId`, sealed under the
     * annotation's key derived for the current epoch (specs/ygg1 §10.4).
     */
    async saveAnnotationDraft(projectId: string, annotationId: string, text: string) {
      const { userId } = requireUnlocked();
      const project = requireProject(projectId);
      const { epoch } = project.trust.state;
      await draftsOf(userId, projectId, project).write(annotationId, epoch, text);
    },

    /**
     * The annotation drafts kept on this device for the project. A draft that does not open
     * comes back with its error (`no-epoch-key` while its epoch's key is not held).
     */
    async loadAnnotationDrafts(projectId: string): Promise<OpenedDraft[]> {
      const { userId } = requireUnlocked();
      const project = requireProject(projectId);
      return draftsOf(userId, projectId, project).readAll();
    },

    async deleteAnnotationDraft(projectId: string, annotationId: string): Promise<void> {
      const { userId } = requireUnlocked();
      const project = requireProject(projectId);
      await draftsOf(userId, projectId, project).remove(annotationId);
    },

    /**
     * Keeps `plaintext` on this device as annotation `annotationId`'s labelmap draft, sealed
     * under the key of asset `assetId` (the asset its upload will take) derived for the current
     * epoch (specs/ygg1 §10.5). Replaces the annotation's previous draft.
     */
    async saveLabelmapDraft(
      projectId: string,
      annotationId: string,
      assetId: string,
      plaintext: Uint8Array,
    ): Promise<void> {
      const { userId } = requireUnlocked();
      const project = requireProject(projectId);
      const { epoch } = project.trust.state;
      try {
        await maskDraftsOf(userId, projectId, project).write(
          annotationId,
          assetId,
          epoch,
          plaintext,
        );
      } finally {
        plaintext.fill(0);
      }
    },

    /**
     * The labelmap drafts kept on this device for the project, with their plaintext (buffers
     * transferred). A draft that does not open comes back with its error.
     */
    async loadLabelmapDrafts(projectId: string): Promise<OpenedLabelmapDraft[]> {
      const { userId } = requireUnlocked();
      const project = requireProject(projectId);
      const opened = await maskDraftsOf(userId, projectId, project).readAll();
      return transfer(
        opened,
        opened.flatMap((entry) => ("plaintext" in entry ? [entry.plaintext.buffer] : [])),
      );
    },

    /** Deletes annotation `annotationId`'s labelmap draft (only `assetId`'s, when given). */
    async deleteLabelmapDraft(
      projectId: string,
      annotationId: string,
      assetId?: string,
    ): Promise<void> {
      const { userId } = requireUnlocked();
      const project = requireProject(projectId);
      await maskDraftsOf(userId, projectId, project).remove(annotationId, assetId);
    },

    /**
     * Keeps a sealed process log batch on this device until the server has it (spec §12;
     * `logBatches.ts`): ciphertext only, replacing the batch kept under the same ID.
     */
    async keepLogBatch(projectId: string, batch: KeptLogBatch): Promise<void> {
      const { userId } = requireUnlocked();
      await logBatches(userId, projectId).keep(batch);
    },

    /** The sealed process log batches kept on this device for the project, oldest first. */
    async keptLogBatches(projectId: string): Promise<KeptLogBatch[]> {
      const { userId } = requireUnlocked();
      return logBatches(userId, projectId).readAll();
    },

    async forgetLogBatch(projectId: string, id: string): Promise<void> {
      const { userId } = requireUnlocked();
      await logBatches(userId, projectId).remove(id);
    },

    /**
     * Checks processors' assets (`sealed`) before their keys are granted to a job or an export
     * (review finding R1-L7): each `header` is the container's first 37 bytes, and the signature
     * of a processor the log registered must cover the sealed key and that header (§6.2), as
     * before a member reads one; with `writer`, that processor's (review finding R2-I2). One
     * that fails keeps its error; a member's asset (`derived`) needs no check.
     */
    async verifyOutputs(
      projectId: string,
      assets: readonly {
        readonly asset: ObjectKeyRef;
        readonly header: Uint8Array;
        /** The processor whose verified payload names the asset, if a processor's does. */
        readonly writer?: string;
      }[],
    ): Promise<({ readonly id: string } | { readonly id: string; readonly error: string })[]> {
      const project = requireProject(projectId);
      return Promise.all(
        assets.map(async ({ asset, header, writer }) => {
          try {
            await assetHeader(asset, header);
            const signer = verifyAsset(asset, header, verifierOf(project), writer);
            if (signer && asset.sealedKey) {
              project.verifiedOutputs.set(outputKey(asset.id, asset.epoch, asset.sealedKey), {
                signer,
                epoch: asset.epoch,
              });
            }
            return { id: asset.id };
          } catch (error) {
            return { id: asset.id, error: errorCode(error) };
          }
        }),
      );
    },

    /**
     * The plaintext of consecutive chunks of an asset from chunk `first`: `header` is the
     * container's first 37 bytes and `sealed` a Range read from the start of chunk `first`
     * holding whole chunks. Every chunk is authenticated; the result's buffer is transferred.
     */
    async decryptChunks(
      projectId: string,
      asset: ObjectKeyRef,
      header: Uint8Array,
      first: number,
      sealed: Uint8Array,
    ): Promise<Uint8Array<ArrayBuffer>> {
      const project = requireProject(projectId);
      const parsed = await assetHeader(asset, header);
      if (asset.keyMode === "sealed") {
        // A processor's output: its signature over the sealed key and this header (§6.2).
        const seen = [
          asset.id,
          asset.sealedKey,
          asset.signature,
          asset.statementHash,
          header.subarray(0, 37),
        ]
          .map((part) => (typeof part === "string" ? part : hex(part ?? new Uint8Array())))
          .join(":");
        if (!project.verifiedAssets.has(seen)) {
          const signer = verifyAsset(asset, header, verifierOf(project));
          project.verifiedAssets.add(seen);
          if (signer && asset.sealedKey) {
            project.verifiedOutputs.set(outputKey(asset.id, asset.epoch, asset.sealedKey), {
              signer,
              epoch: asset.epoch,
            });
          }
        }
      }
      const key = await objectKey(projectId, project, asset);
      try {
        const plaintext = decryptChunks(key, asset.id, parsed, first, sealed);
        return transfer(plaintext, [plaintext.buffer]);
      } finally {
        key.fill(0);
      }
    },

    /**
     * A new asset of the project under the current epoch (derived key): its container header,
     * size and SHA-256, for the upload slot, and `seal`, the handle `encryptChunks` takes.
     * `plaintext` comes back, transferred. The worker keeps the header it made and a hash of each
     * chunk's plaintext under that handle, so ranges are sealed again only from the same plaintext
     * (G2-L1): the page never hands the worker a header to seal under.
     */
    async sealAsset(
      projectId: string,
      assetId: string,
      plaintext: Uint8Array<ArrayBuffer>,
    ): Promise<SealedAsset & { epoch: number; seal: number; plaintext: Uint8Array<ArrayBuffer> }> {
      const project = requireProject(projectId);
      const epoch = sealingEpoch(project);
      const key = await objectKey(projectId, project, { id: assetId, epoch, keyMode: "derived" });
      try {
        const { seal, ...sealed } = await sealAsset(key, assetId, epoch, plaintext);
        const handle = nextSeal++;
        seals.set(handle, { ...seal, projectId, epoch });
        return transfer({ ...sealed, epoch, seal: handle, plaintext }, [plaintext.buffer]);
      } finally {
        key.fill(0);
      }
    },

    /**
     * Sealed chunks from chunk `first` of the container `sealAsset` made under handle `seal`:
     * `plaintext` is exactly their plaintext, the same bytes that were sealed (refused otherwise,
     * `invalid-argument`). The result's buffer is transferred.
     */
    async encryptChunks(
      projectId: string,
      seal: number,
      first: number,
      plaintext: Uint8Array,
    ): Promise<Uint8Array<ArrayBuffer>> {
      const project = requireProject(projectId);
      const kept = seals.get(seal);
      if (!kept || kept.projectId !== projectId) {
        throw new Ygg1Error("invalid-argument", "no asset was sealed under this handle");
      }
      const key = await objectKey(projectId, project, {
        id: kept.assetId,
        epoch: kept.epoch,
        keyMode: "derived",
      });
      try {
        const sealed = await encryptChunks(key, kept, first, plaintext);
        return transfer(sealed, [sealed.buffer]);
      } finally {
        key.fill(0);
      }
    },

    /** Forgets the asset sealed under handle `seal`: its upload is done (`encryptChunks`). */
    async releaseAsset(seal: number): Promise<void> {
      seals.delete(seal);
    },

    /**
     * Keeps the page's decrypted index of a project on this device as a new snapshot, sealed
     * under the device key (specs/ygg1 §10.3); the deltas of the old one are deleted. Returns the
     * bytes written, or null, storing nothing, on an untrusted device.
     */
    async saveIndex(projectId: string, snapshot: Uint8Array): Promise<number | null> {
      const { userId } = requireUnlocked();
      requireProject(projectId);
      const device = await getDeviceKey(userId);
      if (!device) return null;
      const generation = randomGeneration();
      const sealed = await sealIndexPart(device.key, projectId, generation, 0, snapshot);
      await putIndexSnapshot({ userId, projectId, part: 0, generation, sealed });
      indexGenerations.set(indexKey(userId, projectId), {
        generation,
        parts: 1,
        snapshotBytes: sealed.length,
        deltaBytes: 0,
      });
      return sealed.length;
    },

    /**
     * Adds what a sync changed (`ProjectIndex.takeDelta`) on top of the kept snapshot. Returns
     * the bytes written; `snapshot` when the page must save a whole snapshot instead (nothing
     * kept yet in this worker, another tab wrote meanwhile, or the deltas outgrew half of the
     * snapshot); null on an untrusted device.
     */
    async saveIndexDelta(
      projectId: string,
      delta: Uint8Array,
    ): Promise<number | "snapshot" | null> {
      const { userId } = requireUnlocked();
      requireProject(projectId);
      const device = await getDeviceKey(userId);
      if (!device) return null;
      const key = indexKey(userId, projectId);
      const known = indexGenerations.get(key);
      if (!known || known.parts >= MAX_INDEX_PARTS) return "snapshot";
      const { generation, parts } = known;
      const sealed = await sealIndexPart(device.key, projectId, generation, parts, delta);
      if (known.deltaBytes + sealed.length > known.snapshotBytes / 2) return "snapshot";
      if (!(await addIndexDelta({ userId, projectId, part: parts, generation, sealed }))) {
        indexGenerations.delete(key);
        return "snapshot";
      }
      indexGenerations.set(key, {
        ...known,
        parts: parts + 1,
        deltaBytes: known.deltaBytes + sealed.length,
      });
      return sealed.length;
    },

    /**
     * The index kept on this device: its snapshot and the deltas to apply on it, in order; null
     * when nothing is kept. Parts that do not open, or do not form one generation in order, are
     * all deleted.
     */
    async loadIndex(projectId: string): Promise<KeptIndex | null> {
      const { userId } = requireUnlocked();
      requireProject(projectId);
      const kept = await openKeptIndex(userId, projectId);
      return kept && transfer(kept, [kept.snapshot.buffer, ...kept.deltas.map((d) => d.buffer)]);
    },

    /** Deletes the kept index of a project (the project went away, or its index is reset). */
    async dropIndex(projectId: string): Promise<void> {
      const { userId } = requireUnlocked();
      indexGenerations.delete(indexKey(userId, projectId));
      await deleteIndexEntries(userId, projectId);
    },

    /**
     * Forgets a project that answered 404 (the member left or was removed, or it was deleted):
     * deletes its index cache and its replayed log state, keeping only the pinned root and head
     * (and an alert, if one stands), and the index's revision floors (G2-M4), so that a return is
     * checked against them. Returns whether anything was deleted.
     */
    async forgetProject(projectId: string): Promise<boolean> {
      return forgetOne(projectId);
    },

    /**
     * Forgets, as `forgetProject` does, every project whose index this browser keeps but that
     * `listed` (the projects list, all of it) no longer names: a project left or
     * removed without being visited again no longer keeps its decrypted index here. Floors,
     * pinned roots and heads stay. Returns the projects forgotten.
     */
    async forgetUnlisted(listed: readonly string[]): Promise<string[]> {
      const { userId } = requireUnlocked();
      const keep = new Set(listed);
      const forgotten: string[] = [];
      for (const projectId of await cachedProjectIds(userId)) {
        if (keep.has(projectId)) continue;
        const kept = await openKeptIndex(userId, projectId);
        const index = kept && ProjectIndex.fromKept(kept.snapshot, kept.deltas);
        // Already forgotten: only its floors are kept.
        if (index && !index.holdsRows()) continue;
        await forgetOne(projectId);
        forgotten.push(projectId);
      }
      return forgotten;
    },

    /**
     * The project's key changes this browser replayed, with their signers, and its trust resets.
     * Readable while an alert stands (what was verified before it).
     */
    async keyHistory(projectId: string): Promise<KeyHistory> {
      const stored = await (await requireTrust()).project(projectId);
      return { changes: stored?.history ?? [], resets: stored?.resets ?? [] };
    },

    /**
     * Clears the alert of a project after the member compared a project safety code with an
     * admin (specs/ygg1 §14.2, §15.1): `entries` is the whole log from `seq` 1, replayed as a
     * first contact; the admin (`userId`, as the server lists them) must be an admin of that
     * log, and `code` the project safety code of the member's keys and the admin's keys over
     * that log's root, as the admin's app shows it over the root it pinned.
     * Then the root and head are pinned again and the reset is recorded on this device. A
     * mismatched code (`safety-code-mismatch`) changes nothing: the project stays blocked.
     */
    resetTrust(
      projectId: string,
      entries: readonly LogEntryBytes[],
      admin: { readonly userId: string; readonly email?: string; readonly code: string },
    ): Promise<LogStatus> {
      return serialized(projectId, () => reset(projectId, entries, admin));
    },

    /**
     * The project safety code (§15.1) of the unlocked identity and a member of the verified
     * log, over the root this browser pinned for the project. With `admin`, the member must be
     * an admin there: the invitee's side of a comparison (the Projects page).
     */
    async memberSafetyCode(
      projectId: string,
      userId: string,
      options: { readonly admin?: boolean } = {},
    ): Promise<string> {
      const { state } = requireProject(projectId).trust;
      const member = state.members.get(userId);
      if (!member) throw keyError("record-refused", "not a member of the verified log");
      if (options.admin && member.role !== "admin") {
        throw keyError("record-refused", "not an admin of the verified log");
      }
      return safetyCodeWith(state.root, member);
    },

    /**
     * Starts the project's log: the creator's `genesis` record over their identity keys. Refused
     * once this browser has verified a log of the project.
     */
    async signGenesis(projectId: string): Promise<SignedByMe> {
      const { identity, userId } = requireUnlocked();
      if (projects.has(projectId) || (await (await requireTrust()).project(projectId))) {
        throw keyError("record-refused", "the project's log has started");
      }
      const record = {
        type: "genesis",
        x25519: identity.x25519.publicKey,
        ed25519: identity.ed25519.publicKey,
        projectId,
        seq: 1,
        previous: new Uint8Array(32),
        signer: userId,
      } as const;
      return { ...signRecord(identity.ed25519.privateKey, record), signer: userId };
    },

    /**
     * Keys the project: epoch 1 signed on the verified head and wrapped to the log's members.
     *
     * For an end-to-end encrypted project (`e2e`) the log must be this account's own: founded with
     * these keys, with no other member and no server key (§14.2, 1.16). A server that started the
     * history itself, or named its key in it, would otherwise be given the project key here. For a
     * `server` one the log must name the server's key, so that neither kind is keyed as the other.
     */
    async createFirstEpoch(projectId: string, kind: "server" | "e2e"): Promise<FirstEpoch> {
      const { identity, userId } = requireUnlocked();
      const { state } = requireProject(projectId).trust;
      if (state.epoch !== 0) throw keyError("record-refused", "the project is keyed already");
      const me = state.members.get(userId);
      const mine =
        state.members.size === 1 &&
        !!me &&
        sameBytes(me.x25519, identity.x25519.publicKey) &&
        sameBytes(me.ed25519, identity.ed25519.publicKey);
      if (kind === "e2e" && (!mine || state.escrow || state.escrowSigner)) {
        throw keyError("not-the-founder", "someone else started this history, or it names a key");
      }
      if (kind === "server" && !state.escrow) {
        throw keyError("not-the-founder", "the history names no key of the server");
      }
      const key = createProjectEpoch();
      try {
        const epoch = await signOnHead(projectId, state, {
          type: "epoch",
          epoch: key.epoch,
          publicKey: key.publicKey,
        });
        return { record: epoch.signed, ...(await wrapsFor(projectId, epoch.state, key)) };
      } finally {
        key.privateKey.fill(0);
      }
    },

    /** This identity's draft of `kind` for the project, or null (§10.2, `drafts.ts`). */
    async loadDraft(kind: DraftKind, projectId: string): Promise<string | null> {
      return (await requireDrafts()).read(kind, projectId);
    },

    /** Stores `text` as the project's draft of `kind`, encrypted under the draft-store key. */
    async saveDraft(kind: DraftKind, projectId: string, text: string): Promise<void> {
      await (await requireDrafts()).write(kind, projectId, text);
    },

    async deleteDraft(kind: DraftKind, projectId: string): Promise<void> {
      await (await requireDrafts()).remove(kind, projectId);
    },

    /**
     * Checks a manifest version's exact `text` as the server served it against the verified log
     * (G2-M7): the log's latest `manifest` record must name `version` and the SHA-256 of the
     * text's UTF-8 bytes. `log-behind` when the log replayed so far has not reached `version`
     * (sync it and ask again); `manifest-mismatch` for another text, or a version older than the
     * log's latest (the page's project row is stale, or the server rolled it back).
     */
    async checkManifest(
      projectId: string,
      version: number,
      text: string,
    ): Promise<"verified" | "log-behind"> {
      const { manifest } = requireProject(projectId).trust.state;
      const latest = manifest?.version ?? 0;
      if (version > latest) return "log-behind";
      if (!manifest || version < latest) {
        throw keyError("manifest-mismatch", `version ${version} is not the log's latest manifest`);
      }
      const bytes = new TextEncoder().encode(text);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      if (!sameBytes(digest, manifest.sha256)) {
        throw keyError("manifest-mismatch", "the manifest text is not the one the log records");
      }
      return "verified";
    },

    /**
     * Checks a pipeline version's exact `text` against the verified log (YGG1 1.14), as
     * `checkManifest` checks a manifest's: `log-behind` while the replayed log has not reached
     * `version`; `pipeline-mismatch` for another text or an older version than the log's latest.
     */
    async checkPipeline(
      projectId: string,
      version: number,
      text: string,
    ): Promise<"verified" | "log-behind"> {
      const { pipeline } = requireProject(projectId).trust.state;
      const latest = pipeline?.version ?? 0;
      if (version > latest) return "log-behind";
      if (!pipeline || version < latest) {
        throw keyError("pipeline-mismatch", `version ${version} is not the log's latest pipeline`);
      }
      const bytes = new TextEncoder().encode(text);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      if (!sameBytes(digest, pipeline.sha256)) {
        throw keyError("pipeline-mismatch", "the pipeline text is not the one the log records");
      }
      return "verified";
    },

    /** Signs an invitation, a role change, a manifest or pipeline version on the verified head. */
    async signLogRecord(projectId: string, body: AdminRecordBody): Promise<SignedByMe> {
      return (await signOnHead(projectId, requireProject(projectId).trust.state, body)).signed;
    },

    /**
     * Makes the project open, not end-to-end encrypted (YGG1 1.10): an `escrow` record naming
     * the server's escrow key `x25519`, on the verified head. Only before the first epoch, and
     * for good; from then on every epoch key is also wrapped to that key (`wrapsFor`).
     */
    async signEscrow(projectId: string, x25519: Uint8Array): Promise<SignedByMe> {
      const { state } = requireProject(projectId).trust;
      if (state.epoch !== 0) throw keyError("record-refused", "the project is keyed already");
      if (state.escrow) throw keyError("record-refused", "the project is open already");
      return (await signOnHead(projectId, state, { type: "escrow", x25519 })).signed;
    },

    /**
     * Makes the server an admin of an open project's log (YGG1 1.16): an invitation as admin and
     * the binding of the keys the log's own `escrow` and `escrow-signer` records name, in order,
     * on the verified head. A log without an `escrow-signer` record (before 1.11) first names the
     * server's Ed25519 key `ed25519`, the only thing taken from the server here. Refused unless
     * the log this browser verified has an `escrow` record, whatever the server says of the
     * project: an end-to-end encrypted one never has the server as a member.
     */
    async signServerAdmin(projectId: string, ed25519: Uint8Array): Promise<SignedByMe[]> {
      const verified = requireProject(projectId).trust.state;
      const { escrow, escrowSigner } = verified;
      if (!escrow) throw keyError("record-refused", "the project is end-to-end encrypted");
      if (serverIsAdmin(verified)) throw keyError("record-refused", "the server is an admin");
      const records: SignedByMe[] = [];
      let state = verified;
      const sign = async (body: RecordBody) => {
        const next = await signOnHead(projectId, state, body);
        records.push(next.signed);
        state = next.state;
      };
      if (!escrowSigner) await sign({ type: "escrow-signer", ed25519 });
      const invitationId = uuidv7();
      await sign({ type: "invitation", invitationId, email: SERVER_LABEL, role: "admin" });
      await sign({
        type: "member-key",
        userId: projectId,
        invitationId,
        x25519: escrow,
        ed25519: escrowSigner ?? ed25519,
      });
      return records;
    },

    /** Whether the project key may be wrapped to `candidate` without asking (see `KeyReview`). */
    async reviewKey(projectId: string, candidate: KeyCandidate): Promise<KeyReview> {
      return review(requireProject(projectId), candidate);
    },

    /**
     * Binds `candidate`'s keys with a `member-key` record and wraps the current epoch key to
     * them. Keys that are not `auto` need `confirmed`: the admin compared the safety code, or, with
     * `withoutCode`, says it was them. The latter only in a project the verified log makes open,
     * whose server could bind the keys itself: elsewhere the code is what rules out other keys.
     */
    async admitMember(
      projectId: string,
      candidate: KeyCandidate,
      { confirmed, withoutCode = false }: { confirmed: boolean; withoutCode?: boolean },
    ): Promise<Admission> {
      const project = requireProject(projectId);
      const verdict = await review(project, candidate);
      if (verdict.kind === "bound" || verdict.kind === "unknown") {
        throw keyError("record-refused", `nothing to admit: the keys are ${verdict.kind}`);
      }
      const enough = confirmed && (!withoutCode || !!project.trust.state.escrow);
      if (verdict.kind === "confirm" && !enough) {
        throw keyError("confirmation-required", "compare the safety code first");
      }
      const key = currentKey(project);
      const { state } = project.trust;
      const { signed } = await signOnHead(projectId, state, {
        type: "member-key",
        userId: candidate.userId,
        invitationId: state.members.has(candidate.userId) ? null : candidate.invitationId,
        x25519: candidate.x25519,
        ed25519: candidate.ed25519,
      });
      const wrapped = await wrapEpochKeyFor(projectId, key, candidate.x25519);
      return { record: signed, wrap: { epoch: key.epoch, key: wrapped } };
    },

    /**
     * Removes someone, as the verified log knows them. A member: a `removal` record, then the
     * next epoch (§12.5) signed on top of it, with the chain entry and wraps to the recipients
     * that remain; in an open project (the verified log's `escrow` record, YGG1 1.11), whose key
     * the server holds anyway, the removal alone. Someone only invited: the removal of the
     * pending invitation, no rotation.
     */
    async removeMember(
      projectId: string,
      { userId, invitationId }: { userId: string; invitationId: string | null },
    ): Promise<Removal> {
      const project = requireProject(projectId);
      const { state } = project.trust;
      if (!state.members.has(userId)) {
        const pending = invitationId && state.invitations.get(invitationId)?.status === "pending";
        if (!pending) throw keyError("record-refused", "neither a member nor a pending invitation");
        const removal = { type: "removal", subjectId: invitationId } as const;
        return { removal: (await signOnHead(projectId, state, removal)).signed, rotation: null };
      }
      const key = currentKey(project);
      const removal = await signOnHead(projectId, state, { type: "removal", subjectId: userId });
      if (state.escrow) return { removal: removal.signed, rotation: null };
      const { next, chainEntry } = await rotateEpoch(projectId, key);
      try {
        const epoch = await signOnHead(projectId, removal.state, {
          type: "epoch",
          epoch: next.epoch,
          publicKey: next.publicKey,
        });
        const wraps = await wrapsFor(projectId, epoch.state, next);
        return {
          removal: removal.signed,
          rotation: { record: epoch.signed, chain: chainEntry.key, ...wraps },
        };
      } finally {
        next.privateKey.fill(0);
      }
    },

    /**
     * The next epoch on its own (§12.5), signed on the verified log's head with the chain entry
     * and a wrap per recipient: what an admin's client offers after a confirmed key change,
     * since the member's old X25519 key still opens the current epoch's wrap (YGG1 1.3 §14.3,
     * review finding R1-L3).
     */
    async rotateProjectKey(projectId: string): Promise<Rotation> {
      const project = requireProject(projectId);
      const key = currentKey(project);
      const { next, chainEntry } = await rotateEpoch(projectId, key);
      try {
        const epoch = await signOnHead(projectId, project.trust.state, {
          type: "epoch",
          epoch: next.epoch,
          publicKey: next.publicKey,
        });
        const wraps = await wrapsFor(projectId, epoch.state, next);
        return { record: epoch.signed, chain: chainEntry.key, ...wraps };
      } finally {
        next.privateKey.fill(0);
      }
    },

    /**
     * Removes a processor of the verified log: a `removal` record and, for full-project access,
     * the next epoch signed on top of it, wrapped to the recipients that remain.
     */
    async removeProcessor(projectId: string, processorId: string): Promise<Removal> {
      const project = requireProject(projectId);
      const { state } = project.trust;
      const entry = processorOf(state, processorId);
      const removal = await signOnHead(projectId, state, {
        type: "removal",
        subjectId: processorId,
      });
      if (entry.access !== "full-project") return { removal: removal.signed, rotation: null };
      const key = currentKey(project);
      const { next, chainEntry } = await rotateEpoch(projectId, key);
      try {
        const epoch = await signOnHead(projectId, removal.state, {
          type: "epoch",
          epoch: next.epoch,
          publicKey: next.publicKey,
        });
        const wraps = await wrapsFor(projectId, epoch.state, next);
        return {
          removal: removal.signed,
          rotation: { record: epoch.signed, chain: chainEntry.key, ...wraps },
        };
      } finally {
        next.privateKey.fill(0);
      }
    },

    /**
     * The current epoch key wrapped to a processor with full-project access, to the X25519 key
     * its registration in the verified log names (`POST …/processors/{id}/wrap`).
     */
    async wrapForProcessor(
      projectId: string,
      processorId: string,
    ): Promise<{ epoch: number; key: Uint8Array }> {
      const project = requireProject(projectId);
      const { state } = project.trust;
      const entry = processorOf(state, processorId, "full-project");
      const key = currentKey(project);
      return {
        epoch: key.epoch,
        key: await wrapEpochKeyForProcessor(projectId, key, entry.x25519, state.root),
      };
    },

    /**
     * Grants a per-job processor the keys of a job's input objects (specs/ygg1 §6.1): each
     * object key, derived or opened, sealed to the processor's registered X25519 key for the
     * epoch of the object's key (`bound-object-key-grant`). Never to an export worker, whose
     * grants are bound to one export (`grantExportKeys`).
     */
    async grantKeys(
      projectId: string,
      processorId: string,
      objects: readonly ObjectKeyRef[],
    ): Promise<Grant[]> {
      const project = requireProject(projectId);
      const { state } = project.trust;
      const entry = jobProcessorOf(state, processorId, "per-job");
      checkGrantable(project, objects);
      return grantKeys(entry.x25519, state.root, objects, (ref) =>
        objectKey(projectId, project, ref),
      );
    },

    /**
     * Grants an export worker the keys of an export's inputs for that export only
     * (`export-key-grant`, YGG1 1.2 §6.1; review findings G2-H2, G2-M5): the registration must
     * be an export worker (entry `export`) of the verified log, and `exportId` the ID this
     * client chose for the export. A grant does not open in any other export.
     */
    async grantExportKeys(
      projectId: string,
      workerId: string,
      exportId: string,
      objects: readonly ObjectKeyRef[],
    ): Promise<Grant[]> {
      const project = requireProject(projectId);
      const { state } = project.trust;
      const entry = exportWorkerOf(state, workerId);
      checkGrantable(project, objects);
      return grantKeys(
        entry.x25519,
        state.root,
        objects,
        (ref) => objectKey(projectId, project, ref),
        exportId,
      );
    },

    /**
     * Job `jobId`'s parameters (JSON text bytes) under their derived key, bound to the job
     * (`bound-job-parameters`, YGG1 1.2 §4.2) and granted to the processor. `jobId` is the
     * UUIDv7 the client chose and sends with the job.
     */
    async sealJobParameters(
      projectId: string,
      processorId: string,
      jobId: string,
      plaintext: Uint8Array,
    ): Promise<GrantedParameters> {
      const project = requireProject(projectId);
      const { state } = project.trust;
      const entry = jobProcessorOf(state, processorId);
      return sealParameters(
        entry.x25519,
        state.root,
        sealingEpoch(project),
        { projectId, jobId },
        plaintext,
        (ref) => objectKey(projectId, project, ref),
      );
    },

    /**
     * The run tag of a job (contracts 1.54.0): an HMAC of ``plaintext`` (the processor's
     * manifest ID and the parameters' canonical JSON) under a key derived from the current
     * epoch's secret for a fixed object ID. The same for every member and every job with the
     * same parameters, so the server can tell which jobs are one run without reading the
     * parameters; a key rotation starts new tags.
     */
    async jobRunTag(projectId: string, plaintext: Uint8Array): Promise<string> {
      const project = requireProject(projectId);
      const key = await objectKey(projectId, project, {
        id: RUN_TAG_OBJECT,
        epoch: sealingEpoch(project),
        keyMode: "derived",
      });
      try {
        return parametersHash(key, plaintext);
      } finally {
        key.fill(0);
      }
    },

    /**
     * The job statement this member signs for a job it creates (YGG1 1.3 §6.3; review finding
     * R1-M3): the job ID this client chose, the processor of the verified log (one that runs
     * jobs), the targets, the parameters' exact object and the grants made for it. The processor
     * verifies it against its replayed log before it opens any key, so the server can neither
     * make up a job nor change its inputs or parameters.
     */
    signJobStatement(
      projectId: string,
      fields: {
        readonly jobId: string;
        readonly processorId: string;
        readonly targets: readonly StatementTarget[];
        readonly parameters: { id: string; epoch: number; ciphertext: Uint8Array } | null;
        readonly grants: readonly { object: string; epoch: number; key: Uint8Array }[] | null;
      },
    ): SignedStatement {
      const { identity, userId } = requireUnlocked();
      const project = requireProject(projectId);
      const { state } = project.trust;
      const entry = jobProcessorOf(state, fields.processorId);
      if (!state.members.has(userId)) {
        throw keyError("record-refused", "only a member of the verified log creates a job");
      }
      if ((fields.grants === null) !== (entry.access === "full-project")) {
        throw keyError("record-refused", "grants go with per-job access, and only with it");
      }
      return signJobStatement(identity.ed25519.privateKey, {
        root: state.root,
        jobId: fields.jobId,
        signer: userId,
        processorId: fields.processorId,
        targets: fields.targets,
        parameters: fields.parameters && statementParameters(fields.parameters),
        grants:
          fields.grants &&
          grantsDigest(
            fields.grants.map(({ object, epoch, key }) => ({ objectId: object, epoch, key })),
          ),
      });
    },

    /**
     * Checks the statement a job's triggering member signed (YGG1 1.3 §6.3; review finding R2-I1)
     * before the page shows the job's targets and parameters: the root, the job, its processor,
     * its targets (as a set) and its parameters' exact object must be what the server lists, and
     * a member of the verified log must have signed it under their current key. The grants'
     * digest is the processor's to check (the page does not hold the grants). Returns the signer,
     * or why it does not verify (`missing` for a job without one).
     */
    checkJobStatement(
      projectId: string,
      job: {
        readonly id: string;
        readonly processorId: string;
        readonly targets: readonly StatementTarget[];
        readonly parameters: { id: string; epoch: number; ciphertext: Uint8Array } | null;
      },
      signed: SignedStatement | null,
    ): { readonly signer: string } | { readonly error: string } {
      const project = requireProject(projectId);
      if (!signed) return { error: "missing" };
      try {
        const decoded = decodeJobStatement(signed.statement);
        const verified = verifyJobStatement(project.trust.state, signed, {
          jobId: job.id,
          processorId: job.processorId,
          targets: job.targets,
          parameters: job.parameters && statementParameters(job.parameters),
          grants: decoded.grants,
        });
        return { signer: verified.signer };
      } catch (error) {
        return { error: errorCode(error) };
      }
    },

    /**
     * The snapshot statement this admin signs when freezing a dataset release (YGG1 1.6 §6.4):
     * the snapshot's ID, the manifest version, whether consensus was applied, the count
     * and digest of its entries (`entriesDigest`, computed by the page from the objects it lists)
     * and the SHA-256 of its sealed notes, under the root of the verified log. The server checks
     * it against the entries it holds; readers verify it again before they trust the list.
     */
    async signSnapshotStatement(
      projectId: string,
      fields: {
        readonly snapshotId: string;
        readonly manifestVersion: number;
        readonly consensus: boolean;
        /** Every object the snapshot holds (annotations at their revision, others at 0). */
        readonly entries: readonly SnapshotEntry[];
        /** The sealed notes (the `project-text` small object's bytes). */
        readonly notes: Uint8Array<ArrayBuffer>;
      },
    ): Promise<SignedStatement> {
      const { identity, userId } = requireUnlocked();
      const { state } = requireProject(projectId).trust;
      if (state.members.get(userId)?.role !== "admin") {
        throw keyError("record-refused", "only an admin of the verified log makes a snapshot");
      }
      const notes = new Uint8Array(await crypto.subtle.digest("SHA-256", fields.notes));
      return signSnapshotStatement(identity.ed25519.privateKey, {
        root: state.root,
        snapshotId: fields.snapshotId,
        signer: userId,
        manifestVersion: fields.manifestVersion,
        consensus: fields.consensus,
        entries: entriesDigest(fields.entries),
        notes,
      });
    },

    /**
     * Checks a snapshot's statement (YGG1 1.6 §6.4) against the verified log and what the server
     * lists: the entries' count and digest, the manifest version, the consensus flag and the
     * sealed notes. Returns the signer, or why it does not verify. A signer removed, demoted or
     * given new keys since still counts for what they froze as an admin (YGG1 1.15 §6.4).
     */
    async verifySnapshotStatement(
      projectId: string,
      signed: SignedStatement,
      expected: {
        readonly snapshotId: string;
        readonly manifestVersion: number;
        readonly consensus: boolean;
        /** The entries the server lists. */
        readonly entries: readonly SnapshotEntry[];
        readonly notes: Uint8Array<ArrayBuffer>;
      },
    ): Promise<{ readonly signer: string } | { readonly error: string }> {
      const { state } = requireProject(projectId).trust;
      const notes = new Uint8Array(await crypto.subtle.digest("SHA-256", expected.notes));
      try {
        const verified = verifySnapshotStatement(state, signed, {
          snapshotId: expected.snapshotId,
          manifestVersion: expected.manifestVersion,
          consensus: expected.consensus,
          entries: entriesDigest(expected.entries),
          notes,
        });
        return { signer: verified.signer };
      } catch (error) {
        if (error instanceof Ygg1Error) return { error: error.code };
        throw error;
      }
    },

    /**
     * An export's parameters (`specs/export/parameters-v1` JSON bytes) as the small object
     * `bound-export-parameters` (YGG1 1.2 §4.3): bound to the export this client chose
     * (`exportId`) and its `destination`, under the key derived for a new object ID at the
     * current epoch, that key granted to the export worker the verified log registered (entry
     * `export`, per-job access) for that export (`export-key-grant`). With them, the export
     * statement this admin signs (YGG1 1.3 §6.3; review finding R1-H1): this export ID, worker,
     * destination, days and the parameters' exact object. The worker refuses an export whose
     * statement no admin of its log signed, or that differs from its lease in anything, so the
     * server can neither redirect the export nor choose its parameters.
     */
    async sealExportParameters(
      projectId: string,
      workerId: string,
      exportId: string,
      destination: string,
      days: number,
      plaintext: Uint8Array,
    ): Promise<GrantedParameters & { readonly statement: SignedStatement }> {
      const { identity, userId } = requireUnlocked();
      const project = requireProject(projectId);
      const { state } = project.trust;
      const entry = exportWorkerOf(state, workerId);
      if (state.members.get(userId)?.role !== "admin") {
        throw keyError("record-refused", "only an admin of the verified log creates an export");
      }
      const sealed = await sealParameters(
        entry.x25519,
        state.root,
        sealingEpoch(project),
        { projectId, exportId, destination },
        plaintext,
        (ref) => objectKey(projectId, project, ref),
      );
      const statement = signExportStatement(identity.ed25519.privateKey, {
        root: state.root,
        exportId,
        signer: userId,
        workerId,
        destination,
        days,
        parameters: statementParameters(sealed),
      });
      return { ...sealed, statement };
    },

    /**
     * Job `jobId`'s parameters, opened, with the `parametersHash` its results must state (an
     * HMAC under the parameters' key, YGG1 §4.2); `null` for a job without parameters. Bound to
     * the job since YGG1 1.2: another job's do not open; a pre-1.2 object opens unbound.
     */
    async openJobParameters(
      projectId: string,
      jobId: string,
      parameters: StoredParameters | null,
    ): Promise<OpenedParameters> {
      const project = requireProject(projectId);
      return openParameters(projectId, jobId, parameters, (ref) =>
        objectKey(projectId, project, ref),
      );
    },

    /**
     * Seals message `seq` (from 0) the member sends in the interactive session of
     * `session.jobId` (YGG1 1.5 §4.4): a `session-message` under the session key, which
     * derives from the key of the job's parameters (this client derives that from the epoch
     * secret, as it did to seal them).
     */
    async sealSessionMessage(
      projectId: string,
      session: SessionRef,
      seq: number,
      plaintext: Uint8Array,
    ): Promise<Uint8Array> {
      const key = await sessionKeyOf(projectId, session);
      return sealSessionMessage(key, plaintext, {
        projectId,
        jobId: session.jobId,
        sender: "member",
        seq,
      });
    },

    /**
     * Opens message `seq` (from 0) the processor sent in the interactive session of
     * `session.jobId` (YGG1 1.5 §4.4): one the server dropped, repeated, reordered or took from
     * another job fails authentication.
     */
    async openSessionMessage(
      projectId: string,
      session: SessionRef,
      seq: number,
      sealed: Uint8Array,
    ): Promise<Uint8Array> {
      const key = await sessionKeyOf(projectId, session);
      return openSessionMessage(key, sealed, {
        projectId,
        jobId: session.jobId,
        sender: "processor",
        seq,
      });
    },

    /** Forgets an interactive session's key once the session is over. */
    endSession(projectId: string, jobId: string): void {
      const id = `${projectId}|${jobId}`;
      sessionKeys.get(id)?.fill(0);
      sessionKeys.delete(id);
    },

    /**
     * Opens log lines and failure details of `job`, sealed by its processor to an epoch key:
     * each must carry that processor's signature and be bound to the job.
     */
    async openJobLogs(
      projectId: string,
      job: LogJob,
      items: readonly SealedLogEntry[],
    ): Promise<OpenedLogEntry[]> {
      const project = requireProject(projectId);
      return openLogEntries(
        projectId,
        job,
        items,
        (ref) => objectKey(projectId, project, ref),
        verifierOf(project),
      );
    },

    /** Wipes every secret from memory. Device keys stay in IndexedDB. */
    lock(): void {
      forgetProjects();
      if (unlocked) {
        wipeIdentity(unlocked.identity);
        unlocked.bundleKey.fill(0);
      }
      passkey?.output.fill(0);
      unlocked = undefined;
      passkey = undefined;
      // An approval cannot finish across a lock: its ephemeral keys go too.
      for (const requestId of [...asked.keys()]) wipeAsked(requestId);
      answered.clear();
    },
  };
}

export type KeyService = ReturnType<typeof createKeyService>;
