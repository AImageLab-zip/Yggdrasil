/**
 * Fresh keyed projects for tests that change members, so they never touch `seed-demo`.
 *
 * `FreshProject.create` creates an admin, a project shell (`ygg-admin create-project`), its
 * genesis record, epoch 1 and a `deid-uid` secret, all from Node with `@yggdrasil/crypto` as a
 * browser would; `createShell` stops at the shell, for the setup wizard. The admin's identity
 * has a device key the test holds, so a browser signs in as the same admin with
 * `unlockWithDeviceKey` (or `signInWithDevice`).
 * `Account` sets up keys for someone who never opens a browser. `createActive` goes on to admit a
 * second admin (which makes the project active), add sites and publish a manifest, for uploads.
 * `createSeries` (with `addStudy` and `addSeries`) and `annotate` write a patient, study and series
 * and annotations on them, as a member's app does (`enc_meta` and payloads under epoch 1), for tests that need data.
 * `registerProcessor` registers a processor entry of the manifest with fresh keys, and
 * `propose` has it write a result through the SDK (a job created as a member's client does, then
 * `ygg-processor run --once` with the suite's test processor, `processor/e2e_proposals.py`);
 * `annotation` and `readAsset` open what members wrote. `remove` removes a member with the
 * rotation, and `forkHead` rewrites the last record in the database, as an operator could.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  type BoundContext,
  createKeyBundle,
  createProjectEpoch,
  decryptAsset,
  deriveObjectKey,
  type EpochKey,
  encryptAsset,
  epochSecret,
  generateIdentity,
  grantsDigest,
  type Identity,
  type LogRecord,
  type LogState,
  openBoundObject,
  openEpochChain,
  openKey,
  type RecordBody,
  ready,
  replayLog,
  rotateEpoch,
  sealBoundObject,
  sealKey,
  signAnnotation,
  signJobStatement,
  signRecord,
  statementParameters,
  uuidv7,
  wrapEpochKeyFor,
} from "@yggdrasil/crypto";
import { fromBase64, ok, type Schemas, Session, toBase64 } from "../../../scripts/seed/client.ts";
import { importDeviceKey, seedPasswordSecret } from "../../../scripts/seed/project.ts";
import { API_PORT, API_URL, WEB_URL } from "./env.ts";
import { createUser, type DeviceKey, operatorSql, run, uniqueEmail, yggAdmin } from "./helpers.ts";

/** Where the suite's test processor lives (`e2e_proposals.py`). */
const PROCESSOR_DIR = new URL("./processor/", import.meta.url).pathname;

/** What a spec's processor descriptor needs to say for `propose`. */
export interface E2eDescriptor {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly outputs: readonly { readonly id: string; readonly type: string }[];
  readonly [key: string]: unknown;
}

interface RegisteredProcessor {
  readonly entry: string;
  readonly id: string;
  readonly identity: Identity;
  readonly token: string;
  /** The descriptor's exact bytes, which the record commits to. */
  readonly bytes: Buffer;
  readonly descriptor: E2eDescriptor;
  /** The entry's output bindings in the manifest. */
  readonly outputs: readonly { output: string; task: string }[];
}

/** One output the test processor writes (`e2e_proposals.py`'s plan). */
interface PlannedOutput {
  readonly output: string;
  readonly target: { readonly kind: string; readonly id: string };
  /** `{ body, selector? }`; `"$asset"` stands for the output's asset ID. */
  readonly payload?: unknown;
  /** A mask of the target series written with `add_labelmap`: its values and labels. */
  readonly segments?: readonly (readonly [number, string])[];
  /** The asset's plaintext, base64, uploaded for `target`. */
  readonly asset?: string;
  /** The video frame of a mask of one. */
  readonly frame?: number;
}

/** `identity` as an SDK keys file (`ygg-processor keygen`'s format). */
function processorKeys(identity: Identity) {
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  return {
    format: "yggdrasil-processor-keys",
    version: 1,
    x25519: { private: b64(identity.x25519.privateKey), public: b64(identity.x25519.publicKey) },
    ed25519: { seed: b64(identity.ed25519.privateKey), public: b64(identity.ed25519.publicKey) },
  };
}

/** A signed-in account with identity keys set up from Node. */
export class Account {
  readonly email: string;
  readonly session: Session;
  readonly userId: string;
  readonly identity: Identity;
  /** The device key of the account's one slot, which a browser holds with `holdDeviceKey`. */
  readonly device: DeviceKey;

  private constructor(
    email: string,
    session: Session,
    userId: string,
    identity: Identity,
    device: DeviceKey,
  ) {
    this.email = email;
    this.session = session;
    this.userId = userId;
    this.identity = identity;
    this.device = device;
  }

  /** Signs `email` in (creating the account) and sets up identity keys with a device key. */
  static async create(email: string): Promise<Account> {
    await ready();
    createUser(email);
    const session = new Session(API_URL, WEB_URL);
    const me = await session.signIn(email);
    const identity = generateIdentity();
    const raw = randomBytes(32);
    const { bundle } = await createKeyBundle(identity, me.id, [
      { kind: "device", key: await importDeviceKey(raw) },
      await seedPasswordSecret(),
    ]);
    const device = {
      userId: me.id,
      deviceSlot: bundle.slots[0]?.id ?? "",
      deviceKey: toBase64(raw),
    };
    const account = new Account(email, session, me.id, identity, device);
    ok(
      await session.api.PUT("/v1/me/keys", {
        body: {
          x25519: toBase64(account.identity.x25519.publicKey),
          ed25519: toBase64(account.identity.ed25519.publicKey),
          bundle: toBase64(bundle.sealed),
          slots: bundle.slots.map((s) => ({
            id: s.id,
            kind: s.kind,
            wrapped: toBase64(s.wrapped),
          })),
        },
      }),
      `setting the keys of ${email}`,
    );
    return account;
  }
}

let operator: Promise<Account> | undefined;

/** The suite's operator: a superadmin who offers processors in the catalog. */
function catalogOperator(): Promise<Account> {
  operator ??= (async () => {
    const account = await Account.create(uniqueEmail("operator"));
    createUser(account.email, { superadmin: true });
    return account;
  })();
  return operator;
}

/** Offers a processor's exact descriptor bytes and public keys to one project's admins. */
async function offerToProject(projectId: string, bytes: Buffer, identity: Identity) {
  const { session } = await catalogOperator();
  const offered = await session.api.POST("/v1/admin/processor-catalog", {
    body: {
      descriptorBytes: toBase64(bytes),
      publicKeys: {
        x25519: toBase64(identity.x25519.publicKey),
        ed25519: toBase64(identity.ed25519.publicKey),
      },
      project: projectId,
    },
  });
  if (offered.response.status === 409) {
    // Offered to this project already (a second processor of the same file): these keys now.
    const entries = ok(await session.api.GET("/v1/admin/processor-catalog"), "the catalog");
    const sha256 = createHash("sha256").update(bytes).digest("base64");
    const entry = entries.find(
      (e) => e.descriptorSha256 === sha256 && e.project === projectId && !e.withdrawnAt,
    );
    if (!entry) throw new Error("the catalog refused the processor and has no entry for it");
    ok(
      await session.api.PATCH("/v1/admin/processor-catalog/{entry_id}", {
        params: { path: { entry_id: entry.id } },
        body: {
          publicKeys: {
            x25519: toBase64(identity.x25519.publicKey),
            ed25519: toBase64(identity.ed25519.publicKey),
          },
        },
      }),
      "re-keying the catalog entry",
    );
    return;
  }
  ok(offered, "offering the processor");
}

/** A keyed project with one admin, driven from Node as that admin's client. */
/**
 * The suite's specs were written for the Submit button: a manifest of theirs that names no
 * submission mode keeps it (`settings.submission: "explicit"`), while the app's default, automatic
 * submission (the owner's review, 16 October 2026), is exercised by the specs that ask for it
 * (`"auto"`) and by the seeded and wizard-made projects.
 */
export function withSubmission(manifest: string): string {
  const parsed = JSON.parse(manifest) as { settings?: { submission?: string } };
  if (parsed.settings?.submission !== undefined) return manifest;
  return JSON.stringify({
    ...parsed,
    settings: { ...parsed.settings, submission: "explicit" },
  });
}

export class FreshProject {
  readonly id: string;
  readonly title: string;
  readonly admin: Account;
  /** Hex of the `deid-uid` secret, encrypted under epoch 1 (admins and uploaders read it). */
  secret = "";
  /**
   * The project's protocol, encrypted under epoch 1: every member's app decrypts it on the
   * overview, which proves the member holds the key.
   */
  protocol = "";
  /** The key of epoch 1. */
  epoch: EpochKey | undefined;
  private state: LogState | undefined;
  /** The record `forkHead` replaced, for `restoreHead`. */
  private replaced: { seq: number; record: string; signature: string } | undefined;
  /** The processor `registerProcessor` registered: its entry, registration ID, keys and token. */
  private processor: RegisteredProcessor | undefined;

  private constructor(id: string, title: string, admin: Account) {
    this.id = id;
    this.title = title;
    this.admin = admin;
  }

  /**
   * A keyed project. End-to-end encrypted unless `open`: then server-encrypted, set up by the
   * server as it is created, or with `legacy` by its admin, as before the server did (YGG1 1.16):
   * its log then names the server's escrow key only, and an admin's app has yet to convert it.
   */
  static async create(label: string, { open = false, legacy = false } = {}): Promise<FreshProject> {
    const founded = open && !legacy;
    const project = await FreshProject.createShell(label, founded ? "server" : "e2e");
    if (legacy) yggAdmin("set-encryption", (await project.read()).slug, "server");
    if (founded) await project.openKey();
    else await project.key({ open });
    await project.writeTexts();
    return project;
  }

  /**
   * An active project: a second admin admitted with a wrap of epoch 1, the given sites, and
   * `manifest` (exact JSON text) published as version 1. Returns site IDs by name too.
   */
  static async createActive(
    label: string,
    manifest: string,
    siteNames: readonly string[],
    { open = false }: { open?: boolean } = {},
  ): Promise<{ project: FreshProject; sites: Map<string, string> }> {
    const project = await FreshProject.create(label, { open });
    await project.admit(await Account.create(uniqueEmail(`${label}-admin2`)), "admin");
    const { api } = project.admin.session;
    const sites = new Map<string, string>();
    for (const name of siteNames) {
      const site = ok(
        await api.POST("/v1/projects/{project_id}/sites", {
          params: project.params,
          body: { name },
        }),
        `creating site ${name}`,
      );
      sites.set(name, site.id);
    }
    await project.replay();
    const text = withSubmission(manifest);
    const sha256 = createHash("sha256").update(text, "utf8").digest();
    ok(
      await api.POST("/v1/projects/{project_id}/manifests", {
        params: project.params,
        body: { manifest: text, record: project.sign({ type: "manifest", version: 1, sha256 }) },
      }),
      "publishing the manifest",
    );
    return { project, sites };
  }

  /**
   * A project whose admin has keys, as a superadmin creates it: end-to-end encrypted, a shell with
   * no log and no epoch; `server`, set up by the server and active.
   */
  static async createShell(
    label: string,
    encryption: "server" | "e2e" = "e2e",
  ): Promise<FreshProject> {
    const admin = await Account.create(uniqueEmail(`${label}-admin`));
    const suffix = randomUUID().slice(0, 8);
    const title = `E2E ${label} ${suffix}`;
    const id = yggAdmin(
      "create-project",
      "--slug",
      `e2e-${label}-${suffix}`,
      "--title",
      title,
      "--admin-email",
      admin.email,
      "--encryption",
      encryption,
    );
    return new FreshProject(id, title, admin);
  }

  private get params() {
    return { path: { project_id: this.id } };
  }

  private async replay(): Promise<LogState> {
    const entries = ok(
      await this.admin.session.api.GET("/v1/projects/{project_id}/log", { params: this.params }),
      "reading the log",
    );
    const signed = entries.map((e) => ({
      record: fromBase64(e.record),
      signature: fromBase64(e.signature),
    }));
    this.state = await replayLog(this.id, signed);
    return this.state;
  }

  /**
   * Registers manifest entry `entry` (per-job access) with `descriptor` and fresh keys, as the
   * register dialog does: the signed record, the descriptor's exact bytes and the public keys.
   * `propose` then writes as this processor.
   */
  async registerProcessor(
    entry: string,
    descriptor: E2eDescriptor,
    outputs?: readonly { output: string; task: string }[],
    /** The descriptor file's exact bytes, when the processor runs with a file (an image's). */
    file?: Buffer,
  ): Promise<string> {
    await this.replay();
    const bytes = file ?? Buffer.from(JSON.stringify(descriptor), "utf8");
    const identity = generateIdentity();
    // Project admins add only what the catalog offers (owner decision of 29 November 2026): a
    // superadmin offers this processor, with these keys, to this project only.
    await offerToProject(this.id, bytes, identity);
    const id = uuidv7();
    const { x25519, ed25519 } = identity;
    const registered = ok(
      await this.admin.session.api.POST("/v1/projects/{project_id}/processors", {
        params: this.params,
        body: {
          processor: entry,
          descriptor: descriptor as Schemas["RegistrationRequest"]["descriptor"],
          descriptorBytes: toBase64(bytes),
          publicKeys: { x25519: toBase64(x25519.publicKey), ed25519: toBase64(ed25519.publicKey) },
          access: "per-job",
          signed: this.sign({
            type: "processor",
            processorId: id,
            entryId: entry,
            descriptorSha256: createHash("sha256").update(bytes).digest(),
            x25519: x25519.publicKey,
            ed25519: ed25519.publicKey,
            access: "per-job",
          }),
        },
      }),
      `registering processor ${entry}`,
    );
    await this.replay();
    const bindings = outputs ?? (await this.bindingsOf(entry));
    this.processor = {
      entry,
      id,
      identity,
      token: registered.token,
      bytes,
      descriptor,
      outputs: bindings,
    };
    return id;
  }

  /** The registered processor's keys and token, for a processor run outside `propose`. */
  processorSettings(keysFile: string): { id: string; token: string; root: string } {
    const processor = this.processor;
    const state = this.state;
    if (!processor || !state) throw new Error("register a processor first");
    writeFileSync(keysFile, JSON.stringify(processorKeys(processor.identity)), { mode: 0o600 });
    return {
      id: processor.id,
      token: processor.token,
      root: Buffer.from(state.root).toString("hex"),
    };
  }

  /** The output bindings of processor entry `entry` in the current manifest. */
  private async bindingsOf(entry: string): Promise<{ output: string; task: string }[]> {
    const { api } = this.admin.session;
    const versions = ok(
      await api.GET("/v1/projects/{project_id}/manifests", { params: this.params }),
      "listing the manifest versions",
    );
    const latest = versions.at(-1)?.version;
    if (latest === undefined) return [];
    const current = ok(
      await api.GET("/v1/projects/{project_id}/manifests/{version}", {
        params: { path: { project_id: this.id, version: latest } },
      }),
      "reading the current manifest",
    );
    const manifest = JSON.parse(current.manifest) as {
      processors?: { id: string; outputs?: { output: string; task: string }[] }[];
    };
    return manifest.processors?.find((p) => p.id === entry)?.outputs ?? [];
  }

  /** The project's root (hex), the trust anchor a processor is configured with. */
  async root(): Promise<string> {
    return Buffer.from((await this.replay()).root).toString("hex");
  }

  private sign(body: RecordBody): Schemas["SignedRecord"] {
    const record = {
      ...body,
      projectId: this.id,
      seq: (this.state?.head.seq ?? 0) + 1,
      previous: this.state?.head.hash ?? new Uint8Array(32),
      signer: this.admin.userId,
    } as LogRecord;
    const signed = signRecord(this.admin.identity.ed25519.privateKey, record);
    return {
      record: toBase64(signed.record),
      signature: toBase64(signed.signature),
      signer: this.admin.userId,
    };
  }

  /** The key of a project the server founded, from the admin's own wrap. */
  private async openKey(): Promise<void> {
    const state = await this.replay();
    const wrap = ok(
      await this.admin.session.api.GET("/v1/projects/{project_id}/wrap", { params: this.params }),
      "reading the admin's wrap",
    );
    const keys = await openEpochChain(
      this.id,
      this.admin.identity.x25519.privateKey,
      { epoch: wrap.epoch, key: fromBase64(wrap.key), chain: [] },
      state.epochs,
    );
    this.epoch = keys.get(1);
  }

  /**
   * Genesis and epoch 1 wrapped to the admin; `open`: the `escrow` record before the epoch, whose
   * key is then sealed to the server's escrow key too.
   */
  private async key({ open = false } = {}): Promise<void> {
    const { api } = this.admin.session;
    const { x25519, ed25519 } = this.admin.identity;
    ok(
      await api.POST("/v1/projects/{project_id}/genesis", {
        params: this.params,
        body: this.sign({ type: "genesis", x25519: x25519.publicKey, ed25519: ed25519.publicKey }),
      }),
      "posting the genesis record",
    );
    let state = await this.replay();
    let escrowKey: Uint8Array | undefined;
    if (open) {
      const served = ok(
        await api.GET("/v1/projects/{project_id}/escrow-key", { params: this.params }),
        "reading the escrow key",
      );
      escrowKey = fromBase64(served.publicKey);
      const made = await api.POST("/v1/projects/{project_id}/escrow", {
        params: this.params,
        body: this.sign({ type: "escrow", x25519: escrowKey }),
      });
      if (made.response.status !== 204) {
        throw new Error(`making the project open: ${made.response.status}`);
      }
      state = await this.replay();
    }
    const epoch = createProjectEpoch();
    this.epoch = epoch;
    ok(
      await api.POST("/v1/projects/{project_id}/epochs", {
        params: this.params,
        body: {
          record: this.sign({ type: "epoch", epoch: 1, publicKey: epoch.publicKey }),
          wraps: [
            {
              recipientId: this.admin.userId,
              key: toBase64(await wrapEpochKeyFor(this.id, epoch, x25519.publicKey)),
            },
          ],
          ...(escrowKey && {
            escrow: toBase64(
              await sealKey(escrowKey, epoch.privateKey, {
                purpose: "bound-epoch-key",
                subjectId: this.id,
                epoch: 1,
                root: state.root,
              }),
            ),
          }),
        },
      }),
      "creating epoch 1",
    );
  }

  /** A project secret and a protocol, under epoch 1. */
  private async writeTexts(): Promise<void> {
    const { api } = this.admin.session;
    const { epoch } = this;
    if (!epoch) throw new Error("the project is not keyed");
    const secretId = uuidv7();
    const secret = randomBytes(32);
    const enc = sealBoundObject(
      deriveObjectKey(await epochSecret(this.id, epoch), secretId),
      secret,
      { context: { type: "project-secret", projectId: this.id }, objectId: secretId },
    );
    ok(
      await api.PUT("/v1/projects/{project_id}/secrets/{name}", {
        params: { path: { project_id: this.id, name: "deid-uid" } },
        body: { enc: toBase64(enc), id: secretId, epoch: 1 },
      }),
      "setting the project secret",
    );
    this.secret = secret.toString("hex");
    const protocol = `Protocol ${randomBytes(8).toString("hex")}`;
    const protocolId = uuidv7();
    const protocolEnc = sealBoundObject(
      deriveObjectKey(await epochSecret(this.id, epoch), protocolId),
      new TextEncoder().encode(protocol),
      { context: { type: "project-text", projectId: this.id }, objectId: protocolId },
    );
    ok(
      await api.PATCH("/v1/projects/{project_id}", {
        params: this.params,
        body: { protocol: { enc: toBase64(protocolEnc), id: protocolId, epoch: 1 } },
      }),
      "setting the project protocol",
    );
    this.protocol = protocol;
  }

  /**
   * A member's small object of the project under epoch 1 (YGG1 1.1, version 2), with a key
   * derived from `objectId`, bound to `context` and `revision`.
   */
  private async seal(
    context: BoundContext,
    objectId: string,
    document: unknown,
    revision = 0,
  ): Promise<string> {
    if (!this.epoch) throw new Error("the project is not keyed");
    const key = deriveObjectKey(await epochSecret(this.id, this.epoch), objectId);
    const plaintext = new TextEncoder().encode(JSON.stringify(document));
    return toBase64(sealBoundObject(key, plaintext, { context, objectId, revision }));
  }

  /**
   * A member's annotation payload of revision `revision`, sealed and signed by `by` (YGG1 1.7
   * §6.5) as their client does.
   */
  private async signedPayload(
    by: Account,
    annotationId: string,
    task: string,
    target: { kind: "patient" | "study" | "series" | "asset"; id: string },
    payload: unknown,
    revision: number,
    derivedFrom: readonly string[] = [],
  ) {
    const enc = await this.seal(
      {
        type: "annotation-payload",
        projectId: this.id,
        targetKind: target.kind,
        targetId: target.id,
        task,
      },
      annotationId,
      payload,
      revision,
    );
    const { root } = this.state ?? (await this.replay());
    const signature = signAnnotation(by.identity.ed25519.privateKey, {
      root,
      signer: by.userId,
      author: by.userId,
      annotationId,
      revision,
      epoch: 1,
      context: { projectId: this.id, targetKind: target.kind, targetId: target.id, task },
      consensus: null,
      derivedFrom: [...derivedFrom],
      payload: fromBase64(enc),
    });
    return {
      enc,
      epoch: 1,
      keyMode: "derived" as const,
      signedBy: { user: by.userId, signature: toBase64(signature) },
    };
  }

  /** A new row's metadata, bound to its kind and parent (null for a patient). */
  private async meta(
    objectId: string,
    document: { readonly kind: "patient" | "study" | "series" | "asset" | "folder" } & Record<
      string,
      unknown
    >,
    parentId: string | null,
  ) {
    const context = { type: "entity-meta", projectId: this.id, kind: document.kind, parentId };
    return {
      enc: await this.seal(context as BoundContext, objectId, document),
      epoch: 1,
      keyMode: "derived" as const,
      revision: 0,
    };
  }

  /** A folder of `patients` that `readers` read. Returns its ID. */
  async folder(
    name: string,
    readers: readonly Account[],
    patients: readonly string[],
  ): Promise<string> {
    const { api } = this.admin.session;
    const id = uuidv7();
    const encMeta = await this.meta(id, { kind: "folder", name }, null);
    ok(
      await api.POST("/v1/projects/{project_id}/folders", {
        params: this.params,
        body: { id, encMeta },
      }),
      `creating folder ${name}`,
    );
    ok(
      await api.PUT("/v1/projects/{project_id}/folders/{folder_id}/readers", {
        params: { path: { ...this.params.path, folder_id: id } },
        body: { userIds: readers.map((reader) => reader.userId) },
      }),
      `the readers of folder ${name}`,
    );
    if (patients.length === 0) return id;
    ok(
      await api.POST("/v1/projects/{project_id}/folders/move", {
        params: this.params,
        body: { folderId: id, patientIds: [...patients] },
      }),
      `the patients of folder ${name}`,
    );
    return id;
  }

  /**
   * A patient in `siteId` with one study and one series of the manifest entry `modality` (of
   * `plugin`), without assets, and the patient's clinical form values `form`. `fields` adds to
   * the study's and the series' metadata (a description, a timepoint). Returns their IDs.
   */
  async createSeries(
    siteId: string,
    pseudonym: string,
    modality: string,
    plugin: string,
    form?: Readonly<Record<string, unknown>>,
    fields: { study?: Record<string, unknown>; series?: Record<string, unknown> } = {},
  ): Promise<{ patient: string; study: string; series: string }> {
    const { api } = this.admin.session;
    const [patient, study, series] = [uuidv7(), uuidv7(), uuidv7()];
    ok(
      await api.POST("/v1/projects/{project_id}/patients", {
        params: this.params,
        body: {
          id: patient,
          siteId,
          encMeta: await this.meta(
            patient,
            { kind: "patient", pseudonym, ...(form && { form }) },
            null,
          ),
        },
      }),
      `creating patient ${pseudonym}`,
    );
    ok(
      await api.POST("/v1/projects/{project_id}/studies", {
        params: this.params,
        body: {
          id: study,
          patientId: patient,
          ordinal: 0,
          encMeta: await this.meta(study, { ...fields.study, kind: "study" }, patient),
        },
      }),
      "creating a study",
    );
    ok(
      await api.POST("/v1/projects/{project_id}/series", {
        params: this.params,
        body: {
          id: series,
          studyId: study,
          modality,
          plugin,
          encMeta: await this.meta(series, { ...fields.series, kind: "series" }, study),
        },
      }),
      "creating a series",
    );
    return { patient, study, series };
  }

  /**
   * Another series of the manifest entry `modality` (of `plugin`) in `study`, without assets;
   * `fields` adds to its metadata (a sequence, a description). Returns its ID.
   */
  async addSeries(
    study: string,
    modality: string,
    plugin: string,
    fields: Record<string, unknown> = {},
  ): Promise<string> {
    const { api } = this.admin.session;
    const series = uuidv7();
    ok(
      await api.POST("/v1/projects/{project_id}/series", {
        params: this.params,
        body: {
          id: series,
          studyId: study,
          modality,
          plugin,
          encMeta: await this.meta(series, { ...fields, kind: "series" }, study),
        },
      }),
      "creating a series",
    );
    return series;
  }

  /**
   * Another study of `patient` (at `ordinal`) with one series of the manifest entry `modality`,
   * without assets; `fields` adds to their metadata. Returns their IDs.
   */
  async addStudy(
    patient: string,
    ordinal: number,
    modality: string,
    plugin: string,
    fields: { study?: Record<string, unknown>; series?: Record<string, unknown> } = {},
  ): Promise<{ study: string; series: string }> {
    const { api } = this.admin.session;
    const [study, series] = [uuidv7(), uuidv7()];
    ok(
      await api.POST("/v1/projects/{project_id}/studies", {
        params: this.params,
        body: {
          id: study,
          patientId: patient,
          ordinal,
          encMeta: await this.meta(study, { ...fields.study, kind: "study" }, patient),
        },
      }),
      "creating a study",
    );
    ok(
      await api.POST("/v1/projects/{project_id}/series", {
        params: this.params,
        body: {
          id: series,
          studyId: study,
          modality,
          plugin,
          encMeta: await this.meta(series, { ...fields.series, kind: "series" }, study),
        },
      }),
      "creating a series",
    );
    return { study, series };
  }

  /**
   * An annotation of `task` (`id@version`) with `payload` on `target`, submitted unless `status`
   * says otherwise, by the admin or by member `by` (admitted first), made from the annotations
   * `derivedFrom` names (a processor's proposal it started from).
   */
  async annotate(
    task: string,
    type: string,
    target: { kind: "patient" | "study" | "series" | "asset"; id: string },
    payload: unknown,
    assets: readonly string[] = [],
    by: Account = this.admin,
    status: "draft" | "submitted" = "submitted",
    derivedFrom: readonly string[] = [],
  ): Promise<string> {
    const id = uuidv7();
    ok(
      await by.session.api.POST("/v1/projects/{project_id}/annotations", {
        params: this.params,
        body: {
          id,
          task,
          type,
          target,
          status,
          provenance: { method: "manual", derivedFrom: [...derivedFrom] },
          payload: await this.signedPayload(by, id, task, target, payload, 1, derivedFrom),
          assets: [...assets],
          reading: 1,
        },
      }),
      `annotating ${target.kind} ${target.id} for ${task}`,
    );
    return id;
  }

  /**
   * One annotation session of `by` with `events` as its process log's first batch (spec §12),
   * sealed as their client seals it (`annotation-log`, YGG1 1.9). Returns the session's ID.
   */
  async logSession(by: Account, events: readonly object[]): Promise<string> {
    const session = uuidv7();
    ok(
      await by.session.api.POST("/v1/projects/{project_id}/annotation-sessions", {
        params: this.params,
        body: { id: session },
      }),
      "starting an annotation session",
    );
    const id = uuidv7();
    const document = { session, seq: 0, level: "full", events };
    ok(
      await by.session.api.PUT(
        "/v1/projects/{project_id}/annotation-sessions/{session_id}/log/{seq}",
        {
          params: { path: { project_id: this.id, session_id: session, seq: 0 } },
          body: {
            id,
            epoch: 1,
            ciphertext: await this.seal(
              { type: "annotation-log", projectId: this.id, sessionId: session, seq: 0 },
              id,
              document,
            ),
          },
        },
      ),
      "storing a process log batch",
    );
    return session;
  }

  /** The events of the project's process log (spec §12), every batch opened, in batch order. */
  async logEvents(): Promise<{ type: string; what?: string; count?: number }[]> {
    const page = ok(
      await this.admin.session.api.GET("/v1/projects/{project_id}/annotation-log/batches", {
        params: this.params,
      }),
      "reading the process log",
    );
    const events = [];
    for (const batch of page.batches) {
      const key = await this.objectKey(batch.id);
      const plaintext = openBoundObject(key, fromBase64(batch.ciphertext), {
        context: {
          type: "annotation-log",
          projectId: this.id,
          sessionId: batch.sessionId,
          seq: batch.seq,
        },
        objectId: batch.id,
      });
      events.push(...JSON.parse(new TextDecoder().decode(plaintext)).events);
    }
    return events;
  }

  /**
   * A processor's result: `payload` (`$asset` in it stands for the mask's ID) of `task` on
   * `target` (the series, or an image of it for a 2D mask), with `plaintext` as its asset, written
   * by the registered processor through the SDK (`ygg-processor run --once`, `runPlan`). `file` is
   * a scratch path for the plan. Returns the annotation's and the asset's IDs.
   */
  async propose(
    file: string,
    task: string,
    type: string,
    seriesId: string,
    plaintext: Uint8Array,
    payload: (assetId: string) => unknown,
    target: { kind: "series" | "asset"; id: string } = { kind: "series", id: seriesId },
  ): Promise<{ annotationId: string; assetId: string }> {
    const [written] = await this.runPlan(file, seriesId, [
      {
        output: this.outputFor(task, type),
        target,
        payload: payload("$asset"),
        // Filed for the result's target, as the results route requires.
        asset: Buffer.from(plaintext).toString("base64"),
      },
    ]);
    if (!written?.assetId) throw new Error("the processor wrote no asset");
    return { annotationId: written.annotationId, assetId: written.assetId };
  }

  /**
   * A processor's mask of `task` on series `seriesId`, `plaintext` (a gzipped NIfTI on its
   * geometry), written with the SDK's `add_labelmap`, which counts each of `segments`' voxels into
   * the body. Returns the annotation's and the asset's IDs.
   */
  async proposeMask(
    file: string,
    task: string,
    seriesId: string,
    plaintext: Uint8Array,
    segments: readonly (readonly [number, string])[],
  ): Promise<{ annotationId: string; assetId: string }> {
    const [written] = await this.runPlan(file, seriesId, [
      {
        output: this.outputFor(task, "ygg.segmentation.labelmap@1"),
        target: { kind: "series", id: seriesId },
        segments,
        asset: Buffer.from(plaintext).toString("base64"),
      },
    ]);
    if (!written?.assetId) throw new Error("the processor wrote no asset");
    return { annotationId: written.annotationId, assetId: written.assetId };
  }

  /**
   * A propagation: masks `frames` of `task` on video asset `video` of `seriesId`, one per frame,
   * written by one job of the registered processor as `propose` writes.
   */
  async proposeFrames(
    file: string,
    task: string,
    seriesId: string,
    video: string,
    frames: readonly {
      readonly frame: number;
      readonly plaintext: Uint8Array;
      readonly segments: readonly { readonly value: number; readonly label: string }[];
    }[],
  ): Promise<void> {
    const output = this.outputFor(task, "ygg.segmentation.labelmap@1");
    await this.runPlan(
      file,
      seriesId,
      frames.map(({ frame, plaintext, segments }) => ({
        output,
        target: { kind: "asset", id: video },
        payload: {
          body: { mask: { asset: "$asset", encoding: "nifti+gzip" }, segments },
          selector: { space: "pixel", frame },
        },
        asset: Buffer.from(plaintext).toString("base64"),
        frame,
      })),
    );
  }

  /**
   * A processor's answer `payload` (no asset) of `task` on `target`, an annotation for a
   * region-level task, written as `propose` writes; returns the annotation's ID. With `parameters`,
   * the job is of a run of its own, as a member who chose other settings starts one.
   */
  async proposeAnswer(
    file: string,
    task: string,
    type: string,
    target: { kind: "series" | "annotation"; id: string },
    payload: unknown,
    parameters?: object,
  ): Promise<string> {
    const seriesId = await this.seriesOf(target);
    const [written] = await this.runPlan(
      file,
      seriesId,
      [{ output: this.outputFor(task, type), target, payload }],
      parameters,
    );
    if (!written) throw new Error("the processor wrote nothing");
    return written.annotationId;
  }

  /**
   * Several answers of `task` on `target` written by one job (a shape set, as an importer
   * writes an image's outlines), as `proposeAnswer` writes one; returns their annotation IDs.
   */
  async proposeAnswers(
    file: string,
    task: string,
    type: string,
    target: { kind: "series" | "asset" | "annotation"; id: string },
    payloads: readonly unknown[],
  ): Promise<string[]> {
    const seriesId = await this.seriesOf(target);
    const output = this.outputFor(task, type);
    const written = await this.runPlan(
      file,
      seriesId,
      payloads.map((payload) => ({ output, target, payload })),
    );
    if (written.length !== payloads.length) throw new Error("the processor wrote too little");
    return written.map(({ annotationId }) => annotationId);
  }

  /** The descriptor output of the registered processor bound to `task` (`id@version`). */
  private outputFor(task: string, type: string): string {
    const processor = this.processor;
    if (!processor) throw new Error("register a processor first");
    const taskId = task.split("@")[0];
    const binding = processor.outputs.find((o) => o.task === taskId);
    if (!binding) throw new Error(`no output of ${processor.entry} is bound to task ${taskId}`);
    const output = processor.descriptor.outputs.find((o) => o.id === binding.output);
    if (output?.type !== type) throw new Error(`output ${binding.output} is not a ${type}`);
    return binding.output;
  }

  /** The series `target` lies in: itself, an image's series, or an annotation's target's. */
  private async seriesOf(target: { kind: string; id: string }): Promise<string> {
    const { api } = this.admin.session;
    if (target.kind === "series") return target.id;
    if (target.kind === "asset") {
      const asset = ok(
        await api.GET("/v1/projects/{project_id}/assets/{asset_id}", {
          params: { path: { project_id: this.id, asset_id: target.id } },
        }),
        `reading asset ${target.id}`,
      );
      if (asset.seriesId === null) throw new Error(`asset ${target.id} has no series`);
      return asset.seriesId;
    }
    const annotation = ok(
      await api.GET("/v1/projects/{project_id}/annotations/{annotation_id}", {
        params: { path: { project_id: this.id, annotation_id: target.id } },
      }),
      `reading annotation ${target.id}`,
    );
    return this.seriesOf(annotation.target);
  }

  /**
   * A job of the registered processor on `seriesId`, created as a member's client does: the
   * series' and its complete source assets' keys granted, bound to the root, and `parameters`
   * (empty by default) sealed to the processor, of the run `runTag`. Returns its ID.
   */
  async createJob(seriesId: string, parameters: object = {}, runTag?: string): Promise<string> {
    const processor = this.processor;
    const state = await this.replay();
    if (!this.epoch) throw new Error("the project is not keyed");
    if (!processor) throw new Error("register a processor first");
    const { api } = this.admin.session;
    const grant = async (objectId: string, objectEpoch: number) => {
      if (objectEpoch !== 1) throw new Error(`${objectId} is not under epoch 1`);
      const sealed = await sealKey(
        processor.identity.x25519.publicKey,
        await this.objectKey(objectId),
        {
          purpose: "bound-object-key-grant",
          subjectId: objectId,
          epoch: 1,
          root: state.root,
        },
      );
      return { object: objectId, epoch: 1, key: toBase64(sealed) };
    };
    const series = ok(
      await api.GET("/v1/projects/{project_id}/series/{series_id}", {
        params: { path: { project_id: this.id, series_id: seriesId } },
      }),
      `reading series ${seriesId}`,
    );
    const grants = [await grant(series.id, series.encMeta.epoch)];
    const assets = ok(
      await api.GET("/v1/projects/{project_id}/assets", {
        params: { path: { project_id: this.id }, query: { seriesId, limit: 1000 } },
      }),
      "listing the series' assets",
    );
    for (const asset of assets.items) {
      if (asset.role !== "source" || asset.state !== "complete" || asset.deletedAt !== null) {
        continue;
      }
      grants.push(await grant(asset.id, asset.encMeta.epoch));
    }
    // The job's ID, chosen here: its parameters are bound to it (YGG1 1.2 §4.2).
    const jobId = uuidv7();
    const parametersId = uuidv7();
    const parametersKey = await this.objectKey(parametersId);
    const ciphertext = sealBoundObject(
      parametersKey,
      new TextEncoder().encode(JSON.stringify(parameters)),
      {
        context: { type: "bound-job-parameters", projectId: this.id, jobId },
        objectId: parametersId,
      },
    );
    const targets = [{ kind: "series" as const, id: seriesId }];
    // The admin's statement of the job (YGG1 1.3 §6.3), which the processor verifies.
    const statement = signJobStatement(this.admin.identity.ed25519.privateKey, {
      root: state.root,
      jobId,
      signer: this.admin.userId,
      processorId: processor.id,
      targets,
      parameters: statementParameters({ id: parametersId, epoch: 1, ciphertext }),
      grants: grantsDigest(
        grants.map((g) => ({ objectId: g.object, epoch: g.epoch, key: fromBase64(g.key) })),
      ),
    });
    const job = ok(
      await api.POST("/v1/projects/{project_id}/jobs", {
        params: this.params,
        body: {
          id: jobId,
          processor: processor.id,
          targets,
          grants,
          ...(runTag !== undefined && { runTag }),
          parameters: {
            id: parametersId,
            epoch: 1,
            key: toBase64(
              await sealKey(processor.identity.x25519.publicKey, parametersKey, {
                purpose: "bound-object-key-grant",
                subjectId: parametersId,
                epoch: 1,
                root: state.root,
              }),
            ),
            ciphertext: toBase64(ciphertext),
          },
          statement: {
            statement: toBase64(statement.statement),
            signature: toBase64(statement.signature),
          },
        },
      }),
      "creating the job",
    );
    return job.id;
  }

  /**
   * Creates a job of the registered processor on `seriesId` (`createJob`), writes `outputs` as
   * the plan of `e2e/processor/e2e_proposals.py`, and runs
   * `ygg-processor run --once` against the suite's API, which claims the job, writes the outputs
   * (sealed, signed, uploaded) and completes it. Returns what it wrote, in plan order.
   */
  private async runPlan(
    file: string,
    seriesId: string,
    outputs: PlannedOutput[],
    parameters?: object,
  ): Promise<{ annotationId: string; assetId?: string }[]> {
    const processor = this.processor;
    if (!processor) throw new Error("register a processor first");
    const jobId = await this.createJob(
      seriesId,
      parameters,
      // Any tag serves: the server only tells runs apart by it.
      parameters && createHash("sha256").update(JSON.stringify(parameters)).digest("hex"),
    );
    const state = this.state;
    if (!state) throw new Error("the log was not replayed");
    const { api } = this.admin.session;
    writeFileSync(file, JSON.stringify({ outputs }));
    const work = `${file}.work`;
    mkdirSync(work, { recursive: true });
    const keysFile = `${file}.keys.json`;
    writeFileSync(keysFile, JSON.stringify(processorKeys(processor.identity)), { mode: 0o600 });
    const descriptorFile = `${file}.descriptor.json`;
    writeFileSync(descriptorFile, processor.bytes);
    const result = await run(
      "uv",
      ["run", "ygg-processor", "run", "e2e_proposals:propose", "--once", "--wait", "5"],
      {
        cwd: PROCESSOR_DIR,
        env: {
          ...process.env,
          YGG_E2E_PLAN: file,
          YGG_PROCESSOR_URL: `http://127.0.0.1:${API_PORT}`,
          YGG_PROCESSOR_ID: processor.id,
          YGG_PROCESSOR_TOKEN: processor.token,
          YGG_PROCESSOR_KEYS: keysFile,
          YGG_PROCESSOR_DESCRIPTOR: descriptorFile,
          YGG_PROCESSOR_ROOT: Buffer.from(state.root).toString("hex"),
          YGG_PROCESSOR_STATE: `${file}.state.json`,
          YGG_PROCESSOR_WORK_DIR: work,
        },
        timeout: 180_000,
      },
    );
    writeFileSync(`${file}.log`, `${result.stdout}\n${result.stderr}`);
    if (result.status !== 0) throw new Error(`ygg-processor run failed:\n${result.stderr}`);
    const done = ok(
      await api.GET("/v1/projects/{project_id}/jobs/{job_id}", {
        params: { path: { project_id: this.id, job_id: jobId } },
      }),
      "reading the job",
    );
    if (done.status !== "succeeded") {
      throw new Error(`the job is ${done.status}; processor log:\n${result.stderr}`);
    }
    // The job's outputs in the order written: each output's asset, then its annotation.
    const written: { annotationId: string; assetId?: string }[] = [];
    const ids = [...done.outputs];
    for (const output of outputs) {
      const assetId = output.asset === undefined ? undefined : ids.shift();
      const annotationId = ids.shift();
      if (!annotationId) throw new Error("the job has fewer outputs than planned");
      written.push({ annotationId, ...(assetId && { assetId }) });
    }
    return written;
  }

  /** The key of an object under epoch 1: derived, or opened from its seal. */
  private async objectKey(objectId: string, sealedKey?: string | null): Promise<Uint8Array> {
    if (!this.epoch) throw new Error("the project is not keyed");
    if (sealedKey) {
      return openKey(this.epoch.privateKey, fromBase64(sealedKey), {
        purpose: "object-key",
        subjectId: objectId,
        epoch: 1,
      });
    }
    return deriveObjectKey(await epochSecret(this.id, this.epoch), objectId);
  }

  /** The live annotations of `seriesId`, each with its current payload opened. */
  async annotations(
    seriesId: string,
  ): Promise<{ row: Schemas["AnnotationOut"]; payload: { body: unknown } }[]> {
    return this.annotationsOf({ seriesId });
  }

  /** The live annotations a list query (`seriesId`, `patientId`, `task`, …) returns, opened. */
  async annotationsOf(query: {
    seriesId?: string;
    patientId?: string;
    task?: string;
  }): Promise<{ row: Schemas["AnnotationOut"]; payload: { body: unknown } }[]> {
    const page = ok(
      await this.admin.session.api.GET("/v1/projects/{project_id}/annotations", {
        params: { ...this.params, query: { ...query, limit: 500 } },
      }),
      "listing annotations",
    );
    return Promise.all(
      page.items.map(async (row) => {
        const key = await this.objectKey(row.id, row.payload.sealedKey);
        const plaintext = openBoundObject(key, fromBase64(row.payload.enc), {
          context: {
            type: "annotation-payload",
            projectId: this.id,
            targetKind: row.target.kind,
            targetId: row.target.id,
            task: row.task,
          },
          objectId: row.id,
          revision: row.revision,
        });
        return { row, payload: JSON.parse(new TextDecoder().decode(plaintext)) };
      }),
    );
  }

  /**
   * Stores `bytes` as they are (no container) as an asset of `seriesId`, as any member with
   * `data.upload` could, and returns a presigned download URL of it: what the storage host serves
   * whatever an uploader put there.
   */
  async storeObject(seriesId: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const { api } = this.admin.session;
    const assetId = uuidv7();
    const meta = { kind: "asset", format: "png", mediaType: "image/png" } as const;
    const slots = ok(
      await api.POST("/v1/projects/{project_id}/assets", {
        params: this.params,
        body: {
          assets: [
            {
              id: assetId,
              seriesId,
              size: bytes.length,
              chunkSize: 65536,
              sha256: createHash("sha256").update(bytes).digest("base64"),
              encMeta: await this.meta(assetId, meta, seriesId),
            },
          ],
        },
      }),
      "requesting a slot",
    );
    const upload = slots.slots[0]?.upload;
    if (upload?.method !== "put") throw new Error("unexpected upload slot");
    const put = await fetch(upload.url, { method: "PUT", body: bytes, headers: upload.headers });
    if (!put.ok) throw new Error(`storing the object: ${put.status}`);
    ok(
      await api.POST("/v1/projects/{project_id}/assets/{asset_id}/complete", {
        params: { path: { project_id: this.id, asset_id: assetId } },
      }),
      "completing the object",
    );
    const { downloads } = ok(
      await api.POST("/v1/projects/{project_id}/assets/downloads", {
        params: this.params,
        body: { ids: [assetId] },
      }),
      "asking for a download URL",
    );
    const url = downloads[0]?.url;
    if (!url) throw new Error("no download URL");
    return url;
  }

  /**
   * Encrypts `plaintext` as a YGG1 container under the asset's derived key, uploads it as a
   * complete source asset of `seriesId` (as the upload page does), or a derived one (a mask), and
   * returns its ID.
   */
  async uploadAsset(
    seriesId: string,
    plaintext: Uint8Array,
    meta: {
      kind: "asset";
      format: string;
      mediaType: string;
      image?: { width: number; height: number; orientation?: number };
      /** Another format's structure, as the ingest writes it (`video`, `mesh`, `slide`, …). */
      [structure: string]: unknown;
    } = {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
    },
    role: "source" | "derived" | "thumbnail" = "source",
  ): Promise<string> {
    const { api } = this.admin.session;
    const assetId = uuidv7();
    const parts: Uint8Array[] = [];
    const params = {
      key: await this.objectKey(assetId),
      assetId,
      epoch: 1,
      keyMode: "derived" as const,
      plaintextLength: plaintext.length,
    };
    for await (const part of encryptAsset(params, [plaintext])) parts.push(part);
    const container = Buffer.concat(parts);
    const slots = ok(
      await api.POST("/v1/projects/{project_id}/assets", {
        params: this.params,
        body: {
          assets: [
            {
              id: assetId,
              seriesId,
              ...(role !== "source" && { role }),
              size: container.length,
              chunkSize: 65536,
              sha256: createHash("sha256").update(container).digest("base64"),
              encMeta: await this.meta(assetId, meta, seriesId),
            },
          ],
        },
      }),
      "requesting an upload slot",
    );
    const upload = slots.slots[0]?.upload;
    if (upload?.method !== "put") throw new Error("unexpected upload slot");
    const put = await fetch(upload.url, {
      method: "PUT",
      body: container,
      headers: upload.headers,
    });
    if (!put.ok) throw new Error(`uploading an asset: ${put.status}`);
    ok(
      await api.POST("/v1/projects/{project_id}/assets/{asset_id}/complete", {
        params: { path: { project_id: this.id, asset_id: assetId } },
      }),
      "completing an upload",
    );
    return assetId;
  }

  /**
   * Revises annotation `annotationId` of `task` on `target` to `revision` (the current one plus
   * one) with `payload`, submitted, as `by`.
   */
  async revise(
    annotationId: string,
    task: string,
    target: { kind: "patient" | "study" | "series" | "asset"; id: string },
    payload: unknown,
    revision: number,
    by: Account = this.admin,
  ): Promise<void> {
    ok(
      await by.session.api.POST("/v1/projects/{project_id}/annotations/{annotation_id}/revisions", {
        params: { path: { project_id: this.id, annotation_id: annotationId } },
        body: {
          revision,
          task,
          status: "submitted",
          payload: await this.signedPayload(by, annotationId, task, target, payload, revision),
        },
      }),
      `revising annotation ${annotationId}`,
    );
  }

  /** The opened metadata of series `seriesId` (`entity-meta-v1`), as processors read it. */
  async seriesMeta(seriesId: string): Promise<Record<string, unknown>> {
    const row = ok(
      await this.admin.session.api.GET("/v1/projects/{project_id}/series/{series_id}", {
        params: { path: { project_id: this.id, series_id: seriesId } },
      }),
      "reading a series row",
    );
    const key = await this.objectKey(row.id, row.encMeta.sealedKey);
    const plaintext = openBoundObject(key, fromBase64(row.encMeta.enc), {
      context: { type: "entity-meta", projectId: this.id, kind: "series", parentId: row.studyId },
      objectId: row.id,
      revision: row.encMeta.revision,
    });
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  /** The project's series that are not deleted: their row IDs and modality entries. */
  async seriesList(): Promise<{ id: string; modality: string }[]> {
    const listed = ok(
      await this.admin.session.api.GET("/v1/projects/{project_id}/series", {
        params: { path: { project_id: this.id }, query: { limit: 1000 } },
      }),
      "listing the series",
    );
    return listed.items
      .filter((row) => row.deletedAt === null)
      .map(({ id, modality }) => ({ id, modality }));
  }

  /**
   * The complete source assets of series `seriesId` (or its thumbnails): opened metadata
   * and plaintext.
   */
  async assetsOf(
    seriesId: string,
    role: "source" | "thumbnail" = "source",
  ): Promise<{ id: string; meta: Record<string, unknown>; bytes: Uint8Array }[]> {
    const listed = ok(
      await this.admin.session.api.GET("/v1/projects/{project_id}/assets", {
        params: { path: { project_id: this.id }, query: { seriesId, role, limit: 1000 } },
      }),
      "listing the series' assets",
    );
    const rows = listed.items.filter(
      (row) => row.role === role && row.state === "complete" && row.deletedAt === null,
    );
    return Promise.all(
      rows.map(async (row) => {
        const key = await this.objectKey(row.id, row.encMeta.sealedKey);
        const plaintext = openBoundObject(key, fromBase64(row.encMeta.enc), {
          context: { type: "entity-meta", projectId: this.id, kind: "asset", parentId: seriesId },
          objectId: row.id,
          revision: row.encMeta.revision,
        });
        const meta = JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, unknown>;
        return { id: row.id, meta, bytes: await this.readAsset(row.id) };
      }),
    );
  }

  /** The plaintext of asset `assetId`, downloaded and decrypted. */
  async readAsset(assetId: string): Promise<Uint8Array> {
    const { api } = this.admin.session;
    const row = ok(
      await api.GET("/v1/projects/{project_id}/assets/{asset_id}", {
        params: { path: { project_id: this.id, asset_id: assetId } },
      }),
      "reading an asset row",
    );
    const { downloads } = ok(
      await api.POST("/v1/projects/{project_id}/assets/downloads", {
        params: this.params,
        body: { ids: [assetId] },
      }),
      "asking for a download URL",
    );
    const url = downloads[0]?.url;
    if (!url) throw new Error("no download URL");
    const container = new Uint8Array(await (await fetch(url)).arrayBuffer());
    const key = await this.objectKey(assetId, row.encMeta.sealedKey);
    return decryptAsset(key, assetId, container);
  }

  /** Invites `member` and admits them with their keys and a wrap of epoch 1. */
  async admit(member: Account, role: string): Promise<void> {
    if (!this.epoch) throw new Error("the project is not keyed");
    await this.replay();
    const { api } = this.admin.session;
    const invited = ok(
      await api.POST("/v1/projects/{project_id}/invitations", {
        params: this.params,
        body: {
          record: this.sign({
            type: "invitation",
            invitationId: uuidv7(),
            email: member.email,
            role,
          }),
        },
      }),
      `inviting ${member.email}`,
    );
    // Where the server is an admin of the log, it let them in as they were invited.
    if (invited.state === "active") return;
    await this.replay();
    const { x25519, ed25519 } = member.identity;
    ok(
      await api.POST("/v1/projects/{project_id}/members/{user_id}/key", {
        params: { path: { project_id: this.id, user_id: member.userId } },
        body: {
          record: this.sign({
            type: "member-key",
            userId: member.userId,
            invitationId: invited.invitationId ?? null,
            x25519: x25519.publicKey,
            ed25519: ed25519.publicKey,
          }),
          wrap: {
            epoch: 1,
            key: toBase64(await wrapEpochKeyFor(this.id, this.epoch, x25519.publicKey)),
          },
        },
      }),
      `admitting ${member.email}`,
    );
  }

  /** Publishes `json` (exact JSON text, but for `withSubmission`) as manifest version `version`. */
  async publish(json: string, version: number): Promise<void> {
    await this.replay();
    const manifest = withSubmission(json);
    const sha256 = createHash("sha256").update(manifest, "utf8").digest();
    ok(
      await this.admin.session.api.POST("/v1/projects/{project_id}/manifests", {
        params: this.params,
        body: { manifest, record: this.sign({ type: "manifest", version, sha256 }) },
      }),
      `publishing manifest version ${version}`,
    );
  }

  /** The project as its admin reads it. */
  async read(): Promise<Schemas["ProjectOut"]> {
    return ok(
      await this.admin.session.api.GET("/v1/projects/{project_id}", { params: this.params }),
      "reading the project",
    );
  }

  /** The text of a project-bound small object (`project-text`, `audit-reason`) under epoch 1. */
  async openText(
    stored: { readonly id: string; readonly enc: string },
    type: "project-text" | "audit-reason",
  ): Promise<string> {
    const key = await this.objectKey(stored.id);
    const plaintext = openBoundObject(key, fromBase64(stored.enc), {
      context: { type, projectId: this.id },
      objectId: stored.id,
    });
    return new TextDecoder().decode(plaintext);
  }

  /** Removes `member` with a signed removal and the rotation to epoch 2 for the others. */
  async remove(member: Account): Promise<void> {
    if (!this.epoch) throw new Error("the project is not keyed");
    const state = await this.replay();
    const removal = this.sign({ type: "removal", subjectId: member.userId });
    this.state = await replayLog(
      this.id,
      [{ record: fromBase64(removal.record), signature: fromBase64(removal.signature) }],
      { state },
    );
    const { next, chainEntry } = await rotateEpoch(this.id, this.epoch);
    const wraps = await Promise.all(
      [...this.state.members].map(async ([recipientId, keys]) => ({
        recipientId,
        key: toBase64(await wrapEpochKeyFor(this.id, next, keys.x25519)),
      })),
    );
    ok(
      await this.admin.session.api.POST("/v1/projects/{project_id}/removals", {
        params: this.params,
        body: {
          record: removal,
          rotation: {
            record: this.sign({ type: "epoch", epoch: next.epoch, publicKey: next.publicKey }),
            chain: toBase64(chainEntry.key),
            wraps,
          },
        },
      }),
      `removing ${member.email}`,
    );
  }

  /**
   * Replaces the log's last record, in the database, with another invitation the admin signs at
   * the same place: a browser that pinned the old record sees a fork. The new history replays.
   */
  async forkHead(): Promise<void> {
    const entries = ok(
      await this.admin.session.api.GET("/v1/projects/{project_id}/log", { params: this.params }),
      "reading the log",
    );
    const head = entries.at(-1);
    if (head?.type !== "invitation") throw new Error("the head is not an invitation");
    this.replaced = { seq: head.seq, record: head.record, signature: head.signature };
    this.state = await replayLog(
      this.id,
      entries.slice(0, -1).map((e) => ({
        record: fromBase64(e.record),
        signature: fromBase64(e.signature),
      })),
    );
    const forked = this.sign({
      type: "invitation",
      invitationId: uuidv7(),
      email: uniqueEmail("forked"),
      role: "viewer",
    });
    operatorSql(
      "UPDATE signed_log SET record = decode(%s, 'base64'), signature = decode(%s, 'base64') " +
        "WHERE project_id = %s AND seq = %s::int",
      [forked.record, forked.signature, this.id, String(head.seq)],
    );
  }

  /** Puts back the record `forkHead` replaced: the operator stops rewriting the history. */
  async restoreHead(): Promise<void> {
    const replaced = this.replaced;
    if (!replaced) throw new Error("no head was forked");
    operatorSql(
      "UPDATE signed_log SET record = decode(%s, 'base64'), signature = decode(%s, 'base64') " +
        "WHERE project_id = %s AND seq = %s::int",
      [replaced.record, replaced.signature, this.id, String(replaced.seq)],
    );
    this.replaced = undefined;
    await this.replay();
  }

  /** Invites `email` with a signed invitation, as the admin's app does. */
  async invite(email: string, role = "viewer"): Promise<void> {
    await this.replay();
    ok(
      await this.admin.session.api.POST("/v1/projects/{project_id}/invitations", {
        params: this.params,
        body: { record: this.sign({ type: "invitation", invitationId: uuidv7(), email, role }) },
      }),
      `inviting ${email}`,
    );
  }
}

/** A row as the API lists it, with the plaintext columns its metadata is bound to. */
interface ListedRow {
  readonly id: string;
  readonly encMeta: { readonly enc: string; readonly revision: number };
  readonly patientId?: string | null;
  readonly studyId?: string | null;
  readonly seriesId?: string | null;
}

/**
 * The metadata of a listed row of `kind`, opened as a reader must (YGG1 1.1): bound to the
 * project, the kind, the parent its column names and its revision. `secret` is the epoch secret.
 */
export function openRowMeta(
  projectId: string,
  secret: Uint8Array,
  kind: "patient" | "study" | "series" | "asset",
  row: ListedRow,
) {
  const parentId = row.patientId ?? row.studyId ?? row.seriesId ?? null;
  const context = { type: "entity-meta", projectId, kind, parentId } as BoundContext;
  const plaintext = openBoundObject(deriveObjectKey(secret, row.id), fromBase64(row.encMeta.enc), {
    context,
    objectId: row.id,
    revision: row.encMeta.revision,
  });
  return JSON.parse(new TextDecoder().decode(plaintext));
}
