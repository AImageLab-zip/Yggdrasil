import { equalBytes, requireLength } from "./bytes.ts";
import { authenticationFailed, invalidArgument, rejected } from "./errors.ts";
import { verifySignature } from "./identity.ts";
import {
  decodeRecord,
  type LogRecord,
  type ProcessorAccess,
  recordHash,
  type SignedRecordBytes,
} from "./record.ts";
import { uuidToBytes } from "./uuid.ts";

// Replaying the signed project log: admin set, epochs, pinning (specs/ygg1 §14).

export interface Member {
  readonly role: string;
  readonly x25519: Uint8Array;
  readonly ed25519: Uint8Array;
}

export interface Invitation {
  readonly email: string;
  readonly role: string;
  readonly status: "pending" | "accepted" | "revoked";
}

export interface ProcessorEntry {
  readonly entryId: string;
  readonly descriptorSha256: Uint8Array;
  readonly x25519: Uint8Array;
  readonly ed25519: Uint8Array;
  readonly access: ProcessorAccess;
  readonly active: boolean;
  /**
   * For a removed processor (YGG1 1.3), the current epoch when it was removed (0 before the first
   * epoch): a reader rejects its outputs of a later epoch (§6.2, review finding R1-L2).
   */
  readonly removedEpoch?: number;
}

/**
 * An Ed25519 key the log once bound to a member and later replaced (a key change) or ended (a
 * removal), YGG1 1.7: the member's annotation signatures of an epoch up to `untilEpoch`, the
 * current epoch when the key was retired, keep verifying under it (§6.5).
 */
export interface RetiredKey {
  readonly ed25519: Uint8Array;
  readonly untilEpoch: number;
}

/**
 * An Ed25519 key that stopped being an admin's (YGG1 1.15): a key change replaced it, or the admin
 * was removed or got another role. What it signed as an admin keeps verifying (§6.4, §6.5) as far
 * as `untilEpoch` and `untilManifest`, the epoch and manifest version current at that record.
 */
export interface FormerAdmin {
  readonly ed25519: Uint8Array;
  readonly untilEpoch: number;
  /** 0 before the first manifest. */
  readonly untilManifest: number;
}

export interface EpochEntry {
  readonly publicKey: Uint8Array;
  /** Hash of the `epoch` record that published the key. */
  readonly recordHash: Uint8Array;
}

/** What a replayed log establishes (§14.1). Keep it to continue from its head. */
export interface LogState {
  readonly projectId: string;
  /** Hash of the genesis record: pin it on first contact. */
  readonly root: Uint8Array;
  readonly head: { readonly seq: number; readonly hash: Uint8Array };
  readonly members: ReadonlyMap<string, Member>;
  /**
   * Members the log removed (YGG1 1.3): user ID → `seq` of the last removal. Their IDs stay
   * reserved, like every ID of the log (§14.1, review finding R1-M2). Absent from states kept
   * before 1.3, which a client replays again from `seq` 1.
   */
  readonly formerMembers: ReadonlyMap<string, number>;
  /**
   * Keys the log retired (YGG1 1.7, §6.5): user ID → each Ed25519 key a key change replaced or a
   * removal ended, with the epoch current then, oldest first. Absent from states kept before 1.7,
   * which a client replays again from `seq` 1.
   */
  readonly retiredKeys: ReadonlyMap<string, readonly RetiredKey[]>;
  /** Keys that were an admin's (YGG1 1.15): user ID → each with how far it reached, oldest first. */
  readonly formerAdmins: ReadonlyMap<string, readonly FormerAdmin[]>;
  readonly invitations: ReadonlyMap<string, Invitation>;
  readonly processors: ReadonlyMap<string, ProcessorEntry>;
  readonly epochs: ReadonlyMap<number, EpochEntry>;
  /** The current epoch; 0 before the first epoch record. */
  readonly epoch: number;
  readonly manifest: { readonly version: number; readonly sha256: Uint8Array } | null;
  /**
   * The latest version of the project's pipeline document (YGG1 1.14) and its SHA-256, or null
   * while the log has no `pipeline` record (a project whose processors, if any, are still the
   * manifest's entries). Absent from states kept before 1.14, which count as null.
   */
  readonly pipeline?: { readonly version: number; readonly sha256: Uint8Array } | null;
  /**
   * The escrow key of the log's `escrow` record (YGG1 1.10): the project is open, not end-to-end
   * encrypted, and every epoch key is also wrapped to this key (§12.3). Null for an end-to-end
   * encrypted project; absent from states kept before 1.10, which a client replays again.
   */
  readonly escrow: Uint8Array | null;
  /**
   * The Ed25519 key of the log's `escrow-signer` record (YGG1 1.11): in an open project, the
   * server's key, which signs `escrow-admission` records. Null when the log has none, always in
   * an end-to-end encrypted project; absent from states kept before 1.11, which a client replays
   * again.
   */
  readonly escrowSigner: Uint8Array | null;
}

export interface ReplayOptions {
  /** A state from an earlier replay: the entries must continue from its head. */
  readonly state?: LogState;
  /** The pinned root, or a root trust anchor, for a replay from `seq` 1. */
  readonly root?: Uint8Array;
  /**
   * A trust anchor that is an admin's Ed25519 public key, for a replay from `seq` 1 (§14.2): some
   * record of the replay must be signed by it as an admin, else `rejected`.
   */
  readonly anchorSigner?: Uint8Array;
}

const ADMIN = "admin";

/** The admin set: user ID → Ed25519 public key. */
export function adminSet(state: LogState): Map<string, Uint8Array> {
  const admins = new Map<string, Uint8Array>();
  for (const [userId, member] of state.members) {
    if (member.role === ADMIN) admins.set(userId, member.ed25519);
  }
  return admins;
}

/**
 * Whether the server is an admin of the log (YGG1 1.16): the member whose ID is the project's own,
 * which replay accepts only in an open project's log.
 */
export function serverIsAdmin(state: LogState): boolean {
  return state.members.get(state.projectId)?.role === ADMIN;
}

/**
 * The keys that may have signed as admin `userId` (YGG1 1.15 §14.1): their current one if they
 * are an admin, and each former one `reaches` accepts.
 */
export function adminKeys(
  state: LogState,
  userId: string,
  reaches: (former: FormerAdmin) => boolean,
): Uint8Array[] {
  const member = state.members.get(userId);
  return [
    ...(member?.role === ADMIN ? [member.ed25519] : []),
    ...(state.formerAdmins.get(userId) ?? []).filter(reaches).map(({ ed25519 }) => ed25519),
  ];
}

/**
 * Replays signed records in log order, verifying every signature against the admin set and
 * applying the rules of §14.1. All-or-nothing: on error, `options.state` is left as it was.
 */
export async function replayLog(
  projectId: string,
  entries: Iterable<SignedRecordBytes>,
  options: ReplayOptions = {},
): Promise<LogState> {
  uuidToBytes(projectId);
  const base = options.state;
  if (base && base.projectId !== projectId) throw rejected("state of another project");
  const members = new Map(base?.members);
  const formerMembers = new Map(base?.formerMembers);
  const retiredKeys = new Map<string, readonly RetiredKey[]>(base?.retiredKeys);
  const retire = (userId: string, ed25519: Uint8Array) =>
    retiredKeys.set(userId, [...(retiredKeys.get(userId) ?? []), { ed25519, untilEpoch: epoch }]);
  const formerAdmins = new Map<string, readonly FormerAdmin[]>(base?.formerAdmins);
  /** Keeps `member`'s key as a former admin's, if they are one, before a record changes that. */
  const noLongerAdmin = (userId: string, { role, ed25519 }: Member) => {
    if (role !== ADMIN) return;
    const former = { ed25519, untilEpoch: epoch, untilManifest: manifest?.version ?? 0 };
    formerAdmins.set(userId, [...(formerAdmins.get(userId) ?? []), former]);
  };
  const invitations = new Map(base?.invitations);
  const processors = new Map(base?.processors);
  const epochs = new Map(base?.epochs);
  let root = base?.root;
  let head = base?.head ?? { seq: 0, hash: new Uint8Array(32) };
  let epoch = base?.epoch ?? 0;
  let manifest = base?.manifest ?? null;
  let pipeline = base?.pipeline ?? null;
  let escrow = base?.escrow ?? null;
  let escrowSigner = base?.escrowSigner ?? null;
  const { anchorSigner } = options;
  if (anchorSigner && base) throw invalidArgument("an anchor applies to a replay from seq 1");
  if (anchorSigner) requireLength(anchorSigner, 32, "anchor key");
  let anchored = false;

  const isAdmin = (userId: string) => members.get(userId)?.role === ADMIN;
  const keepAnAdmin = () => {
    if (![...members.values()].some((m) => m.role === ADMIN))
      throw rejected("no admin would remain");
  };
  /** What a log ID already names (§14.1, YGG1 1.3: one namespace for every kind). */
  const usedAs = (id: string): string | null =>
    members.has(id) || formerMembers.has(id)
      ? "a user ID"
      : invitations.has(id)
        ? "an invitation ID"
        : processors.has(id)
          ? "a processor ID"
          : null;

  for (const { record: bytes, signature } of entries) {
    const r: LogRecord = decodeRecord(bytes);
    if (r.projectId !== projectId) throw rejected("record of another project");
    if (r.seq !== head.seq + 1 || !equalBytes(r.previous, head.hash)) {
      throw rejected(`record ${r.seq} does not continue the log at ${head.seq}`);
    }
    if ((r.seq === 1) !== (r.type === "genesis")) throw rejected("genesis must be record 1");
    // An `escrow-admission` (1.11) is the server's, under the log's escrow signer; every other
    // record but the genesis is an admin's.
    const byServer = r.type === "escrow-admission";
    if (byServer && r.signer !== projectId) {
      throw rejected(`record ${r.seq}: an escrow admission names the project as its signer`);
    }
    const signingKey =
      r.type === "genesis"
        ? r.ed25519
        : byServer
          ? (escrowSigner ?? undefined)
          : isAdmin(r.signer)
            ? members.get(r.signer)?.ed25519
            : undefined;
    if (!signingKey) {
      throw rejected(
        byServer
          ? `record ${r.seq}: the log has no escrow signer`
          : `record ${r.seq}: signer is not an admin`,
      );
    }
    if (!verifySignature(signingKey, bytes, signature)) {
      throw authenticationFailed(`record ${r.seq}: bad signature`);
    }
    if (anchorSigner && !byServer && equalBytes(signingKey, anchorSigner)) anchored = true;
    const hash = await recordHash(bytes);
    const fail = (why: string) => rejected(`record ${r.seq} (${r.type}): ${why}`);
    /** Admits the invitee of a pending invitation with these keys. */
    const admit = (
      userId: string,
      invitationId: string,
      keys: { x25519: Uint8Array; ed25519: Uint8Array },
    ) => {
      const invitation = invitations.get(invitationId);
      if (invitation?.status !== "pending") throw fail("no pending invitation");
      if (members.has(userId)) throw fail("already a member");
      if (invitations.has(userId) || processors.has(userId)) {
        throw fail("the user ID is an invitation or processor ID of the log");
      }
      invitations.set(invitationId, { ...invitation, status: "accepted" });
      members.set(userId, { role: invitation.role, ...keys });
    };

    switch (r.type) {
      case "genesis":
        if (options.root && !equalBytes(options.root, hash)) throw fail("the root changed");
        root = hash;
        members.set(r.signer, { role: ADMIN, x25519: r.x25519, ed25519: r.ed25519 });
        break;
      case "invitation": {
        const used = usedAs(r.invitationId);
        if (used) throw fail(`invitation ID reused (already ${used})`);
        invitations.set(r.invitationId, { email: r.email, role: r.role, status: "pending" });
        break;
      }
      case "member-key": {
        const keys = { x25519: r.x25519, ed25519: r.ed25519 };
        const current = members.get(r.userId);
        if (r.invitationId === null) {
          if (!current) throw fail("key change for a non-member");
          retire(r.userId, current.ed25519);
          noLongerAdmin(r.userId, current);
          members.set(r.userId, { ...current, ...keys });
        } else admit(r.userId, r.invitationId, keys);
        break;
      }
      case "escrow-admission":
        // The server admits an invitee, never an admin, and never changes a member's keys (1.11):
        // the admin set stays bound by admins alone.
        if (invitations.get(r.invitationId)?.role === ADMIN)
          throw fail("the server admits no admin");
        admit(r.userId, r.invitationId, { x25519: r.x25519, ed25519: r.ed25519 });
        break;
      case "role-change": {
        const current = members.get(r.userId);
        if (!current || current.role === r.role) throw fail("not a member, or the same role");
        noLongerAdmin(r.userId, current);
        members.set(r.userId, { ...current, role: r.role });
        keepAnAdmin();
        break;
      }
      case "removal": {
        const invitation = invitations.get(r.subjectId);
        const processor = processors.get(r.subjectId);
        const leaving = members.get(r.subjectId);
        if (leaving && members.delete(r.subjectId)) {
          retire(r.subjectId, leaving.ed25519);
          noLongerAdmin(r.subjectId, leaving);
          formerMembers.set(r.subjectId, r.seq);
          keepAnAdmin();
        } else if (invitation?.status === "pending") {
          invitations.set(r.subjectId, { ...invitation, status: "revoked" });
        } else if (processor?.active) {
          processors.set(r.subjectId, { ...processor, active: false, removedEpoch: epoch });
        } else throw fail("nothing to remove");
        break;
      }
      case "epoch":
        if (r.epoch !== epoch + 1) throw fail(`epoch ${r.epoch} does not follow ${epoch}`);
        epoch = r.epoch;
        epochs.set(epoch, { publicKey: r.publicKey, recordHash: hash });
        break;
      case "manifest": {
        const latest = manifest?.version ?? 0;
        if (r.version !== latest + 1) throw fail(`version ${r.version} does not follow ${latest}`);
        manifest = { version: r.version, sha256: r.sha256 };
        break;
      }
      case "pipeline": {
        const latest = pipeline?.version ?? 0;
        if (r.version !== latest + 1) throw fail(`version ${r.version} does not follow ${latest}`);
        pipeline = { version: r.version, sha256: r.sha256 };
        break;
      }
      case "escrow":
        // Only before the first epoch, and once: a keyed project never becomes open (1.10).
        if (epoch !== 0) throw fail("the project is keyed already");
        if (escrow) throw fail("the project is open already");
        escrow = r.x25519;
        break;
      case "escrow-signer":
        // Only in an open project, and once (1.11).
        if (!escrow) throw fail("the project is end-to-end encrypted");
        if (escrowSigner) throw fail("the project has an escrow signer already");
        escrowSigner = r.ed25519;
        break;
      case "processor": {
        const used = usedAs(r.processorId);
        if (used) throw fail(`processor ID reused (already ${used})`);
        const { entryId, descriptorSha256, x25519, ed25519, access } = r;
        processors.set(r.processorId, {
          entryId,
          descriptorSha256,
          x25519,
          ed25519,
          access,
          active: true,
        });
        break;
      }
    }
    head = { seq: r.seq, hash };
  }

  if (!root) throw rejected("the log has no genesis record");
  if (anchorSigner && !anchored) throw rejected("no record is signed by the anchor key");
  // The project's own ID as a member is the server (1.16): only in an open project's log, and only
  // with the keys its `escrow` and `escrow-signer` records name.
  const server = members.get(projectId);
  if (
    server &&
    !(
      escrow &&
      escrowSigner &&
      equalBytes(server.x25519, escrow) &&
      equalBytes(server.ed25519, escrowSigner)
    )
  ) {
    throw rejected("the server is a member only of an open project, with the keys it names");
  }
  return {
    projectId,
    root,
    head,
    members,
    formerMembers,
    retiredKeys,
    formerAdmins,
    invitations,
    processors,
    epochs,
    epoch,
    manifest,
    pipeline,
    escrow,
    escrowSigner,
  };
}

/**
 * Checks that `record` is the logged record of the current epoch (§14.2), as a processor or
 * client does before sealing to the epoch key. Returns the epoch and its public key.
 */
export async function verifyEpochRecord(
  state: LogState,
  record: Uint8Array,
): Promise<{ epoch: number; publicKey: Uint8Array }> {
  const current = state.epochs.get(state.epoch);
  if (!current || !equalBytes(await recordHash(record), current.recordHash)) {
    throw rejected("not the record of the current epoch");
  }
  return { epoch: state.epoch, publicKey: current.publicKey };
}
