/**
 * `make seed`: a realistic encrypted demo project in the development services, built through the
 * real API with `@yggdrasil/crypto`, exactly as members' browsers would.
 *
 * - Accounts (`ygg-admin`): two admins, an annotator scoped to one site who may upload, and a
 *   superadmin. They sign in with email codes read from Mailpit and set up identity keys whose
 *   device keys are written to `.seed/users.json` (gitignored).
 * - The project `seed-demo`: created with `ygg-admin create-project`, keyed with epoch 1, made
 *   `active` by admitting the second admin, with two sites, a manifest and a de-identification
 *   UID secret.
 * - Synthetic data, encrypted and uploaded: a DICOM CT series and a NIfTI MR volume for a patient
 *   of one site, a PNG photo uploaded by the annotator for a patient of the other, and a brain MR
 *   study of four sequences (T1, T1c, T2, FLAIR) for a third patient, which opens in the
 *   `t1-t1c-t2-flair` hanging protocol.
 * - The project `seed-open-demo`: an open project (not end-to-end encrypted, the server holds its
 *   key) made a demo project, with a CT phantom and a photo, administered by the same two admins,
 *   and a demo account (`visitor@seed.example.org`, device key in `.seed/users.json`) that visits
 *   it as the public sign-up's accounts do: annotating in its tab's memory only. Left out when
 *   the server takes no open projects (no `YGG_OPEN_PROJECTS_KEY`).
 *
 * Each step checks what already exists, so running it again changes nothing. Data is created
 * only while the project has no patients. Data, texts and the secret written before YGG1 1.1
 * (small objects of version 1, which clients no longer open) are deleted or replaced first. The script starts its own API (port 8190) and job
 * worker against the development database and stops them when it ends.
 *
 * Another running stack (the smoke test's): `YGG_SEED_API_URL` and `YGG_SEED_WEB_ORIGIN` (its app
 * URL), `YGG_SEED_ADMIN` (its `ygg-admin`, a JSON array), `YGG_MAILPIT_API` and `YGG_SEED_DIR`.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  type BoundContext,
  createProjectEpoch,
  deriveObjectKey,
  encryptAsset,
  epochSecret,
  generateIdentity,
  type Identity,
  ready,
  sealBoundObject,
  sealKey,
  signAnnotation,
  uuidv7,
  wrapEpochKeyFor,
} from "@yggdrasil/crypto";
import {
  type AssetMeta,
  type EntityMeta,
  type PatientMeta,
  type SeriesMeta,
  type StudyMeta,
  validate,
} from "@yggdrasil/specs";
import { fromBase64, ok, type Schemas, toBase64 } from "./seed/client.ts";
import { createJob, registerProcessor } from "./seed/processors.ts";
import {
  ADA,
  type Person,
  Project,
  person,
  readUsers,
  SEED_DIR,
  SLUG,
  serverEnv,
  USERS_FILE,
  withApi,
} from "./seed/project.ts";
import {
  type BrainSequence,
  brainSeries,
  ctSeries,
  niftiVolume,
  photoPng,
} from "./seed/synthetic.ts";

const API_PORT = 8190;

const BRUNO = "bruno@seed.example.org";
const CHIARA = "chiara@seed.example.org";
const SUPERADMIN = "superadmin@seed.example.org";
/** A demo account (spec §9), which visits `OPEN_SLUG` without being a member. */
const VISITOR = "visitor@seed.example.org";
const OPEN_SLUG = "seed-open-demo";
const OPEN_TITLE = "Public demo: synthetic sample";

function log(message: string): void {
  console.log(`seed: ${message}`);
}

/** `ygg-admin`: from this checkout, or the command in `YGG_SEED_ADMIN` (a JSON array, such as
 * the smoke stack's `docker compose … exec -T api ygg-admin`). */
const ADMIN_COMMAND: string[] = process.env.YGG_SEED_ADMIN
  ? (JSON.parse(process.env.YGG_SEED_ADMIN) as string[])
  : ["uv", "run", "ygg-admin"];

function admin(...args: string[]): string {
  const [program = "uv", ...prefix] = ADMIN_COMMAND;
  return execFileSync(program, [...prefix, ...args], {
    cwd: new URL("..", import.meta.url).pathname,
    env: serverEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

// --- Setting the project up -------------------------------------------------------------------

/**
 * Genesis and epoch 1 wrapped to the log's members; `escrowKey`: the server's escrow key, which an
 * `escrow` record names before the epoch (an open project, YGG1 1.10) and the epoch key is sealed
 * to as well.
 */
async function keyProject(project: Project, escrowKey?: Uint8Array): Promise<void> {
  const { api } = project.admin.session;
  const params = { path: { project_id: project.id } };
  if (!(await project.replay())) {
    const { x25519, ed25519 } = project.admin.identity;
    ok(
      await api.POST("/v1/projects/{project_id}/genesis", {
        params,
        body: project.sign({
          type: "genesis",
          x25519: x25519.publicKey,
          ed25519: ed25519.publicKey,
        }),
      }),
      "posting the genesis record",
    );
    log("genesis record");
    await project.replay();
  }
  if (escrowKey && project.log.epoch === 0 && !project.log.escrow) {
    const made = await api.POST("/v1/projects/{project_id}/escrow", {
      params,
      body: project.sign({ type: "escrow", x25519: escrowKey }),
    });
    if (made.response.status !== 204) {
      throw new Error(`making the project open: ${made.response.status}`);
    }
    log("escrow record: open project");
    await project.replay();
  }
  if (project.log.epoch === 0) {
    const epoch = createProjectEpoch();
    const wraps = await Promise.all(
      [...project.log.members].map(async ([userId, member]) => ({
        recipientId: userId,
        key: toBase64(await wrapEpochKeyFor(project.id, epoch, member.x25519)),
      })),
    );
    ok(
      await api.POST("/v1/projects/{project_id}/epochs", {
        params,
        body: {
          record: project.sign({ type: "epoch", epoch: 1, publicKey: epoch.publicKey }),
          wraps,
          ...(project.log.escrow && {
            escrow: toBase64(
              await sealKey(project.log.escrow, epoch.privateKey, {
                purpose: "bound-epoch-key",
                subjectId: project.id,
                epoch: 1,
                root: project.log.root,
              }),
            ),
          }),
        },
      }),
      "creating epoch 1",
    );
    log("epoch 1");
    await project.replay();
  }
}

async function sites(project: Project, names: string[]): Promise<Map<string, string>> {
  const { api } = project.admin.session;
  const params = { path: { project_id: project.id } };
  const existing = ok(
    await api.GET("/v1/projects/{project_id}/sites", { params }),
    "listing sites",
  );
  const byName = new Map(existing.map((site) => [site.name, site.id]));
  for (const name of names) {
    if (byName.has(name)) continue;
    const site = ok(
      await api.POST("/v1/projects/{project_id}/sites", { params, body: { name } }),
      `creating site ${name}`,
    );
    byName.set(name, site.id);
    log(`site ${name}`);
  }
  return byName;
}

/** Invites `member` (unless they are already) and admits them with a wrap of the current epoch. */
async function admit(
  project: Project,
  member: Person,
  role: string,
  extra: { flags?: Schemas["MemberFlags"]; siteId?: string } = {},
): Promise<void> {
  const { api } = project.admin.session;
  const params = { path: { project_id: project.id } };
  const members = ok(
    await api.GET("/v1/projects/{project_id}/members", { params, query: { limit: 500 } }),
    "listing members",
  );
  let membership = members.find((m) => m.userId === member.userId && m.state !== "removed");
  if (!membership) {
    await project.replay();
    const invitationId = uuidv7();
    membership = ok(
      await api.POST("/v1/projects/{project_id}/invitations", {
        params,
        body: {
          record: project.sign({ type: "invitation", invitationId, email: member.email, role }),
          ...extra,
        },
      }),
      `inviting ${member.email}`,
    );
    log(`invited ${member.email} as ${role}`);
  }
  if (membership.state !== "awaiting_key") return;
  await project.replay();
  const { x25519, ed25519 } = member.identity;
  const epoch = await project.epochKey();
  ok(
    await api.POST("/v1/projects/{project_id}/members/{user_id}/key", {
      params: { path: { project_id: project.id, user_id: member.userId } },
      body: {
        record: project.sign({
          type: "member-key",
          userId: member.userId,
          invitationId: membership.invitationId ?? null,
          x25519: x25519.publicKey,
          ed25519: ed25519.publicKey,
        }),
        wrap: {
          epoch: project.log.epoch,
          key: toBase64(await wrapEpochKeyFor(project.id, epoch, x25519.publicKey)),
        },
      },
    }),
    `admitting ${member.email}`,
  );
  log(`admitted ${member.email}`);
}

/**
 * Publishes `seed/<name>` (default `manifest.json`) as version 1, or, when a database seeded
 * before the file changed holds another text, as the next version (only additions keep the data
 * valid).
 */
async function publishManifest(project: Project, name = "manifest.json"): Promise<void> {
  const file = readFileSync(new URL(`seed/${name}`, import.meta.url), "utf8");
  const published = (await project.get()).manifestVersion;
  const params = { path: { project_id: project.id } };
  let version = 1;
  if (published !== null) {
    const current = ok(
      await project.admin.session.api.GET("/v1/projects/{project_id}/manifests/{version}", {
        params: { path: { project_id: project.id, version: published } },
      }),
      "reading the manifest",
    );
    const withoutVersion = (text: string) => {
      const { manifestVersion: _, ...rest } = JSON.parse(text) as Record<string, unknown>;
      return JSON.stringify(rest);
    };
    if (withoutVersion(current.manifest) === withoutVersion(file)) return;
    version = published + 1;
  }
  const manifest = file.replace('"manifestVersion": 1,', `"manifestVersion": ${version},`);
  await project.replay();
  const sha256 = createHash("sha256").update(manifest, "utf8").digest();
  ok(
    await project.admin.session.api.POST("/v1/projects/{project_id}/manifests", {
      params,
      body: { manifest, record: project.sign({ type: "manifest", version, sha256 }) },
    }),
    "publishing the manifest",
  );
  log(`manifest version ${version}`);
}

// --- Encrypted data ----------------------------------------------------------------------------

/** Encrypts and uploads entities and assets as one member, under the current epoch. */
class Uploader {
  readonly member: Person;
  readonly project: Project;
  readonly epoch: number;
  readonly secret: Uint8Array;

  constructor(member: Person, project: Project, epoch: number, secret: Uint8Array) {
    this.member = member;
    this.project = project;
    this.epoch = epoch;
    this.secret = secret;
  }

  get params() {
    return { path: { project_id: this.project.id } };
  }

  /** A new row's metadata, bound to the project, its kind and `parentId` (YGG1 1.1). */
  meta(id: string, value: EntityMeta, parentId: string | null): Schemas["EncMeta"] {
    const checked = validate("urn:ygg:schema:data:entity-meta:1", value);
    if (!checked.ok) throw new Error(`invalid entity-meta: ${JSON.stringify(checked.errors)}`);
    const plaintext = new TextEncoder().encode(JSON.stringify(value));
    const context = { type: "entity-meta", projectId: this.project.id, kind: value.kind, parentId };
    const enc = sealBoundObject(deriveObjectKey(this.secret, id), plaintext, {
      context: context as BoundContext,
      objectId: id,
    });
    return { enc: toBase64(enc), epoch: this.epoch, keyMode: "derived", revision: 0 };
  }

  async patient(siteId: string, value: PatientMeta): Promise<string> {
    const id = uuidv7();
    const { api } = this.member.session;
    const body = { id, siteId, encMeta: this.meta(id, value, null) };
    ok(
      await api.POST("/v1/projects/{project_id}/patients", { params: this.params, body }),
      "patient",
    );
    return id;
  }

  async study(patientId: string, ordinal: number, value: StudyMeta): Promise<string> {
    const id = uuidv7();
    const { api } = this.member.session;
    const body = { id, patientId, ordinal, encMeta: this.meta(id, value, patientId) };
    ok(await api.POST("/v1/projects/{project_id}/studies", { params: this.params, body }), "study");
    return id;
  }

  async series(
    studyId: string,
    modality: string,
    plugin: string,
    value: SeriesMeta,
  ): Promise<string> {
    const id = uuidv7();
    const { api } = this.member.session;
    const body = {
      id,
      studyId,
      modality,
      plugin,
      encMeta: this.meta(id, value, studyId),
      // Synthetic data holds nothing to remove: the receipt says so rather than name a profile.
      deidReceipt: {
        profile: { id: "synthetic", version: 1 },
        options: [],
        tool: { name: "@yggdrasil/scripts", version: "0.0.0" },
        riskFlags: [],
      },
    };
    ok(await api.POST("/v1/projects/{project_id}/series", { params: this.params, body }), "series");
    return id;
  }

  /** Encrypts each file as a YGG1 container, uploads it and completes it. */
  async assets(seriesId: string, files: { bytes: Uint8Array; meta: AssetMeta }[]): Promise<void> {
    const { api } = this.member.session;
    const prepared = await Promise.all(
      files.map(async ({ bytes, meta }) => {
        const id = uuidv7();
        const params = {
          key: deriveObjectKey(this.secret, id),
          assetId: id,
          epoch: this.epoch,
          keyMode: "derived" as const,
          plaintextLength: bytes.length,
        };
        const parts: Uint8Array[] = [];
        for await (const part of encryptAsset(params, [bytes])) parts.push(part);
        const container = Buffer.concat(parts);
        return { id, container, meta };
      }),
    );
    const slots = ok(
      await api.POST("/v1/projects/{project_id}/assets", {
        params: this.params,
        body: {
          assets: prepared.map(({ id, container, meta }) => ({
            id,
            seriesId,
            size: container.length,
            chunkSize: 65536 as const,
            sha256: createHash("sha256").update(container).digest("base64"),
            encMeta: this.meta(id, meta, seriesId),
          })),
        },
      }),
      "requesting upload slots",
    );
    for (const [index, slot] of slots.slots.entries()) {
      const container = prepared[index]?.container;
      if (!container || slot.upload.method !== "put") throw new Error("unexpected upload slot");
      const put = await fetch(slot.upload.url, {
        method: "PUT",
        body: container,
        headers: slot.upload.headers,
      });
      if (!put.ok) throw new Error(`uploading ${slot.id}: ${put.status} ${await put.text()}`);
      ok(
        await api.POST("/v1/projects/{project_id}/assets/{asset_id}/complete", {
          params: { path: { project_id: this.project.id, asset_id: slot.id } },
        }),
        "completing an upload",
      );
    }
  }
}

async function seedData(
  project: Project,
  ada: Person,
  chiara: Person,
  siteIds: Map<string, string>,
): Promise<void> {
  const existing = ok(
    await ada.session.api.GET("/v1/projects/{project_id}/patients", {
      params: { path: { project_id: project.id }, query: { limit: 1 } },
    }),
    "listing patients",
  );
  const [found] = existing.items;
  if (found && !isVersion1(found.encMeta.enc)) {
    log("data already present");
    return;
  }
  if (found) await deleteVersion1Data(project, ada);
  const key = await project.epochKey();
  const secret = await epochSecret(project.id, key);
  const modena = siteIds.get("Modena") ?? "";
  const bologna = siteIds.get("Bologna") ?? "";

  // Metadata follows specs/data/entity-meta-v1; the clinical form is the manifest's.
  const asAda = new Uploader(ada, project, key.epoch, secret);
  const first = await asAda.patient(modena, {
    kind: "patient",
    pseudonym: "SEED-001",
    form: { sex: { choice: "female" }, age: { value: 54 } },
  });
  const baseline = await asAda.study(first, 0, {
    kind: "study",
    timepoint: "baseline",
    date: "2020-01-15",
    label: "baseline",
  });
  const ct = ctSeries("SEED-001");
  // ctSeries's geometry: 64×64 pixels of 4 mm, 16 slices 5 mm apart, centred on the origin.
  const ctOrigin = -(63 * 4) / 2;
  const ctId = await asAda.series(baseline, "ct", "ygg.volume@1", {
    kind: "series",
    description: "Synthetic CT phantom",
    header: { Modality: "CT", SliceThickness: 5 },
    geometry: {
      dimensions: [64, 64, 16],
      spacing: [4, 4, 5],
      origin: [ctOrigin, ctOrigin, -40],
      direction: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    },
  });
  await asAda.assets(
    ctId,
    ct.files.map((bytes, index) => ({
      bytes,
      meta: {
        kind: "asset",
        format: "dicom",
        mediaType: "application/dicom",
        dicom: {
          instanceNumber: index + 1,
          rows: 64,
          columns: 64,
          imagePositionPatient: [ctOrigin, ctOrigin, (index - 8) * 5],
          imageOrientationPatient: [1, 0, 0, 0, 1, 0],
          pixelSpacing: [4, 4],
        },
      },
    })),
  );
  // niftiVolume's RAS sform (4 mm, centred) in LPS.
  const mrId = await asAda.series(baseline, "mri", "ygg.volume@1", {
    kind: "series",
    description: "Synthetic MR volume",
    geometry: {
      dimensions: [48, 48, 24],
      spacing: [4, 4, 4],
      origin: [94, 94, -46],
      direction: [
        [-1, 0, 0],
        [0, -1, 0],
        [0, 0, 1],
      ],
    },
  });
  await asAda.assets(mrId, [
    {
      bytes: niftiVolume(),
      meta: { kind: "asset", format: "nifti", mediaType: "application/x-nifti" },
    },
  ]);
  log("patient SEED-001: CT (DICOM) and MR (NIfTI)");

  const asChiara = new Uploader(chiara, project, key.epoch, secret);
  const second = await asChiara.patient(bologna, {
    kind: "patient",
    pseudonym: "SEED-002",
    form: { sex: { choice: "male" }, age: { value: 61 } },
  });
  const visit = await asChiara.study(second, 0, {
    kind: "study",
    timepoint: "baseline",
    date: "2021-03-02",
    label: "baseline",
  });
  const photoId = await asChiara.series(visit, "photo", "ygg.image2d@1", {
    kind: "series",
    description: "Synthetic lesion photo",
  });
  await asChiara.assets(photoId, [
    {
      bytes: photoPng(),
      meta: {
        kind: "asset",
        format: "png",
        mediaType: "image/png",
        image: { width: 256, height: 192 },
      },
    },
  ]);
  log("patient SEED-002: photo (PNG), uploaded by the annotator");
}

const BRAIN_SEQUENCES: readonly { id: BrainSequence; description: string }[] = [
  { id: "t1", description: "Synthetic T1" },
  { id: "t1c", description: "Synthetic T1 post-contrast" },
  { id: "t2", description: "Synthetic T2" },
  { id: "flair", description: "Synthetic FLAIR" },
];

/**
 * A brain MR study of four sequences for patient SEED-003 of Modena, filed under the
 * `brain` entry, so the `t1-t1c-t2-flair` hanging protocol opens on seeded data. Added once: when
 * no series of that entry exists (databases seeded before it get it on the next `make seed`).
 */
async function seedBrain(project: Project, ada: Person, siteIds: Map<string, string>) {
  const listed = ok(
    await ada.session.api.GET("/v1/projects/{project_id}/series", {
      params: { path: { project_id: project.id }, query: { limit: 500 } },
    }),
    "listing series",
  );
  if (listed.items.some((series) => series.modality === "brain")) return;
  const key = await project.epochKey();
  const asAda = new Uploader(ada, project, key.epoch, await epochSecret(project.id, key));
  const patient = await asAda.patient(siteIds.get("Modena") ?? "", {
    kind: "patient",
    pseudonym: "SEED-003",
    form: { sex: { choice: "male" }, age: { value: 47 } },
  });
  const study = await asAda.study(patient, 0, {
    kind: "study",
    timepoint: "baseline",
    date: "2022-05-10",
    label: "brain MRI",
  });
  // brainSeries's geometry: 32×32 pixels of 4 mm, 12 slices 5 mm apart, centred on the origin.
  const origin = -(31 * 4) / 2;
  for (const { id: sequence, description } of BRAIN_SEQUENCES) {
    const files = brainSeries("SEED-003", sequence, { description }).files;
    const seriesId = await asAda.series(study, "brain", "ygg.volume@1", {
      kind: "series",
      description,
      sequence,
      header: { Modality: "MR", SliceThickness: 5 },
      geometry: {
        dimensions: [32, 32, 12],
        spacing: [4, 4, 5],
        origin: [origin, origin, -30],
        direction: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
      },
    });
    await asAda.assets(
      seriesId,
      files.map((bytes, index) => ({
        bytes,
        meta: {
          kind: "asset",
          format: "dicom",
          mediaType: "application/dicom",
          dicom: {
            instanceNumber: index + 1,
            rows: 32,
            columns: 32,
            imagePositionPatient: [origin, origin, (index - 6) * 5],
            imageOrientationPatient: [1, 0, 0, 0, 1, 0],
            pixelSpacing: [4, 4],
          },
        },
      })),
    );
  }
  log("patient SEED-003: brain MR study (T1, T1c, T2, FLAIR as DICOM)");
}

/** Whether a small object (base64) is of version 1: written before YGG1 1.1. */
function isVersion1(enc: string): boolean {
  return Buffer.from(enc, "base64")[0] === 1;
}

/** Tombstones every patient (with what lies below) of data written before YGG1 1.1. */
async function deleteVersion1Data(project: Project, member: Person): Promise<void> {
  const { api } = member.session;
  const path = { project_id: project.id };
  for (;;) {
    const page = ok(
      await api.GET("/v1/projects/{project_id}/patients", {
        params: { path, query: { limit: 100 } },
      }),
      "listing patients",
    );
    if (page.items.length === 0) break;
    for (const patient of page.items) {
      const result = await api.DELETE("/v1/projects/{project_id}/patients/{patient_id}", {
        params: { path: { ...path, patient_id: patient.id } },
      });
      if (!result.response.ok) throw new Error(`deleting patient: ${result.response.status}`);
    }
  }
  log("deleted data written before YGG1 1.1 (version 1 metadata)");
}

/** A small object of a project-level type (YGG1 1.1: bound to the project). */
function sealProjectText(
  projectId: string,
  secret: Uint8Array,
  type: "project-secret" | "project-text",
  plaintext: Uint8Array,
): { enc: string; id: string } {
  const id = uuidv7();
  const enc = sealBoundObject(deriveObjectKey(secret, id), plaintext, {
    context: { type, projectId },
    objectId: id,
  });
  return { enc: toBase64(enc), id };
}

async function seedSecret(project: Project): Promise<void> {
  const { api } = project.admin.session;
  const params = { path: { project_id: project.id } };
  const existing = ok(await api.GET("/v1/projects/{project_id}/secrets", { params }), "secrets");
  const found = existing.find((s) => s.name === "deid-uid");
  if (found && !isVersion1(found.value.enc)) return;
  const key = await project.epochKey();
  const { enc, id } = sealProjectText(
    project.id,
    await epochSecret(project.id, key),
    "project-secret",
    randomBytes(32),
  );
  ok(
    await api.PUT("/v1/projects/{project_id}/secrets/{name}", {
      params: { path: { project_id: project.id, name: "deid-uid" } },
      body: { enc, id, epoch: key.epoch },
    }),
    "setting the de-identification secret",
  );
  log("de-identification UID secret");
}

/** The project's protocol and notes, encrypted as `project-text`. */
async function seedTexts(project: Project): Promise<void> {
  const current = await project.get();
  if (current.protocol && !isVersion1(current.protocol.enc)) return;
  const key = await project.epochKey();
  const secret = await epochSecret(project.id, key);
  const text = (plaintext: string) => ({
    ...sealProjectText(project.id, secret, "project-text", new TextEncoder().encode(plaintext)),
    epoch: key.epoch,
  });
  ok(
    await project.admin.session.api.PATCH("/v1/projects/{project_id}", {
      params: { path: { project_id: project.id } },
      body: {
        protocol: text(
          "Synthetic demo protocol: annotate the CT phantom, the MR volume and the lesion photo. No patient data.",
        ),
        notes: text("Seeded by make seed for development."),
      },
    }),
    "setting the protocol and notes",
  );
  log("encrypted protocol and notes");
}

/**
 * Gives a seeded account its profile and accepts the research-use terms in force, as its first
 * visit to the app would (spec §9), so that the demo opens on the projects.
 */
async function welcome(
  who: Person,
  givenName: string,
  familyName: string,
  affiliation: Schemas["Affiliation"],
): Promise<void> {
  const me = ok(await who.session.api.GET("/v1/me"), "reading the account");
  if (!me.profile) {
    ok(
      await who.session.api.PUT("/v1/me/profile", {
        body: { givenName, familyName, affiliation, institution: "Seed University" },
      }),
      "giving the profile",
    );
  }
  if (!me.termsAcceptedAt) {
    ok(
      await who.session.api.POST("/v1/me/terms", { body: { version: me.termsVersion } }),
      "accepting the terms",
    );
  }
}

// --- The open demo project ---------------------------------------------------------------------

/** A CT phantom and a lesion photo, once: while the project has no patients. */
async function seedOpenData(project: Project, ada: Person, siteId: string): Promise<void> {
  const existing = ok(
    await ada.session.api.GET("/v1/projects/{project_id}/patients", {
      params: { path: { project_id: project.id }, query: { limit: 1 } },
    }),
    "listing patients",
  );
  if (existing.items.length > 0) return;
  const key = await project.epochKey();
  const asAda = new Uploader(ada, project, key.epoch, await epochSecret(project.id, key));
  const first = await asAda.patient(siteId, { kind: "patient", pseudonym: "OPEN-001" });
  const study = await asAda.study(first, 0, {
    kind: "study",
    timepoint: "baseline",
    label: "baseline",
  });
  // ctSeries's geometry, as in `seedData`.
  const ctOrigin = -(63 * 4) / 2;
  const ctId = await asAda.series(study, "ct", "ygg.volume@1", {
    kind: "series",
    description: "Synthetic CT phantom",
    header: { Modality: "CT", SliceThickness: 5 },
    geometry: {
      dimensions: [64, 64, 16],
      spacing: [4, 4, 5],
      origin: [ctOrigin, ctOrigin, -40],
      direction: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    },
  });
  await asAda.assets(
    ctId,
    ctSeries("OPEN-001").files.map((bytes, index) => ({
      bytes,
      meta: {
        kind: "asset",
        format: "dicom",
        mediaType: "application/dicom",
        dicom: {
          instanceNumber: index + 1,
          rows: 64,
          columns: 64,
          imagePositionPatient: [ctOrigin, ctOrigin, (index - 8) * 5],
          imageOrientationPatient: [1, 0, 0, 0, 1, 0],
          pixelSpacing: [4, 4],
        },
      },
    })),
  );
  const second = await asAda.patient(siteId, { kind: "patient", pseudonym: "OPEN-002" });
  const visit = await asAda.study(second, 0, {
    kind: "study",
    timepoint: "baseline",
    label: "baseline",
  });
  const photoId = await asAda.series(visit, "photo", "ygg.image2d@1", {
    kind: "series",
    description: "Synthetic lesion photo",
  });
  await asAda.assets(photoId, [
    {
      bytes: photoPng(),
      meta: {
        kind: "asset",
        format: "png",
        mediaType: "image/png",
        image: { width: 256, height: 192 },
      },
    },
  ]);
  log(`${OPEN_SLUG}: patients OPEN-001 (CT) and OPEN-002 (photo)`);
}

/**
 * A member's annotation of `task` (`id@version`) on `target`, submitted, sealed and signed by
 * `by` as their client does (YGG1 1.1, 1.7 §6.5). Returns its ID.
 */
async function annotate(
  project: Project,
  by: Person,
  task: string,
  type: string,
  target: { kind: "series"; id: string },
  payload: unknown,
): Promise<string> {
  const id = uuidv7();
  const key = await project.epochKey();
  const context = {
    type: "annotation-payload",
    projectId: project.id,
    targetKind: target.kind,
    targetId: target.id,
    task,
  } as const;
  const enc = sealBoundObject(
    deriveObjectKey(await epochSecret(project.id, key), id),
    new TextEncoder().encode(JSON.stringify(payload)),
    { context, objectId: id, revision: 1 },
  );
  const signature = signAnnotation(by.identity.ed25519.privateKey, {
    root: project.log.root,
    signer: by.userId,
    author: by.userId,
    annotationId: id,
    revision: 1,
    epoch: key.epoch,
    context: { projectId: project.id, targetKind: target.kind, targetId: target.id, task },
    consensus: null,
    derivedFrom: [],
    payload: enc,
  });
  ok(
    await by.session.api.POST("/v1/projects/{project_id}/annotations", {
      params: { path: { project_id: project.id } },
      body: {
        id,
        task,
        type,
        target,
        status: "submitted",
        provenance: { method: "manual", derivedFrom: [] },
        payload: {
          enc: toBase64(enc),
          epoch: key.epoch,
          keyMode: "derived",
          signedBy: { user: by.userId, signature: toBase64(signature) },
        },
        assets: [],
        reading: 1,
      },
    }),
    `annotating ${task}`,
  );
  return id;
}

/** The open demo's CT series (`seedOpenData`'s). */
async function openCtSeries(project: Project): Promise<string> {
  const page = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/series", {
      params: { path: { project_id: project.id }, query: { limit: 100 } },
    }),
    "listing series",
  );
  const found = page.items.find((row) => row.modality === "ct" && !row.derivedFrom);
  if (!found) throw new Error(`${OPEN_SLUG} has no CT series`);
  return found.id;
}

/**
 * What the open demo publishes to its visitors (spec §9), once: Ada's reading of the CT's finding,
 * published as the reference, and Bruno's landmark of the lesion, under the public task
 * `landmarks`.
 */
async function seedOpenAnnotations(project: Project, bruno: Person, ct: string): Promise<void> {
  const ada = project.admin;
  const { api } = ada.session;
  const params = { path: { project_id: project.id } };
  const existing = ok(
    await api.GET("/v1/projects/{project_id}/annotations", {
      params: { ...params, query: { targetId: ct } },
    }),
    "listing annotations",
  );
  const version = (await project.get()).manifestVersion;
  const target = { kind: "series" as const, id: ct };
  if (!existing.items.some((row) => row.task.startsWith("finding@"))) {
    const finding = await annotate(
      project,
      ada,
      `finding@${version}`,
      "ygg.classification.single@1",
      target,
      { body: { choice: "lesion" } },
    );
    ok(
      await api.PUT("/v1/projects/{project_id}/annotations/{annotation_id}/published", {
        params: { path: { project_id: project.id, annotation_id: finding } },
        body: { published: true, dataCheck: DATA_CHECK },
      }),
      "publishing the reference reading",
    );
    log(`${OPEN_SLUG}: a published reference reading of the CT`);
  }
  if (!existing.items.some((row) => row.task.startsWith("landmarks@"))) {
    // The phantom's lesion: centred at (0.6, 0.42) of the 64-pixel slice, on slice 8 of 16.
    await annotate(project, bruno, `landmarks@${version}`, "ygg.geometry.point@1", target, {
      body: { label: "lesion-centre" },
      selector: { space: "pixel", frame: 8, geometry: { type: "Point", coordinates: [38, 27] } },
    });
    log(`${OPEN_SLUG}: a landmark of the CT's lesion`);
  }
  if (!(await project.get()).publicTasks.includes("landmarks")) {
    ok(
      await api.PUT("/v1/projects/{project_id}/public-tasks", {
        params,
        body: { tasks: ["landmarks"], dataCheck: DATA_CHECK },
      }),
      "making the landmarks public",
    );
  }
}

/** The statement shown on sharing (`apps/web/src/projects/dataCheck.tsx`): this data is synthetic. */
const DATA_CHECK = 1;

/** The SDK's threshold example processor (`sdk/python-processor/examples/threshold`). */
const THRESHOLD_DIR = new URL("../sdk/python-processor/examples/threshold/", import.meta.url)
  .pathname;

/** The open demo's processor: its keys (SDK keys file format) and token, kept in `.seed/`. */
interface KeptProcessor {
  readonly processor: string;
  readonly token: string;
  readonly keys: ReturnType<typeof processorKeys>;
}

/** `identity` as an SDK keys file (`ygg-processor keygen`'s format). */
function processorKeys(identity: Identity) {
  return {
    format: "yggdrasil-processor-keys",
    version: 1,
    x25519: {
      private: toBase64(identity.x25519.privateKey),
      public: toBase64(identity.x25519.publicKey),
    },
    ed25519: {
      seed: toBase64(identity.ed25519.privateKey),
      public: toBase64(identity.ed25519.publicKey),
    },
  };
}

/**
 * A processor output the open demo shows its visitors (spec §9): the SDK's threshold processor,
 * registered once (its keys and token in `.seed/open-demo-processor.json`), run on the CT with
 * `ygg-processor run --once` until it has written a proposal. Left out, with a line saying so,
 * when the run fails (no `uv`, another stack).
 */
async function seedOpenProcessor(apiUrl: string, project: Project, ct: string): Promise<void> {
  const { api } = project.admin.session;
  const file = `${SEED_DIR}/open-demo-processor.json`;
  const existing = ok(
    await api.GET("/v1/projects/{project_id}/annotations", {
      params: { path: { project_id: project.id }, query: { targetId: ct } },
    }),
    "listing annotations",
  );
  if (existing.items.some((row) => row.provenance.actor.kind === "processor")) return;
  let kept: KeptProcessor | undefined = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as KeptProcessor)
    : undefined;
  await project.replay();
  if (!kept || !project.log.processors.get(kept.processor)?.active) {
    const keys = processorKeys(generateIdentity());
    const bytes = readFileSync(`${THRESHOLD_DIR}descriptor.json`);
    // Project admins add only what the catalog offers (owner decision of 29 November 2026): the
    // superadmin offers the threshold processor, with these keys, to this project only.
    const operator = await person(apiUrl, SUPERADMIN, readUsers(), { log });
    const offered = await operator.session.api.POST("/v1/admin/processor-catalog", {
      body: {
        descriptorBytes: toBase64(bytes),
        publicKeys: { x25519: keys.x25519.public, ed25519: keys.ed25519.public },
        project: project.id,
      },
    });
    if (offered.response.status === 409) {
      // Offered by an earlier run, maybe with other keys: these are the ones it runs with now.
      const sha256 = createHash("sha256").update(bytes).digest("base64");
      const entries = ok(
        await operator.session.api.GET("/v1/admin/processor-catalog"),
        "listing the catalog",
      );
      const entry = entries.find(
        (e) => e.descriptorSha256 === sha256 && e.project === project.id && !e.withdrawnAt,
      );
      if (entry) {
        ok(
          await operator.session.api.PATCH("/v1/admin/processor-catalog/{entry_id}", {
            params: { path: { entry_id: entry.id } },
            body: { publicKeys: { x25519: keys.x25519.public, ed25519: keys.ed25519.public } },
          }),
          "updating the processor's keys",
        );
      }
    } else ok(offered, "offering the processor");
    const registered = await registerProcessor(project, {
      bytes,
      keys: { x25519: keys.x25519.public, ed25519: keys.ed25519.public },
      // `open-manifest.json` has its entry, so seeding again publishes nothing new.
      existingEntry: true,
    });
    kept = { processor: registered.processor, token: registered.token, keys };
    writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
    log(`${OPEN_SLUG}: the threshold processor registered`);
  }
  await createJob(project, kept.processor, [ct], JSON.stringify({ threshold: 100 }));
  const keysFile = `${SEED_DIR}/open-demo-processor.keys.json`;
  writeFileSync(keysFile, JSON.stringify(kept.keys), { mode: 0o600 });
  const work = `${SEED_DIR}/open-demo-processor.work`;
  mkdirSync(work, { recursive: true });
  try {
    execFileSync(
      "uv",
      ["run", "ygg-processor", "run", "threshold:process", "--once", "--wait", "5"],
      {
        cwd: THRESHOLD_DIR,
        env: {
          ...process.env,
          YGG_PROCESSOR_URL: apiUrl,
          YGG_PROCESSOR_ID: kept.processor,
          YGG_PROCESSOR_TOKEN: kept.token,
          YGG_PROCESSOR_KEYS: keysFile,
          YGG_PROCESSOR_DESCRIPTOR: `${THRESHOLD_DIR}descriptor.json`,
          YGG_PROCESSOR_ROOT: Buffer.from(project.log.root).toString("hex"),
          // One per registration: a database seeded again starts a new trust state.
          YGG_PROCESSOR_STATE: `${SEED_DIR}/open-demo-processor.${kept.processor}.state.json`,
          YGG_PROCESSOR_WORK_DIR: work,
        },
        stdio: ["ignore", "ignore", "inherit"],
        timeout: 180_000,
      },
    );
    log(`${OPEN_SLUG}: a threshold proposal on the CT`);
  } catch (error) {
    log(`${OPEN_SLUG}: no processor output (${error instanceof Error ? error.message : error})`);
  }
}

/**
 * `seed-open-demo`, an open demo project, and the demo account that visits it; nothing when the
 * server takes no open projects. A project created before the server had an escrow key stays as
 * it is (keyed, end-to-end encrypted: nothing makes it open later).
 */
async function seedOpenDemo(apiUrl: string, ada: Person, bruno: Person): Promise<void> {
  const listed = ok(await ada.session.api.GET("/v1/projects"), "listing projects");
  let projectId = listed.find((p) => p.slug === OPEN_SLUG)?.id;
  if (!projectId) {
    try {
      projectId = admin(
        "create-project",
        "--slug",
        OPEN_SLUG,
        "--title",
        OPEN_TITLE,
        "--admin-email",
        ADA,
        "--encryption",
        "server",
      );
    } catch {
      log(`${OPEN_SLUG} left out: the server takes no open projects (YGG_OPEN_PROJECTS_KEY)`);
      return;
    }
    log(`project ${OPEN_SLUG} (${projectId})`);
  }
  const project = new Project(projectId, ada);
  const params = { path: { project_id: project.id } };
  const served = await ada.session.api.GET("/v1/projects/{project_id}/escrow-key", { params });
  if (served.response.status === 404) {
    log(`${OPEN_SLUG} left out: the server takes no open projects (YGG_OPEN_PROJECTS_KEY)`);
    return;
  }
  await keyProject(project, fromBase64(ok(served, "reading the escrow key").publicKey));
  if (!project.log.escrow) {
    log(`${OPEN_SLUG} left out: it was keyed end-to-end encrypted`);
    return;
  }
  await admit(project, bruno, "admin");
  const siteIds = await sites(project, ["Modena"]);
  const status = (await project.get()).status;
  if (status !== "active") throw new Error(`${OPEN_SLUG} is ${status}, not active`);
  await publishManifest(project, "open-manifest.json");
  await seedSecret(project);
  await seedOpenData(project, ada, siteIds.get("Modena") ?? "");
  const ct = await openCtSeries(project);
  await project.replay();
  await seedOpenAnnotations(project, bruno, ct);
  await seedOpenProcessor(apiUrl, project, ct);
  if (!(await project.get()).demo) {
    ok(
      await ada.session.api.PUT("/v1/projects/{project_id}/demo", {
        params,
        body: { demo: true, dataCheck: DATA_CHECK },
      }),
      "making the project a demo",
    );
    log(`${OPEN_SLUG}: demo project`);
  }

  admin("create-user", "--demo", VISITOR);
  const visitor = await person(apiUrl, VISITOR, readUsers(), { log });
  await welcome(visitor, "Vera", "Visitor", "student");
  ok(await visitor.session.api.GET("/v1/projects/{project_id}/visit", { params }), "visiting");
  log(`${OPEN_SLUG}: ${VISITOR} visits it`);
}

// --- Main --------------------------------------------------------------------------------------

async function seed(apiUrl: string): Promise<void> {
  await ready();
  for (const email of [ADA, BRUNO, CHIARA]) admin("create-user", email);
  admin("create-superadmin", SUPERADMIN);
  const users = readUsers();
  const ada = await person(apiUrl, ADA, users, { log });
  const bruno = await person(apiUrl, BRUNO, users, { log });
  const chiara = await person(apiUrl, CHIARA, users, { log });
  await welcome(ada, "Ada", "Lovelace", "research");
  await welcome(bruno, "Bruno", "Rossi", "clinical");
  await welcome(chiara, "Chiara", "Bianchi", "student");

  const listed = ok(await ada.session.api.GET("/v1/projects"), "listing projects");
  let projectId = listed.find((p) => p.slug === SLUG)?.id;
  if (!projectId) {
    projectId = admin(
      "create-project",
      "--slug",
      SLUG,
      "--title",
      "Demo: synthetic imaging",
      "--admin-email",
      ADA,
      "--encryption",
      "e2e",
    );
    log(`project ${SLUG} (${projectId})`);
  }
  const project = new Project(projectId, ada);
  await keyProject(project);
  await admit(project, bruno, "admin");
  const siteIds = await sites(project, ["Modena", "Bologna"]);
  await admit(project, chiara, "annotator", {
    flags: { canUpload: true, canRunProcessors: false },
    siteId: siteIds.get("Bologna") ?? "",
  });
  const status = (await project.get()).status;
  if (status !== "active") throw new Error(`the project is ${status}, not active`);
  await publishManifest(project);
  await seedSecret(project);
  await seedTexts(project);
  await seedData(project, ada, chiara, siteIds);
  await seedBrain(project, ada, siteIds);
  await project.replay();
  await seedOpenDemo(apiUrl, ada, bruno);
  log(`done: ${SLUG} is active at epoch ${project.log.epoch}; device keys in ${USERS_FILE}`);
}

mkdirSync(SEED_DIR, { recursive: true });
await withApi(API_PORT, seed);
