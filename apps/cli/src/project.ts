/**
 * A project as an uploader's client sees it (`docs/architecture.md` §4.5, §5): its signed log
 * replayed and checked against the pins kept on this machine, the epoch keys the member's wrap
 * opens, the published manifest checked against the log, the `deid-uid` secret, and the index of
 * patients, studies and series (each row's `enc_meta` opened against its kind, parent and
 * revision, YGG1 1.1).
 */
import {
  type BoundContext,
  deriveObjectKey,
  type EpochKey,
  epochSecret,
  type Identity,
  type LogState,
  openBoundObject,
  openEpochChain,
  recordHash,
  replayLog,
  sealBoundObject,
  signAnnotation,
  uuidv7,
  verifyAnnotation,
} from "@yggdrasil/crypto";
import {
  type AnnotationPayload,
  type EntityMeta,
  type Manifest,
  onlyConfigErrors,
  type PatientMeta,
  type SeriesMeta,
  type StudyMeta,
  validate,
} from "@yggdrasil/specs";
import type { SealedMeta } from "@yggdrasil/upload/layout";
import { ApiError, type Schemas, type Session, unwrap } from "./api.ts";
import { fromBase64, sameBytes, sha256Hex, toBase64, toHex } from "./bytes.ts";
import { type Pin, readPin, writePin } from "./config.ts";

const LOG_PAGE = 1000;
const ROW_PAGE = 1000;
const ENTITY_META = "urn:ygg:schema:data:entity-meta:1";
const ANNOTATION_PAYLOAD = "urn:ygg:schema:annotation:payload:1";
const MANIFEST = "urn:ygg:schema:manifest:1";
export const DEID_SECRET = "deid-uid";

export class ProjectError extends Error {
  constructor(
    readonly code:
      | "not-found"
      | "not-allowed"
      | "not-active"
      | "no-manifest"
      | "log-alert"
      | "manifest-mismatch"
      | "no-secret"
      | "no-wrap",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProjectError";
  }
}

export interface PatientEntry {
  readonly id: string;
  readonly siteId: string;
  readonly meta: PatientMeta;
  readonly revision: number;
  readonly completion: Readonly<Record<string, boolean>>;
}

export interface StudyEntry {
  readonly id: string;
  readonly patientId: string;
  readonly ordinal: number;
  readonly meta: StudyMeta;
}

export interface SeriesEntry {
  readonly id: string;
  readonly studyId: string;
  readonly modality: string;
  readonly plugin: string;
  readonly assetCount: number;
  readonly meta: SeriesMeta;
  readonly revision: number;
}

/** The decrypted rows an upload needs: existing patients by pseudonym, their studies and series. */
export class ProjectIndex {
  readonly patients = new Map<string, PatientEntry>();
  readonly studies = new Map<string, StudyEntry>();
  readonly series = new Map<string, SeriesEntry>();
  /** Rows that did not open or verify, left out. */
  unreadable = 0;

  byPseudonym(pseudonym: string): PatientEntry | undefined {
    const wanted = pseudonym.trim();
    if (!wanted) return undefined;
    for (const patient of this.patients.values()) {
      if (patient.meta.pseudonym === wanted) return patient;
    }
    return undefined;
  }

  studiesOf(patientId: string): StudyEntry[] {
    return [...this.studies.values()].filter((study) => study.patientId === patientId);
  }

  seriesOf(studyId: string): SeriesEntry[] {
    return [...this.series.values()].filter((series) => series.studyId === studyId);
  }
}

export interface FolderEntry {
  readonly id: string;
  readonly name?: string;
}

/** A project the member opened: its verified state and keys. */
export class Project {
  /** Epoch secrets by epoch, from the member's wrap. */
  private secrets = new Map<number, Uint8Array>();
  epoch = 0;

  private constructor(
    readonly session: Session,
    readonly server: string,
    readonly userId: string,
    private readonly identity: Identity,
    readonly summary: Schemas["ProjectOut"],
    public log: LogState,
  ) {}

  get id(): string {
    return this.summary.id;
  }

  private get params() {
    return { params: { path: { project_id: this.id } } };
  }

  /** Opens the project named by `ref` (its slug or ID), which must allow this member to upload. */
  static async open(
    session: Session,
    server: string,
    userId: string,
    identity: Identity,
    ref: string,
  ): Promise<Project> {
    const projects: Schemas["ProjectOut"][] = [];
    let after: string | undefined;
    for (;;) {
      const page = unwrap(
        await session.api.GET("/v1/projects", {
          params: { query: { limit: 500, ...(after ? { after } : {}) } },
        }),
      );
      projects.push(...page);
      if (page.length < 500) break;
      after = page.at(-1)?.id;
    }
    const summary = projects.find((p) => p.slug === ref || p.id === ref);
    if (!summary) throw new ProjectError("not-found", `No project ${ref} among yours.`);
    if (!summary.membership?.permissions.includes("data.upload")) {
      throw new ProjectError("not-allowed", `You may not upload to ${summary.slug}.`);
    }
    if (summary.status !== "active") {
      throw new ProjectError("not-active", `${summary.slug} is ${summary.status}: no uploads.`);
    }
    const log = await verifiedLog(session, server, userId, summary.id);
    const project = new Project(session, server, userId, identity, summary, log);
    await project.refreshKeys();
    return project;
  }

  /** Reads the log and the wrap again: after `stale-epoch`, the epoch rotated. */
  async refreshKeys(): Promise<void> {
    this.log = await verifiedLog(this.session, this.server, this.userId, this.id);
    const wrap = await this.session.api
      .GET("/v1/projects/{project_id}/wrap", this.params)
      .then(unwrap)
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) {
          throw new ProjectError(
            "no-wrap",
            "You cannot open this project's data yet: ask one of its admins to let you in.",
          );
        }
        throw error;
      });
    const keys: Map<number, EpochKey> = await openEpochChain(
      this.id,
      this.identity.x25519.privateKey,
      {
        epoch: wrap.epoch,
        key: fromBase64(wrap.key),
        chain: wrap.chain.map((c) => ({ epoch: c.epoch, key: fromBase64(c.key) })),
      },
      this.log.epochs,
    );
    const secrets = new Map<number, Uint8Array>();
    for (const [epoch, key] of keys) secrets.set(epoch, await epochSecret(this.id, key));
    this.secrets = secrets;
    this.epoch = Math.max(...keys.keys());
  }

  private secret(epoch: number): Uint8Array {
    const secret = this.secrets.get(epoch);
    if (!secret) throw new Error(`no key of epoch ${epoch}`);
    return secret;
  }

  /** The derived key of object `id` under the current epoch. */
  objectKey(id: string): Uint8Array {
    return deriveObjectKey(this.secret(this.epoch), id);
  }

  /**
   * Validates `meta` against `entity-meta-v1` and seals it as row `id`'s `enc_meta`, bound to the
   * project, its kind, `parentId` and `revision` (YGG1 1.1), under the current epoch.
   */
  sealMeta(
    id: string,
    meta: EntityMeta,
    parentId: string | null,
    revision = 0,
  ): Schemas["EncMeta"] {
    const checked = validate(ENTITY_META, meta);
    if (!checked.ok) throw new Error(`invalid entity-meta: ${JSON.stringify(checked.errors)}`);
    const context = { type: "entity-meta", projectId: this.id, kind: meta.kind, parentId };
    const enc = sealBoundObject(
      this.objectKey(id),
      new TextEncoder().encode(JSON.stringify(meta)),
      { context: context as BoundContext, objectId: id, revision },
    );
    return { enc: toBase64(enc), epoch: this.epoch, keyMode: "derived", revision };
  }

  /**
   * Seals revision 1 of annotation `annotationId`'s payload (`annotation-payload`, YGG1 1.1)
   * bound to its target and task ref, under the current epoch, and signs it as this member (YGG1
   * 1.7 §6.5) over the verified log's root, as the web app's worker does: an imported annotation
   * is the importer's, no consensus, derived from nothing.
   */
  sealAnnotation(
    annotationId: string,
    target: { readonly kind: "patient" | "study" | "series" | "asset"; readonly id: string },
    task: string,
    payload: unknown,
  ): Schemas["Payload"] {
    const context = {
      type: "annotation-payload",
      projectId: this.id,
      targetKind: target.kind,
      targetId: target.id,
      task,
    } as const;
    const key = this.objectKey(annotationId);
    let sealed: Uint8Array;
    try {
      sealed = sealBoundObject(key, new TextEncoder().encode(JSON.stringify(payload)), {
        context: context as BoundContext,
        objectId: annotationId,
        revision: 1,
      });
    } finally {
      key.fill(0);
    }
    const signature = signAnnotation(this.identity.ed25519.privateKey, {
      root: this.log.root,
      signer: this.userId,
      author: this.userId,
      annotationId,
      revision: 1,
      epoch: this.epoch,
      context: { projectId: this.id, targetKind: target.kind, targetId: target.id, task },
      consensus: null,
      derivedFrom: [],
      payload: sealed,
    });
    return {
      enc: toBase64(sealed),
      epoch: this.epoch,
      keyMode: "derived",
      signedBy: { user: this.userId, signature: toBase64(signature) },
    };
  }

  /** Opens a member's annotation at its current revision; undefined when it does not open. */
  openAnnotation(row: Schemas["AnnotationOut"]): AnnotationPayload | undefined {
    const { enc, epoch, keyMode } = row.payload;
    if (keyMode !== "derived" || !this.secrets.has(epoch)) return undefined;
    const context = {
      type: "annotation-payload",
      projectId: this.id,
      targetKind: row.target.kind,
      targetId: row.target.id,
      task: row.task,
    } as const;
    try {
      const plaintext = openBoundObject(
        deriveObjectKey(this.secret(epoch), row.id),
        fromBase64(enc),
        { context: context as BoundContext, objectId: row.id, revision: row.revision },
      );
      const payload: unknown = JSON.parse(new TextDecoder().decode(plaintext));
      return validate(ANNOTATION_PAYLOAD, payload).ok ? (payload as AnnotationPayload) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether an imported annotation's current revision is signed by a member the verified log
   * knows (YGG1 1.7 §6.5): any member who may import may have revised it.
   */
  signatureVerifies(row: Schemas["AnnotationOut"]): boolean {
    const { enc, epoch, signedBy } = row.payload;
    const { actor, derivedFrom } = row.provenance;
    if (!signedBy || actor.kind !== "user") return false;
    try {
      verifyAnnotation(
        this.log,
        {
          signer: signedBy.user,
          author: actor.id,
          annotationId: row.id,
          revision: row.revision,
          epoch,
          context: {
            projectId: this.id,
            targetKind: row.target.kind,
            targetId: row.target.id,
            task: row.task,
          },
          consensus: null,
          derivedFrom: derivedFrom ?? [],
          payload: fromBase64(enc),
        },
        fromBase64(signedBy.signature),
      );
      return true;
    } catch {
      return false;
    }
  }

  /** The key of asset `id`, which a member sealed under `epoch`. */
  assetKey(id: string, epoch: number): Uint8Array {
    return deriveObjectKey(this.secret(epoch), id);
  }

  /** Opens a row's `enc_meta`; undefined when it does not open or verify. */
  private openMeta(
    id: string,
    kind: EntityMeta["kind"],
    parentId: string | null,
    encMeta: Schemas["EncMeta"],
  ): EntityMeta | undefined {
    if (encMeta.keyMode !== "derived" || !this.secrets.has(encMeta.epoch)) return undefined;
    try {
      const plaintext = openBoundObject(
        deriveObjectKey(this.secret(encMeta.epoch), id),
        fromBase64(encMeta.enc),
        {
          context: { type: "entity-meta", projectId: this.id, kind, parentId } as BoundContext,
          objectId: id,
          revision: encMeta.revision,
        },
      );
      const meta = JSON.parse(new TextDecoder().decode(plaintext)) as EntityMeta;
      return validate(ENTITY_META, meta).ok && meta.kind === kind ? meta : undefined;
    } catch {
      return undefined;
    }
  }

  /** The published manifest, checked against the version and hash the verified log records. */
  async manifest(): Promise<Manifest> {
    const recorded = this.log.manifest;
    if (!recorded)
      throw new ProjectError("no-manifest", "The project's settings are not published yet.");
    const row = unwrap(
      await this.session.api.GET("/v1/projects/{project_id}/manifests/{version}", {
        params: { path: { project_id: this.id, version: recorded.version } },
      }),
    );
    const text = row.manifest;
    if (typeof text !== "string" || (await sha256Hex(text)) !== toHex(recorded.sha256)) {
      throw new ProjectError(
        "manifest-mismatch",
        "The project's settings could not be checked. Ask the project's admins.",
      );
    }
    const manifest = JSON.parse(text) as Manifest;
    const checked = validate(MANIFEST, manifest);
    // A version published before contracts 1.72.0 may hold a config the schema now refuses: it
    // is read as it is (its next publication fixes it).
    if (!checked.ok && !onlyConfigErrors(checked.errors)) {
      throw new ProjectError(
        "manifest-mismatch",
        "The project's settings are not valid. Ask the project's admins.",
      );
    }
    return manifest;
  }

  /**
   * The project's `deid-uid` secret, created first (create-only) when the project has none and
   * this member may edit the manifest, as the web app's upload page does.
   */
  async deidSecret(): Promise<Uint8Array> {
    const read = async () => {
      const secrets = unwrap(
        await this.session.api.GET("/v1/projects/{project_id}/secrets", this.params),
      );
      const found = secrets.find((s) => s.name === DEID_SECRET);
      if (!found) return undefined;
      const { enc, epoch, id } = found.value;
      if (!this.secrets.has(epoch)) throw new Error(`no key of epoch ${epoch}`);
      return openBoundObject(deriveObjectKey(this.secret(epoch), id), fromBase64(enc), {
        context: { type: "project-secret", projectId: this.id },
        objectId: id,
      });
    };
    const known = await read();
    if (known) return known;
    if (!this.summary.membership?.permissions.includes("manifest.edit")) {
      throw new ProjectError(
        "no-secret",
        "The project is not ready for uploads yet: an admin opens its Upload page once.",
      );
    }
    const value = crypto.getRandomValues(new Uint8Array(32));
    const id = uuidv7();
    const enc = sealBoundObject(this.objectKey(id), value, {
      context: { type: "project-secret", projectId: this.id },
      objectId: id,
    });
    try {
      unwrap(
        await this.session.api.POST("/v1/projects/{project_id}/secrets/{name}", {
          params: { path: { project_id: this.id, name: DEID_SECRET } },
          body: { id, epoch: this.epoch, enc: toBase64(enc) },
        }),
      );
      return value;
    } catch (error) {
      if (!(error instanceof ApiError && error.slug === "secret-exists")) throw error;
      const stored = await read();
      if (!stored) throw error;
      return stored;
    }
  }

  /** The sites, by name. */
  async sites(): Promise<Schemas["SiteOut"][]> {
    return unwrap(await this.session.api.GET("/v1/projects/{project_id}/sites", this.params));
  }

  /** The folders of patients (spec §6), their names opened; `name` is missing where it does not. */
  async folders(): Promise<FolderEntry[]> {
    const { items } = unwrap(
      await this.session.api.GET("/v1/projects/{project_id}/folders", this.params),
    );
    return items.map(({ id, encMeta }) => {
      const meta = this.openMeta(id, "folder", null, encMeta);
      return { id, ...(meta?.kind === "folder" && { name: meta.name }) };
    });
  }

  /** Makes a folder; the server lets admins only. */
  async createFolder(name: string): Promise<string> {
    const id = uuidv7();
    unwrap(
      await this.session.api.POST("/v1/projects/{project_id}/folders", {
        ...this.params,
        body: { id, encMeta: this.sealMeta(id, { kind: "folder", name }, null) },
      }),
    );
    return id;
  }

  /** Every live patient, study and series the member can read, decrypted. */
  async index(): Promise<ProjectIndex> {
    const index = new ProjectIndex();
    const { api } = this.session;
    const path = { project_id: this.id };
    const all = async <T>(
      list: (cursor: string | undefined) => Promise<{ items: T[]; next: string | null }>,
    ) => {
      const items: T[] = [];
      let cursor: string | undefined;
      do {
        const page = await list(cursor);
        items.push(...page.items);
        cursor = page.next ?? undefined;
      } while (cursor);
      return items;
    };
    const query = (cursor: string | undefined) => ({
      limit: ROW_PAGE,
      ...(cursor ? { cursor } : {}),
    });
    const patients = await all(async (cursor) =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/patients", {
          params: { path, query: query(cursor) },
        }),
      ),
    );
    for (const row of patients) {
      if (row.deletedAt) continue;
      const meta = this.openMeta(row.id, "patient", null, row.encMeta);
      if (meta?.kind !== "patient") {
        index.unreadable++;
        continue;
      }
      index.patients.set(row.id, {
        id: row.id,
        siteId: row.siteId,
        meta,
        revision: row.encMeta.revision,
        completion: row.completion,
      });
    }
    const studies = await all(async (cursor) =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/studies", {
          params: { path, query: query(cursor) },
        }),
      ),
    );
    for (const row of studies) {
      if (row.deletedAt) continue;
      const meta = this.openMeta(row.id, "study", row.patientId, row.encMeta);
      if (meta?.kind !== "study") {
        index.unreadable++;
        continue;
      }
      index.studies.set(row.id, {
        id: row.id,
        patientId: row.patientId,
        ordinal: row.ordinal,
        meta,
      });
    }
    const series = await all(async (cursor) =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/series", {
          params: { path, query: query(cursor) },
        }),
      ),
    );
    for (const row of series) {
      if (row.deletedAt) continue;
      const meta = this.openMeta(row.id, "series", row.studyId, row.encMeta);
      if (meta?.kind !== "series") {
        index.unreadable++;
        continue;
      }
      index.series.set(row.id, {
        id: row.id,
        studyId: row.studyId,
        modality: row.modality,
        plugin: row.plugin,
        assetCount: row.assetCount,
        meta,
        revision: row.encMeta.revision,
      });
    }
    return index;
  }

  /**
   * A series' complete source assets with their decrypted metadata, as the web app reads them for
   * a re-upload. Only rows filed under this series, opened against it: one its writer
   * sealed under another series does not open, and is left out like any that does not.
   */
  async storedAssets(seriesId: string): Promise<SealedMeta[]> {
    const assets: SealedMeta[] = [];
    let cursor: string | undefined;
    do {
      const page = unwrap(
        await this.session.api.GET("/v1/projects/{project_id}/assets", {
          params: {
            path: { project_id: this.id },
            query: { seriesId, role: "source", limit: ROW_PAGE, ...(cursor ? { cursor } : {}) },
          },
        }),
      );
      for (const row of page.items) {
        if (row.seriesId !== seriesId || row.state !== "complete" || row.deletedAt) continue;
        const meta = this.openMeta(row.id, "asset", seriesId, row.encMeta);
        if (meta?.kind === "asset") assets.push({ id: row.id, meta });
      }
      cursor = page.next ?? undefined;
    } while (cursor);
    return assets;
  }
}

/**
 * The project's log, replayed and checked against this machine's pins: the root must be the one
 * pinned, and the log must still hold the pinned head (a rollback or a fork is refused). The
 * first contact pins what it replayed (trust on first use, as a browser's). The pins move on to
 * the new head.
 */
async function verifiedLog(
  session: Session,
  server: string,
  userId: string,
  projectId: string,
): Promise<LogState> {
  const entries: Schemas["LogEntry"][] = [];
  let after = 0;
  for (;;) {
    const page = unwrap(
      await session.api.GET("/v1/projects/{project_id}/log", {
        params: { path: { project_id: projectId }, query: { after, limit: LOG_PAGE } },
      }),
    );
    entries.push(...page);
    if (page.length < LOG_PAGE) break;
    after = page.at(-1)?.seq ?? after;
  }
  const pin: Pin | undefined = await readPin(server, userId, projectId);
  const bytes = entries.map((e) => ({
    record: fromBase64(e.record),
    signature: fromBase64(e.signature),
  }));
  let state: LogState;
  try {
    state = await replayLog(projectId, bytes, pin ? { root: hexBytes(pin.root) } : {});
  } catch (error) {
    throw new ProjectError(
      "log-alert",
      "Something is wrong with this project, so nothing was sent. Ask the project's admins.",
      { cause: error },
    );
  }
  if (pin) {
    const pinned = bytes[pin.seq - 1];
    if (
      state.head.seq < pin.seq ||
      !pinned ||
      !sameBytes(await recordHash(pinned.record), hexBytes(pin.head))
    ) {
      throw new ProjectError(
        "log-alert",
        "This project changed in a way this machine cannot confirm, so nothing was sent. " +
          "Ask the project's admins.",
      );
    }
  }
  await writePin(server, userId, projectId, {
    root: toHex(state.root),
    seq: state.head.seq,
    head: toHex(state.head.hash),
  });
  return state;
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}
