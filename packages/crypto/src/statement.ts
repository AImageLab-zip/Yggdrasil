import { sha256 } from "@noble/hashes/sha2.js";
import {
  ascii,
  concat,
  equalBytes,
  isUint,
  readU16be,
  readU32be,
  readU64be,
  requireLength,
  u8,
  u16be,
  u32be,
  u64be,
} from "./bytes.ts";
import { authenticationFailed, invalidArgument, malformed, rejected } from "./errors.ts";
import { SEALED_KEY_BYTES } from "./hpke.ts";
import { SIGNATURE_BYTES, sign, verifySignature } from "./identity.ts";
import { adminKeys, type FormerAdmin, type LogState } from "./log.ts";
import { bytesToUuid, uuidToBytes } from "./uuid.ts";

// Signed export and job statements (specs/ygg1 §6.3, YGG1 1.3; review findings R1-H1, R1-M3):
// the member who creates an export or triggers a job signs what they ask, and the export worker
// or processor verifies it against its replayed log before it opens any key.

const EXPORT_DOMAIN = ascii("YGG1-EXPORT");
const JOB_DOMAIN = ascii("YGG1-JOB");
const VERSION = 1;
const LABEL = /^[a-z0-9-]{1,32}$/;
const TARGET_KINDS = ["patient", "study", "series", "asset", "annotation"] as const;
const MAX_TARGETS = 0xffff;

export type StatementTargetKind = (typeof TARGET_KINDS)[number];

/** A statement's parameters: the `GrantedPayload`'s ID and epoch, and the SHA-256 of its object. */
export interface StatementParameters {
  readonly id: string;
  readonly epoch: number;
  /** SHA-256 of the exact sealed small object (the payload's `ciphertext` bytes). */
  readonly sha256: Uint8Array;
}

/** What an admin signs when creating an export (§6.3). */
export interface ExportStatement {
  /** The project's log root as the signer replayed it. */
  readonly root: Uint8Array;
  readonly exportId: string;
  /** The signing admin's user ID. */
  readonly signer: string;
  /** The export worker's registration ID. */
  readonly workerId: string;
  /** `host` or `worker`. */
  readonly destination: string;
  /** Days the archive is kept once ready, 1 to 255. */
  readonly days: number;
  readonly parameters: StatementParameters;
}

export interface StatementTarget {
  readonly kind: StatementTargetKind;
  readonly id: string;
}

/** The grants of a per-job job, as a statement names them: their count and digest. */
export interface GrantsDigest {
  readonly count: number;
  readonly sha256: Uint8Array;
}

/** A key a job grants (besides its parameters'): the object, its key's epoch, the sealed key. */
export interface StatementGrant {
  readonly objectId: string;
  readonly epoch: number;
  /** The object key HPKE-sealed to the processor (80 bytes). */
  readonly key: Uint8Array;
}

/** What a member signs when triggering a job (§6.3). */
export interface JobStatement {
  readonly root: Uint8Array;
  readonly jobId: string;
  /** The signing member's user ID. */
  readonly signer: string;
  /** The processor's registration ID. */
  readonly processorId: string;
  /** In ID order, as encoded. */
  readonly targets: readonly StatementTarget[];
  /** Null for a job without parameters. */
  readonly parameters: StatementParameters | null;
  /** Null for a full-project processor's job, which grants nothing. */
  readonly grants: GrantsDigest | null;
}

/** A statement's exact bytes and the signer's Ed25519 signature over them. */
export interface SignedStatement {
  readonly statement: Uint8Array;
  readonly signature: Uint8Array;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

function checkEpoch(epoch: number, what: string): void {
  if (!isUint(epoch, 0xffff_ffff) || epoch < 1) throw invalidArgument(`${what} out of range`);
}

function encodeParameters(parameters: StatementParameters): Uint8Array {
  checkEpoch(parameters.epoch, "parameters epoch");
  requireLength(parameters.sha256, 32, "parameters hash");
  return concat(uuidToBytes(parameters.id), u32be(parameters.epoch), parameters.sha256);
}

/** The statement fields of a `GrantedPayload`: its ID, epoch and the SHA-256 of its object. */
export function statementParameters(payload: {
  readonly id: string;
  readonly epoch: number;
  readonly ciphertext: Uint8Array;
}): StatementParameters {
  return { id: payload.id, epoch: payload.epoch, sha256: sha256(payload.ciphertext) };
}

/** `H(statement)`, which a version 2 output signature binds (§6.2). */
export function statementHash(statement: Uint8Array): Uint8Array<ArrayBuffer> {
  return sha256(statement);
}

/** The count and digest of a job's grants, in object ID order (§6.3); IDs must be distinct. */
export function grantsDigest(grants: readonly StatementGrant[]): GrantsDigest {
  const encoded = grants.map((grant) => {
    checkEpoch(grant.epoch, "grant epoch");
    requireLength(grant.key, SEALED_KEY_BYTES, "granted key");
    return { id: uuidToBytes(grant.objectId), bytes: grant };
  });
  encoded.sort((a, b) => compareBytes(a.id, b.id));
  for (let i = 1; i < encoded.length; i++) {
    if (equalBytes(encoded[i - 1]?.id ?? new Uint8Array(), encoded[i]?.id ?? new Uint8Array())) {
      throw invalidArgument("an object is granted twice");
    }
  }
  if (!isUint(encoded.length, 0xffff_ffff)) throw invalidArgument("too many grants");
  const list = concat(...encoded.map(({ id, bytes }) => concat(id, u32be(bytes.epoch), bytes.key)));
  return { count: encoded.length, sha256: sha256(list) };
}

/** The bytes of an export statement (§6.3). */
export function encodeExportStatement(statement: ExportStatement): Uint8Array<ArrayBuffer> {
  const { root, exportId, signer, workerId, destination, days, parameters } = statement;
  requireLength(root, 32, "log root");
  if (typeof destination !== "string" || !LABEL.test(destination)) {
    throw invalidArgument("bad destination");
  }
  if (!isUint(days, 0xff) || days < 1) throw invalidArgument("days out of range");
  return concat(
    EXPORT_DOMAIN,
    u8(VERSION),
    root,
    uuidToBytes(exportId),
    uuidToBytes(signer),
    uuidToBytes(workerId),
    u8(destination.length),
    ascii(destination),
    u8(days),
    encodeParameters(parameters),
  );
}

function sortedTargets(targets: readonly StatementTarget[]) {
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > MAX_TARGETS) {
    throw invalidArgument("1 to 65535 targets");
  }
  const encoded = targets.map((target) => {
    if (!(TARGET_KINDS as readonly string[]).includes(target.kind)) {
      throw invalidArgument("unknown target kind");
    }
    return { target, id: uuidToBytes(target.id) };
  });
  encoded.sort((a, b) => compareBytes(a.id, b.id));
  for (let i = 1; i < encoded.length; i++) {
    if (equalBytes(encoded[i - 1]?.id ?? new Uint8Array(), encoded[i]?.id ?? new Uint8Array())) {
      throw invalidArgument("a target is listed twice");
    }
  }
  return encoded;
}

/** The bytes of a job statement (§6.3): targets in ID order. */
export function encodeJobStatement(statement: JobStatement): Uint8Array<ArrayBuffer> {
  const { root, jobId, signer, processorId, parameters, grants } = statement;
  requireLength(root, 32, "log root");
  const targets = sortedTargets(statement.targets);
  if (grants !== null) {
    if (!isUint(grants.count, 0xffff_ffff)) throw invalidArgument("grant count out of range");
    requireLength(grants.sha256, 32, "grants digest");
  }
  return concat(
    JOB_DOMAIN,
    u8(VERSION),
    root,
    uuidToBytes(jobId),
    uuidToBytes(signer),
    uuidToBytes(processorId),
    u16be(targets.length),
    ...targets.map(({ target, id }) => concat(u8(target.kind.length), ascii(target.kind), id)),
    parameters === null ? u8(0) : concat(u8(1), encodeParameters(parameters)),
    grants === null ? u8(0) : concat(u8(1), u32be(grants.count), grants.sha256),
  );
}

/** Reads a statement's bytes in order; any shortfall or leftover is `malformed`. */
class Reader {
  private offset = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    if (!(bytes instanceof Uint8Array)) throw invalidArgument("a statement is bytes");
    this.bytes = bytes;
  }
  take(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw malformed("the statement is short");
    const out = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }
  u8(): number {
    return this.take(1)[0] ?? 0;
  }
  u16(): number {
    return readU16be(this.take(2), 0);
  }
  u32(): number {
    return readU32be(this.take(4), 0);
  }
  id(): string {
    return bytesToUuid(this.take(16));
  }
  label(): string {
    const text = new TextDecoder().decode(this.take(this.u8()));
    if (!LABEL.test(text)) throw malformed("a bad label");
    return text;
  }
  epoch(): number {
    const epoch = this.u32();
    if (epoch < 1) throw malformed("epoch 0");
    return epoch;
  }
  flag(): boolean {
    const flag = this.u8();
    if (flag > 1) throw malformed("a flag other than 0 or 1");
    return flag === 1;
  }
  parameters(): StatementParameters {
    return { id: this.id(), epoch: this.epoch(), sha256: this.take(32) };
  }
  head(domain: Uint8Array): void {
    if (!equalBytes(this.take(domain.length), domain)) throw malformed("another domain");
    if (this.u8() !== VERSION) throw malformed("unknown statement version");
  }
  end(): void {
    if (this.offset !== this.bytes.length) throw malformed("trailing bytes");
  }
}

/** Decodes an export statement (§6.3); anything off the canonical encoding is `malformed`. */
export function decodeExportStatement(bytes: Uint8Array): ExportStatement {
  const r = new Reader(bytes);
  r.head(EXPORT_DOMAIN);
  const root = r.take(32);
  const exportId = r.id();
  const signer = r.id();
  const workerId = r.id();
  const destination = r.label();
  const days = r.u8();
  if (days < 1) throw malformed("days out of range");
  const parameters = r.parameters();
  r.end();
  return { root, exportId, signer, workerId, destination, days, parameters };
}

/** Decodes a job statement (§6.3); anything off the canonical encoding is `malformed`. */
export function decodeJobStatement(bytes: Uint8Array): JobStatement {
  const r = new Reader(bytes);
  r.head(JOB_DOMAIN);
  const root = r.take(32);
  const jobId = r.id();
  const signer = r.id();
  const processorId = r.id();
  const n = r.u16();
  if (n < 1) throw malformed("a job without targets");
  const targets: StatementTarget[] = [];
  let last: Uint8Array | null = null;
  for (let i = 0; i < n; i++) {
    const kind = r.label();
    if (!(TARGET_KINDS as readonly string[]).includes(kind)) {
      throw malformed("unknown target kind");
    }
    const raw = r.take(16);
    if (last && compareBytes(last, raw) >= 0) throw malformed("targets out of order or repeated");
    last = raw;
    targets.push({ kind: kind as StatementTargetKind, id: bytesToUuid(raw) });
  }
  const parameters = r.flag() ? r.parameters() : null;
  const grants = r.flag() ? { count: r.u32(), sha256: r.take(32) } : null;
  r.end();
  return { root, jobId, signer, processorId, targets, parameters, grants };
}

/** Encodes and signs an export statement with the admin's identity Ed25519 seed. */
export function signExportStatement(seed: Uint8Array, statement: ExportStatement): SignedStatement {
  const bytes = encodeExportStatement(statement);
  return { statement: bytes, signature: sign(seed, bytes) };
}

/** Encodes and signs a job statement with the member's identity Ed25519 seed. */
export function signJobStatement(seed: Uint8Array, statement: JobStatement): SignedStatement {
  const bytes = encodeJobStatement(statement);
  return { statement: bytes, signature: sign(seed, bytes) };
}

/** The statement's signature must verify under one of its signer's `keys` in the log. */
function checkSignature(signed: SignedStatement, keys: readonly Uint8Array[], who: string): void {
  if (keys.length === 0) throw rejected(`the statement's signer is not ${who} of the log`);
  if (
    signed.signature.length !== SIGNATURE_BYTES ||
    !keys.some((key) => verifySignature(key, signed.statement, signed.signature))
  ) {
    throw authenticationFailed("bad statement signature");
  }
}

function sameParameters(a: StatementParameters | null, b: StatementParameters | null): boolean {
  if (a === null || b === null) return a === b;
  return a.id === b.id && a.epoch === b.epoch && equalBytes(a.sha256, b.sha256);
}

/**
 * Verifies an export statement (§6.3) against a replayed log and what the lease says: the root
 * is the log's and every field the expected one (`rejected` otherwise), the signer is an admin of
 * the log (`rejected`), and the signature verifies under their current key
 * (`authentication-failed`). In an open project (1.15) a former admin counts too, for parameters of
 * an epoch up to the one current when they stopped being one, so that a release which waits
 * outlives its admin. Returns the decoded statement.
 */
export function verifyExportStatement(
  state: LogState,
  signed: SignedStatement,
  expected: Omit<ExportStatement, "root" | "signer">,
): ExportStatement {
  const s = decodeExportStatement(signed.statement);
  if (!equalBytes(s.root, state.root)) throw rejected("a statement of another project history");
  if (
    s.exportId !== expected.exportId ||
    s.workerId !== expected.workerId ||
    s.destination !== expected.destination ||
    s.days !== expected.days ||
    !sameParameters(s.parameters, expected.parameters)
  ) {
    throw rejected("the export statement does not match the export");
  }
  const { epoch } = s.parameters;
  const reaches = (former: FormerAdmin) => state.escrow !== null && former.untilEpoch >= epoch;
  checkSignature(signed, adminKeys(state, s.signer, reaches), "an admin");
  return s;
}

/**
 * Verifies a job statement (§6.3) against a replayed log and what the lease says: the root is the
 * log's, the job, processor, targets (as a set), parameters and grants the expected ones
 * (`rejected` otherwise), the signer a member of the log or, in an open project (1.14), the project
 * itself under the escrow signer (`rejected`), and the signature verifies
 * under their current key (`authentication-failed`). Returns the decoded statement.
 */
export function verifyJobStatement(
  state: LogState,
  signed: SignedStatement,
  expected: Omit<JobStatement, "root" | "signer">,
): JobStatement {
  const s = decodeJobStatement(signed.statement);
  if (!equalBytes(s.root, state.root)) throw rejected("a statement of another project history");
  const targets = sortedTargets(expected.targets);
  const sameTargets =
    targets.length === s.targets.length &&
    targets.every(
      ({ target }, i) => target.id === s.targets[i]?.id && target.kind === s.targets[i]?.kind,
    );
  const sameGrants =
    s.grants === null || expected.grants === null
      ? s.grants === expected.grants
      : s.grants.count === expected.grants.count &&
        equalBytes(s.grants.sha256, expected.grants.sha256);
  if (
    s.jobId !== expected.jobId ||
    s.processorId !== expected.processorId ||
    !sameTargets ||
    !sameParameters(s.parameters, expected.parameters) ||
    !sameGrants
  ) {
    throw rejected("the job statement does not match the job");
  }
  if (s.signer === state.projectId) checkEscrowSigner(state, signed);
  else {
    const member = state.members.get(s.signer);
    checkSignature(signed, member ? [member.ed25519] : [], "a member");
  }
  return s;
}

/**
 * A job the server started itself in an open project (YGG1 1.14): the statement's signer is the
 * project ID and its key the log's escrow signer (1.11). An end-to-end encrypted log has none, so
 * there the server can never start a job.
 */
function checkEscrowSigner(state: LogState, signed: SignedStatement): void {
  if (!state.escrowSigner) throw rejected("the project has no escrow signer");
  if (
    signed.signature.length !== SIGNATURE_BYTES ||
    !verifySignature(state.escrowSigner, signed.statement, signed.signature)
  ) {
    throw authenticationFailed("bad statement signature");
  }
}

// Signed snapshot statements (specs/ygg1 §6.4, YGG1 1.6): the admin who freezes a dataset
// release signs what it holds, so a server cannot add, drop or swap an object or a revision.

const SNAPSHOT_DOMAIN = ascii("YGG1-SNAPSHOT");
const ENTRY_KINDS = TARGET_KINDS;

export type SnapshotEntryKind = StatementTargetKind;

/** One object a snapshot holds: annotations at a revision (≥ 1), anything else at revision 0. */
export interface SnapshotEntry {
  readonly kind: SnapshotEntryKind;
  readonly id: string;
  readonly revision: number;
}

/** A snapshot's entries as its statement names them: their count and digest. */
export interface EntriesDigest {
  readonly count: number;
  readonly sha256: Uint8Array;
}

/** What an admin signs when freezing a snapshot (§6.4). */
export interface SnapshotStatement {
  readonly root: Uint8Array;
  readonly snapshotId: string;
  /** The signing admin's user ID. */
  readonly signer: string;
  /** The manifest version the snapshot was made under. */
  readonly manifestVersion: number;
  /** Whether a recorded consensus replaced the readers' opinions it combines. */
  readonly consensus: boolean;
  readonly entries: EntriesDigest;
  /** SHA-256 of the exact sealed notes (the snapshot's `project-text` small object). */
  readonly notes: Uint8Array;
}

function checkEntry(entry: SnapshotEntry): void {
  if (!(ENTRY_KINDS as readonly string[]).includes(entry.kind)) {
    throw invalidArgument("unknown entry kind");
  }
  const annotation = entry.kind === "annotation";
  if (
    !isUint(entry.revision, 0xffff_ffff) ||
    (annotation ? entry.revision < 1 : entry.revision !== 0)
  ) {
    throw invalidArgument("annotations name a revision from 1, other objects revision 0");
  }
}

/**
 * The count and digest of a snapshot's entries (§6.4): each `u8(len(kind)) ‖ kind ‖ objectId ‖
 * u32be(revision)`, in object ID order; IDs must be distinct and at least one listed.
 */
export function entriesDigest(entries: readonly SnapshotEntry[]): EntriesDigest {
  const encoded = entries.map((entry) => {
    checkEntry(entry);
    return { id: uuidToBytes(entry.id), entry };
  });
  encoded.sort((a, b) => compareBytes(a.id, b.id));
  for (let i = 1; i < encoded.length; i++) {
    if (equalBytes(encoded[i - 1]?.id ?? new Uint8Array(), encoded[i]?.id ?? new Uint8Array())) {
      throw invalidArgument("an object is listed twice");
    }
  }
  if (encoded.length < 1 || !isUint(encoded.length, 0xffff_ffff)) {
    throw invalidArgument("1 to 4294967295 entries");
  }
  const hash = sha256.create();
  for (const { id, entry } of encoded) {
    hash.update(concat(u8(entry.kind.length), ascii(entry.kind), id, u32be(entry.revision)));
  }
  return { count: encoded.length, sha256: hash.digest() };
}

/** The bytes of a snapshot statement (§6.4). */
export function encodeSnapshotStatement(statement: SnapshotStatement): Uint8Array<ArrayBuffer> {
  const { root, snapshotId, signer, manifestVersion, consensus, entries, notes } = statement;
  requireLength(root, 32, "log root");
  checkEpoch(manifestVersion, "manifest version");
  if (typeof consensus !== "boolean") throw invalidArgument("consensus is a flag");
  if (!isUint(entries.count, 0xffff_ffff) || entries.count < 1) {
    throw invalidArgument("entry count out of range");
  }
  requireLength(entries.sha256, 32, "entries digest");
  requireLength(notes, 32, "notes hash");
  return concat(
    SNAPSHOT_DOMAIN,
    u8(VERSION),
    root,
    uuidToBytes(snapshotId),
    uuidToBytes(signer),
    u32be(manifestVersion),
    u8(consensus ? 1 : 0),
    u32be(entries.count),
    entries.sha256,
    notes,
  );
}

/** Decodes a snapshot statement (§6.4); anything off the canonical encoding is `malformed`. */
export function decodeSnapshotStatement(bytes: Uint8Array): SnapshotStatement {
  const r = new Reader(bytes);
  r.head(SNAPSHOT_DOMAIN);
  const root = r.take(32);
  const snapshotId = r.id();
  const signer = r.id();
  const manifestVersion = r.u32();
  if (manifestVersion < 1) throw malformed("manifest version 0");
  const consensus = r.flag();
  const count = r.u32();
  if (count < 1) throw malformed("a snapshot without entries");
  const entries = { count, sha256: r.take(32) };
  const notes = r.take(32);
  r.end();
  return { root, snapshotId, signer, manifestVersion, consensus, entries, notes };
}

/** Encodes and signs a snapshot statement with the admin's identity Ed25519 seed. */
export function signSnapshotStatement(
  seed: Uint8Array,
  statement: SnapshotStatement,
): SignedStatement {
  const bytes = encodeSnapshotStatement(statement);
  return { statement: bytes, signature: sign(seed, bytes) };
}

/**
 * Verifies a snapshot statement (§6.4) against a replayed log and what the server lists: the root
 * is the log's and every field the expected one (`rejected` otherwise), the signer an admin of the
 * log, or (1.15) someone who was one while the statement's manifest version or a later one was
 * current (`rejected`), and the signature verifies under the key they had as such
 * (`authentication-failed`). Returns the decoded statement.
 */
export function verifySnapshotStatement(
  state: LogState,
  signed: SignedStatement,
  expected: Omit<SnapshotStatement, "root" | "signer">,
): SnapshotStatement {
  const s = decodeSnapshotStatement(signed.statement);
  if (!equalBytes(s.root, state.root)) throw rejected("a statement of another project history");
  if (
    s.snapshotId !== expected.snapshotId ||
    s.manifestVersion !== expected.manifestVersion ||
    s.consensus !== expected.consensus ||
    s.entries.count !== expected.entries.count ||
    !equalBytes(s.entries.sha256, expected.entries.sha256) ||
    !equalBytes(s.notes, expected.notes)
  ) {
    throw rejected("the snapshot statement does not match the snapshot");
  }
  const reaches = (former: FormerAdmin) => former.untilManifest >= s.manifestVersion;
  checkSignature(signed, adminKeys(state, s.signer, reaches), "an admin");
  return s;
}

// Processor claims (specs/ygg1 §6.6, YGG1 1.12): a processor proves to the server that it holds
// the keys of its registrations, so the server can hand it their tokens without anyone copying
// them.

const CLAIM_DOMAIN = ascii("YGG1-CLAIM");
const ORIGIN = /^https?:\/\/([a-z0-9.-]+|\[[0-9a-f:]+\])(:[0-9]{1,5})?$/;
const MAX_TIME = Number.MAX_SAFE_INTEGER;

/** What a processor signs to collect the tokens of its registrations (§6.6). */
export interface ProcessorClaim {
  /** The server's origin as the processor addresses it (`https://host[:port]`). */
  readonly origin: string;
  /** The processor's X25519 public key. */
  readonly x25519: Uint8Array;
  /** The processor's Ed25519 public key, which signs the claim. */
  readonly ed25519: Uint8Array;
  /** When the processor made the claim, in milliseconds since the Unix epoch. */
  readonly time: number;
}

/** The bytes of a processor claim (§6.6). */
export function encodeProcessorClaim(claim: ProcessorClaim): Uint8Array<ArrayBuffer> {
  const { origin, x25519, ed25519, time } = claim;
  if (typeof origin !== "string" || origin.length > 255 || !ORIGIN.test(origin)) {
    throw invalidArgument("an origin is http(s)://host[:port], lowercase, at most 255 bytes");
  }
  requireLength(x25519, 32, "X25519 public key");
  requireLength(ed25519, 32, "Ed25519 public key");
  if (!isUint(time, MAX_TIME)) throw invalidArgument("time out of range");
  return concat(
    CLAIM_DOMAIN,
    u8(VERSION),
    u8(origin.length),
    ascii(origin),
    x25519,
    ed25519,
    u64be(time),
  );
}

/** Decodes a processor claim (§6.6); anything off the canonical encoding is `malformed`. */
export function decodeProcessorClaim(bytes: Uint8Array): ProcessorClaim {
  const r = new Reader(bytes);
  r.head(CLAIM_DOMAIN);
  const origin = new TextDecoder().decode(r.take(r.u8()));
  if (!ORIGIN.test(origin)) throw malformed("a bad origin");
  const x25519 = r.take(32);
  const ed25519 = r.take(32);
  const time = readU64be(r.take(8), 0);
  if (time > BigInt(MAX_TIME)) throw malformed("time out of range");
  r.end();
  return { origin, x25519, ed25519, time: Number(time) };
}

/** Encodes and signs a processor claim with the processor's Ed25519 seed. */
export function signProcessorClaim(seed: Uint8Array, claim: ProcessorClaim): SignedStatement {
  const bytes = encodeProcessorClaim(claim);
  return { statement: bytes, signature: sign(seed, bytes) };
}

/**
 * Verifies a processor claim (§6.6): it decodes (`malformed`) and its signature verifies under the
 * Ed25519 key it names (`authentication-failed`). The origin and time are the server's to check.
 * Returns the decoded claim.
 */
export function verifyProcessorClaim(signed: SignedStatement): ProcessorClaim {
  const claim = decodeProcessorClaim(signed.statement);
  if (!verifySignature(claim.ed25519, signed.statement, signed.signature)) {
    throw authenticationFailed("bad claim signature");
  }
  return claim;
}
