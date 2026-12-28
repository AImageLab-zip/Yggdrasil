/**
 * Project data in the crypto worker (architecture §4.7, §5): the `enc_meta` of patient, study,
 * series and asset rows, and the chunks of asset containers, read and written. The service resolves each object's
 * key (`ObjectKeyOf`) from the project's epoch keys; these functions decrypt and check what the
 * page fetched and return only plaintext.
 *
 * Members' metadata and payloads are context-bound small objects (YGG1 1.1, specs/ygg1 §2.3,
 * §4.1): a row's `enc_meta` is bound to the project, its kind, the parent its plaintext column
 * names and its metadata revision; a payload to its target and task ref. A row the server moved
 * to another parent, a payload re-targeted, a revision older than one already verified, or a
 * `sealed` key on a member-written kind never opens.
 *
 * Processors' outputs (`sealed` keys: payloads, assets, job logs) are trusted only with their
 * output signature (§6.2): by a processor the verified log registered, over the sealed
 * key and the content. Anyone can seal a key to the epoch public key, the server included.
 */
import {
  type AnnotationSignature,
  type AnnotationSigner,
  type AssetHeader,
  type BoundContext,
  checkKeyMode,
  checkNotAfterRemoval,
  chunkSpan,
  containerDigest,
  decryptChunk,
  encryptChunk,
  HEADER_BYTES,
  type KeyMode,
  newAssetHeader,
  type Output,
  openBoundObject,
  type ProcessorEntry,
  parseAssetHeader,
  TAG_BYTES,
  type TargetKind,
  verifyOutputSignature,
  type Writer,
  Ygg1Error,
} from "@yggdrasil/crypto";
import { type AnnotationPayload, type EntityMeta, validate } from "@yggdrasil/specs";

/** The rows of the hierarchy; a folder is none of them. */
export type RowKind = Exclude<EntityMeta["kind"], "folder">;

/** What identifies an object's key: a row's ID with the epoch and key mode of its `enc_meta`. */
export interface ObjectKeyRef {
  readonly id: string;
  readonly epoch: number;
  readonly keyMode: KeyMode;
  /** The object key sealed to the epoch public key; exactly for `sealed` objects. */
  readonly sealedKey?: Uint8Array | null;
  /** A processor's output signature (§6.2), which a `sealed` asset needs before it is read. */
  readonly signature?: Uint8Array | null;
  /**
   * The SHA-256 of the statement of the job that wrote it, as its row states it (YGG1 1.3): the
   * signature is then version 2. Absent for outputs written before 1.3 (version 1).
   */
  readonly statementHash?: Uint8Array | null;
}

/** What a processor's output signature covers, but the root and the processor (§6.2). */
export type OutputClaim = Omit<Output, "root" | "processorId">;

/**
 * Checks a processor's output against the verified log; `which` narrows the processors that may
 * have written it. Returns the registration ID that signed it. An unsigned output, or one no
 * candidate signed, is `authentication-failed`; one no registered processor could have written
 * is `rejected`.
 */
export type VerifyOutput = (
  output: OutputClaim,
  signature: Uint8Array | null | undefined,
  which?: (processorId: string, processor: ProcessorEntry) => boolean,
) => string;

/**
 * `VerifyOutput` over the processors of a replayed log with root `root`: removed ones too, for
 * the outputs they sealed up to the epoch current at their removal (`rejected` after it).
 */
export function outputVerifier(
  root: Uint8Array,
  processors: ReadonlyMap<string, ProcessorEntry>,
): VerifyOutput {
  return (output, signature, which = () => true) => {
    if (!signature) throw new Ygg1Error("authentication-failed", "an unsigned processor output");
    const candidates = [...processors].filter(([id, processor]) => which(id, processor));
    if (candidates.length === 0) {
      throw new Ygg1Error("rejected", "no registered processor could have written this output");
    }
    for (const [processorId, processor] of candidates) {
      try {
        verifyOutputSignature(processor.ed25519, { ...output, root, processorId }, signature);
      } catch (error) {
        if (!(error instanceof Ygg1Error)) throw error;
        continue;
      }
      // Signed by a processor the log removed, for an epoch after its removal (YGG1 1.3 §6.2;
      // review finding R1-L2): whoever kept its signing key wrote it.
      checkNotAfterRemoval(processor, output.epoch);
      return processorId;
    }
    throw new Ygg1Error("authentication-failed", "no registered processor signed this output");
  };
}

/** The object key of `ref`; the caller wipes it. */
export type ObjectKeyOf = (ref: ObjectKeyRef) => Promise<Uint8Array>;

/** A row's `enc_meta` as the API lists it (bytes in base64), with what it must be bound to. */
export interface EncryptedRow {
  readonly id: string;
  /**
   * The row's parent as its plaintext column names it: the patient of a study, the study of a
   * series, the series of an asset; null for a patient and a folder.
   */
  readonly parentId: string | null;
  readonly encMeta: {
    readonly enc: string;
    readonly epoch: number;
    readonly keyMode: KeyMode;
    readonly sealedKey?: string | null;
    /** The row's metadata revision (specs/ygg1 §4.1). */
    readonly revision: number;
  };
  /** The highest metadata revision this reader verified for the row: a lower one is `rejected`. */
  readonly minRevision?: number;
  /**
   * For a row a processor wrote (YGG1 1.8, architecture §39): a derived series, with its
   * source, job and processor as its plaintext columns name them, or an asset of one. Its
   * `entity-meta` output signature must verify before the metadata is opened.
   */
  readonly writtenBy?: RowWriter | null;
}

/** Who the server says wrote a row's metadata: a processor, for a derived series' rows. */
export interface RowWriter {
  /** The processor's registration ID (a derived series' column; any for an asset). */
  readonly processor?: string | null;
  /** The output signature over the metadata (base64). */
  readonly signature: string;
  readonly statementHash?: string | null;
  /** A derived series' source series, which its metadata's `derivedFrom` must repeat. */
  readonly derivedFrom?: string | null;
  readonly job?: string | null;
}

/** A processor's metadata that verified: who signed it, for the grants of a later job. */
export type OnVerifiedRow = (
  id: string,
  epoch: number,
  sealedKey: Uint8Array,
  signer: string,
) => void;

/**
 * A row's decrypted metadata and its verified revision, or why it could not be read: a YGG1 code
 * (`authentication-failed` for a row bound to another parent, `rejected` for a rolled-back
 * revision or a `sealed` key, `malformed`), `no-epoch-key`, or `invalid-meta` when the plaintext
 * is not an `entity-meta-v1` document of the row's kind.
 */
export type OpenedRow =
  | { readonly id: string; readonly meta: EntityMeta; readonly revision: number }
  | { readonly id: string; readonly error: string };

const ENTITY_META = "urn:ygg:schema:data:entity-meta:1";

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function errorCode(error: unknown): string {
  if (error instanceof Ygg1Error) return error.code;
  if (error instanceof Error && "code" in error && typeof error.code === "string")
    return error.code;
  throw error;
}

/**
 * Decrypts and validates the metadata of rows of one kind of project `projectId`; a bad row never
 * fails the others. Members write metadata `derived`, so a `sealed` key is `rejected` (§2.3),
 * except a processor's derived series and its assets (YGG1 1.8): their `entity-meta` signature
 * must verify with `verify`, and a series' `derivedFrom` must repeat its columns
 * (`provenance-mismatch`); a member's series that names a derivation is refused too.
 */
export async function openRows(
  projectId: string,
  kind: RowKind | "folder",
  rows: readonly EncryptedRow[],
  keyOf: ObjectKeyOf,
  verify?: VerifyOutput,
  onVerified?: OnVerifiedRow,
): Promise<OpenedRow[]> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const opened: OpenedRow[] = [];
  for (const { id, parentId, encMeta, minRevision, writtenBy } of rows) {
    let key: Uint8Array | undefined;
    try {
      const { epoch, keyMode, sealedKey, revision } = encMeta;
      const derived = keyMode === "sealed" && (kind === "series" || kind === "asset");
      checkKeyMode(kind, derived ? "processor" : "member", keyMode);
      if (derived) {
        // A sealed key no processor claims is a key mode its writer does not use (§2.3).
        if (!writtenBy || !verify || !sealedKey) {
          throw new Ygg1Error("rejected", "sealed metadata that no processor claims");
        }
        const signer = verify(
          {
            type: "entity-meta",
            objectId: id,
            revision,
            epoch,
            sealedKey: fromBase64(sealedKey),
            content: fromBase64(encMeta.enc),
            statementHash: writtenBy.statementHash ? fromBase64(writtenBy.statementHash) : null,
          },
          fromBase64(writtenBy.signature),
          writtenBy.processor ? (processorId) => processorId === writtenBy.processor : undefined,
        );
        onVerified?.(id, epoch, fromBase64(sealedKey), signer);
      }
      const context: BoundContext = { type: "entity-meta", projectId, kind, parentId };
      key = await keyOf({
        id,
        epoch,
        keyMode,
        sealedKey: sealedKey ? fromBase64(sealedKey) : null,
      });
      const plaintext = openBoundObject(
        key,
        fromBase64(encMeta.enc),
        { context, objectId: id, revision },
        { minRevision },
      );
      let document: unknown;
      try {
        document = JSON.parse(decoder.decode(plaintext));
      } catch {
        opened.push({ id, error: "invalid-meta" });
        continue;
      }
      const result = validate(ENTITY_META, document);
      if (!result.ok || result.value.kind !== kind) opened.push({ id, error: "invalid-meta" });
      else if (kind === "series" && !provenanceFits(result.value, keyMode === "sealed", writtenBy))
        opened.push({ id, error: "provenance-mismatch" });
      else opened.push({ id, meta: result.value, revision });
    } catch (error) {
      opened.push({ id, error: errorCode(error) });
    } finally {
      key?.fill(0);
    }
  }
  return opened;
}

/**
 * Whether a series' metadata names a derivation exactly when a processor signed it, and then
 * the source, job and processor its row states (architecture §39).
 */
function provenanceFits(meta: EntityMeta, signed: boolean, writtenBy?: RowWriter | null): boolean {
  const named = meta.kind === "series" ? meta.derivedFrom : undefined;
  if (!signed) return named === undefined;
  return (
    named !== undefined &&
    !!writtenBy &&
    named.series === writtenBy.derivedFrom &&
    named.job === writtenBy.job &&
    named.processor === writtenBy.processor
  );
}

/** An annotation revision's payload as the API lists it (bytes in base64). */
export interface EncryptedPayload {
  /** The annotation's ID. */
  readonly id: string;
  readonly revision: number;
  /** The annotation's target, as its plaintext columns name it. */
  readonly target: { readonly kind: TargetKind; readonly id: string };
  /** The revision's task ref, `<task id>@<manifest version>`. */
  readonly task: string;
  /** Who wrote the revision, as its provenance says: members derive keys, processors seal. */
  readonly writer: Writer;
  /** For a processor's revision, the manifest entry its provenance names. */
  readonly processor?: string;
  readonly payload: {
    readonly enc: string;
    readonly epoch: number;
    readonly keyMode: KeyMode;
    readonly sealedKey?: string | null;
    /** A processor's output signature (§6.2). */
    readonly signature?: string | null;
    /** The SHA-256 of its job's statement, which a version 2 signature binds (YGG1 1.3). */
    readonly statementHash?: string | null;
    /** A member's annotation signature (YGG1 1.7 §6.5). */
    readonly signedBy?: { readonly user: string; readonly signature: string } | null;
  };
  /**
   * For a member's revision, who the row says wrote it (YGG1 1.7 §6.5): the author, or the admin
   * whose manifest edit migrated it; null for a consensus, which any admin may revise.
   */
  readonly writtenBy?: string | null;
  /** For a member's annotation, its author (the actor its provenance names). */
  readonly author?: string;
  /** A consensus's rule; absent for a reader's annotation. */
  readonly consensus?: string | null;
  /** The annotations the revision names as derived from. */
  readonly derivedFrom?: readonly string[];
}

/**
 * Whether a member's revision is signed by who the row says wrote it (YGG1 1.7 §6.5):
 * `verified` with the signer, and whether under their current key; otherwise why not: no
 * signature (`unsigned`, written before 1.7 or stripped), one that does not verify (`invalid`,
 * with the YGG1 code), or a valid signature of someone else (`not-the-writer`).
 */
export type Authorship =
  | { readonly verified: true; readonly signer: string; readonly current: boolean }
  | {
      readonly verified: false;
      readonly reason: "unsigned" | "invalid" | "not-the-writer";
      readonly signer?: string;
      readonly code?: string;
    };

/** Verifies an annotation signature against the project's replayed log (`verifyAnnotation`). */
export type VerifyAnnotation = (
  claim: Omit<AnnotationSignature, "root">,
  signature: Uint8Array,
) => AnnotationSigner;

/** Checks a member's revision's signature and signer (§6.5); never throws for a bad one. */
export function authorshipOf(
  projectId: string,
  item: EncryptedPayload,
  sealed: Uint8Array,
  verify: VerifyAnnotation,
): Authorship {
  const signed = item.payload.signedBy;
  if (!signed) return { verified: false, reason: "unsigned" };
  let current: boolean;
  let admin: boolean;
  try {
    ({ current, admin } = verify(
      {
        signer: signed.user,
        author: item.author ?? signed.user,
        annotationId: item.id,
        revision: item.revision,
        epoch: item.payload.epoch,
        context: {
          projectId,
          targetKind: item.target.kind,
          targetId: item.target.id,
          task: item.task,
        },
        consensus: item.consensus ?? null,
        derivedFrom: item.derivedFrom ?? [],
        payload: sealed,
      },
      fromBase64(signed.signature),
    ));
  } catch (error) {
    return { verified: false, reason: "invalid", signer: signed.user, code: errorCode(error) };
  }
  // A reader's revision is its author's, or a migrating admin's (a migration by anyone else is
  // not one the server would have taken from an honest client).
  const migrated = item.writtenBy && item.author && item.writtenBy !== item.author;
  if ((item.writtenBy && item.writtenBy !== signed.user) || (migrated && !admin)) {
    return { verified: false, reason: "not-the-writer", signer: signed.user };
  }
  return { verified: true, signer: signed.user, current };
}

/**
 * A revision's decrypted payload (`annotation/payload-v1`; its body is checked by the type's
 * plugin, not here), or why it could not be read: a YGG1 code, `no-epoch-key`, or
 * `invalid-payload` when the plaintext is not a payload document.
 */
export type OpenedPayload =
  | {
      readonly id: string;
      readonly revision: number;
      readonly payload: AnnotationPayload;
      /** For a processor's payload, the registration whose signature verified. */
      readonly signer?: string;
      /** For a member's payload, whether its signature names its writer (YGG1 1.7 §6.5). */
      readonly authorship?: Authorship;
    }
  | { readonly id: string; readonly revision: number; readonly error: string };

const PAYLOAD = "urn:ygg:schema:annotation:payload:1";

/**
 * Decrypts annotation payloads of project `projectId` (small objects of type
 * `annotation-payload`, bound to the annotation ID, the revision, the target and the task ref);
 * a bad one never fails the others.
 *
 * Members write version 2 with `derived` keys; a member's payload with a `sealed` key is
 * `rejected` (§2.3). Processors' payloads (`sealed` keys) are version 2 too and must carry the
 * signature of a processor the log registered for the manifest entry their provenance names
 * (§6.2): a payload the server sealed to the epoch key itself never opens.
 *
 * `floors` holds the highest revision opened so far per annotation (review finding R1-L9): a
 * lower revision is `rejected`, so a server cannot serve a revision older than one this reader
 * has seen. Each payload that opens raises its annotation's floor.
 */
export async function openPayloads(
  projectId: string,
  items: readonly EncryptedPayload[],
  keyOf: ObjectKeyOf,
  verify: VerifyOutput,
  floors: Map<string, number> = new Map(),
  verifyAnnotation?: VerifyAnnotation,
): Promise<OpenedPayload[]> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const opened: OpenedPayload[] = [];
  for (const item of items) {
    const { id, revision, target, task, writer, processor, payload } = item;
    let key: Uint8Array | undefined;
    try {
      const floor = floors.get(id);
      if (floor !== undefined && revision < floor) {
        throw new Ygg1Error(
          "rejected",
          `revision ${revision} of annotation ${id} is older than revision ${floor}, already read`,
        );
      }
      const { epoch, keyMode, sealedKey } = payload;
      checkKeyMode("annotation", writer, keyMode);
      const sealed = fromBase64(payload.enc);
      const sealedBytes = sealedKey ? fromBase64(sealedKey) : null;
      let signer: string | undefined;
      if (writer === "processor") {
        if (!sealedBytes) throw new Ygg1Error("malformed", "a sealed payload without its key");
        signer = verify(
          {
            type: "annotation-payload",
            objectId: id,
            revision,
            epoch,
            sealedKey: sealedBytes,
            content: sealed,
            statementHash: payload.statementHash ? fromBase64(payload.statementHash) : null,
          },
          payload.signature ? fromBase64(payload.signature) : null,
          (_, entry) => processor === undefined || entry.entryId === processor,
        );
      }
      key = await keyOf({ id, epoch, keyMode, sealedKey: sealedBytes });
      const plaintext = openBoundObject(key, sealed, {
        context: {
          type: "annotation-payload",
          projectId,
          targetKind: target.kind,
          targetId: target.id,
          task,
        },
        objectId: id,
        revision,
      });
      let document: unknown;
      try {
        document = JSON.parse(decoder.decode(plaintext));
      } catch {
        opened.push({ id, revision, error: "invalid-payload" });
        continue;
      }
      const result = validate(PAYLOAD, document);
      // Authenticated at this revision: never accept an older one of this annotation again.
      floors.set(id, Math.max(revision, floors.get(id) ?? 0));
      const authorship =
        writer === "member" && verifyAnnotation
          ? authorshipOf(projectId, item, sealed, verifyAnnotation)
          : undefined;
      opened.push(
        result.ok
          ? {
              id,
              revision,
              payload: result.value,
              ...(signer && { signer }),
              ...(authorship && { authorship }),
            }
          : { id, revision, error: "invalid-payload" },
      );
    } catch (error) {
      opened.push({ id, revision, error: errorCode(error) });
    } finally {
      key?.fill(0);
    }
  }
  return opened;
}

/** The header of an asset container, checked against the epoch and key mode of its row. */
export async function assetHeader(asset: ObjectKeyRef, bytes: Uint8Array): Promise<AssetHeader> {
  const header = await parseAssetHeader(bytes);
  if (header.epoch !== asset.epoch || header.keyMode !== asset.keyMode) {
    throw new Ygg1Error("malformed", "the container's header does not match its row");
  }
  return header;
}

/**
 * Checks a `sealed` asset (a processor's output) before it is read: the signature of a processor
 * the log registered over its sealed key and the container's 37-byte header (§6.2), whose hash
 * every chunk binds. Members' assets (`derived`) need none. Returns the registration that signed
 * it (undefined for a member's asset).
 */
export function verifyAsset(
  asset: ObjectKeyRef,
  header: Uint8Array,
  verify: VerifyOutput,
  writer?: string,
): string | undefined {
  if (asset.keyMode !== "sealed") return undefined;
  if (!asset.sealedKey) throw new Ygg1Error("malformed", "a sealed asset without its key");
  return verify(
    {
      type: "asset",
      objectId: asset.id,
      epoch: asset.epoch,
      sealedKey: asset.sealedKey,
      content: header.subarray(0, HEADER_BYTES),
      statementHash: asset.statementHash ?? null,
    },
    asset.signature,
    // The processor whose verified payload names the asset, when one does (review finding
    // R2-I2): any other registration's signature is not that output's.
    writer === undefined ? undefined : (processorId) => processorId === writer,
  );
}

/**
 * The plaintext of consecutive chunks from `first`, whose sealed bytes `sealed` holds exactly
 * (a Range read from the start of chunk `first`). Every chunk is authenticated, the last one
 * with its final-chunk flag.
 */
export function decryptChunks(
  key: Uint8Array,
  assetId: string,
  header: AssetHeader,
  first: number,
  sealed: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  let length = 0;
  for (let index = first, offset = 0; offset < sealed.length; index++) {
    const span = chunkSpan(header, index);
    const end = offset + span.end - span.start;
    if (end > sealed.length) throw new Ygg1Error("malformed", "a chunk is cut short");
    const plain = decryptChunk(key, assetId, header, index, sealed.subarray(offset, end));
    parts.push(plain);
    length += plain.length;
    offset = end;
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** What an upload declares of a new asset before sending it (`POST …/assets`). */
export interface SealedAsset {
  /** The container's 37 header bytes. */
  readonly header: Uint8Array;
  /** Container bytes. */
  readonly size: number;
  /** SHA-256 of the container. */
  readonly sha256: Uint8Array;
}

/**
 * What the crypto worker keeps of an asset it sealed, so that it seals ranges of that container
 * again (`encryptChunks`) and nothing else (G2-L1): the header it made, whose nonce prefix no
 * other plaintext gets, and the SHA-256 of each chunk's plaintext. A run whose plaintext differs
 * from what was sealed is refused before anything is encrypted, so the page cannot have two
 * plaintexts sealed under one (key, nonce).
 */
export interface AssetSeal {
  readonly assetId: string;
  readonly header: AssetHeader;
  /** SHA-256 of each chunk's plaintext, 32 bytes per chunk in order. */
  readonly chunkDigests: Uint8Array;
}

const DIGEST_BYTES = 32;

async function plaintextDigest(chunk: Uint8Array): Promise<Uint8Array> {
  // A copy: subtle.digest takes an ArrayBuffer-backed view.
  return new Uint8Array(await crypto.subtle.digest("SHA-256", chunk.slice()));
}

/**
 * A new container for the plaintext of asset `assetId` under `epoch`: its header, size and
 * SHA-256, and the seal `encryptChunks` takes. The ciphertext is hashed one chunk at a time and
 * not kept.
 */
export async function sealAsset(
  key: Uint8Array,
  assetId: string,
  epoch: number,
  plaintext: Uint8Array,
): Promise<SealedAsset & { readonly seal: AssetSeal }> {
  const header = await newAssetHeader("derived", epoch, plaintext.length);
  const chunkDigests = new Uint8Array(header.chunkCount * DIGEST_BYTES);
  for (let index = 0; index < header.chunkCount; index++) {
    const start = index * header.chunkSize;
    const span = chunkSpan(header, index);
    const chunk = plaintext.subarray(start, start + span.end - span.start - TAG_BYTES);
    chunkDigests.set(await plaintextDigest(chunk), index * DIGEST_BYTES);
  }
  return {
    header: header.bytes,
    size: header.containerLength,
    sha256: containerDigest(key, assetId, header, plaintext),
    seal: { assetId, header, chunkDigests },
  };
}

/**
 * The sealed chunks from `first` whose plaintext `plaintext` holds exactly: the container's
 * bytes from the start of chunk `first`, under the header of `seal`. Refuses (`invalid-argument`)
 * a run that is cut short or whose plaintext is not the sealed asset's, before encrypting any of it.
 */
export async function encryptChunks(
  key: Uint8Array,
  seal: AssetSeal,
  first: number,
  plaintext: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const { assetId, header, chunkDigests } = seal;
  if (!Number.isSafeInteger(first) || first < 0 || first >= header.chunkCount) {
    throw new Ygg1Error("invalid-argument", "no such chunk");
  }
  const chunks: Uint8Array[] = [];
  for (let index = first, offset = 0; offset < plaintext.length || index === first; index++) {
    if (index >= header.chunkCount) throw new Ygg1Error("invalid-argument", "past the last chunk");
    const span = chunkSpan(header, index);
    const end = offset + span.end - span.start - TAG_BYTES;
    if (end > plaintext.length) throw new Ygg1Error("invalid-argument", "a chunk is cut short");
    const chunk = plaintext.subarray(offset, end);
    const expected = chunkDigests.subarray(index * DIGEST_BYTES, (index + 1) * DIGEST_BYTES);
    const digest = await plaintextDigest(chunk);
    if (!digest.every((byte, i) => byte === expected[i])) {
      throw new Ygg1Error("invalid-argument", "a chunk differs from the sealed plaintext");
    }
    chunks.push(chunk);
    offset = end;
  }
  const sealed = chunks.map((chunk, i) => encryptChunk(key, assetId, header, first + i, chunk));
  const out = new Uint8Array(sealed.reduce((length, chunk) => length + chunk.length, 0));
  let offset = 0;
  for (const chunk of sealed) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
