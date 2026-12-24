// @vitest-environment node
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { QueryClient } from "@tanstack/react-query";
import {
  type BoundContext,
  createProjectEpoch,
  deriveObjectKey,
  epochSecret,
  ready,
  sealBoundObject,
  uuidv7,
  wrapEpochKeyFor,
} from "@yggdrasil/crypto";
import type { ProcessorDescriptor } from "@yggdrasil/specs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { KeyService } from "../crypto/service.ts";
import { ProjectLog, person, sync, worker } from "../crypto/testing.ts";
import type { Resolved } from "../export/selection.ts";

// Review findings G2-M1, G2-M2, G2-M3 and G2-L2: readers take the IDs they asked for and the
// parents they listed under, never the server's answer, so a server that substitutes a row or
// files one under another parent is refused. The server here is a table of answers; the crypto
// is the real worker's.

const routes = new Map<string, unknown>();
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  const GET = async (path: string, init: { params: { path: object; query?: object } }) => {
    const ids = Object.entries(init.params.path)
      .filter(([name]) => name !== "project_id")
      .map(([, value]) => value);
    const query = Object.entries(init.params.query ?? {})
      .filter(([name]) => name.endsWith("Id"))
      .map(([name, value]) => `${name}=${value}`);
    const key = [path, ...ids, ...query].join(" ");
    const data = routes.get(key);
    if (data === undefined) throw new Error(`unexpected request: ${key}`);
    return { data, response: new Response(null, { status: 200 }) };
  };
  return { ...actual, api: { GET } };
});
let current: unknown;
vi.mock("../crypto/keys.ts", async (original) => ({
  ...(await original<typeof import("../crypto/keys.ts")>()),
  keyWorker: () => current,
}));
vi.mock("@yggdrasil/cornerstone", () => ({ purgeViewers: () => undefined }));

const { jobInputs } = await import("../processors/inputs.ts");
const { descriptorCheckQuery, verifiedDescriptor } = await import("../processors/api.ts");
const { uploadTargets } = await import("../processors/trigger.ts");
const { seriesTaken } = await import("../processors/descriptor.ts");
const { collectInputs } = await import("../export/inputs.ts");
const { seriesAssetsQuery } = await import("./assets.ts");
const { fetchAnnotation, fetchMine, openAnnotations } = await import("../annotate/api.ts");
const { projectKeysQuery } = await import("../projects/data.ts");
const { SubstitutedRow } = await import("./verify.ts");
const { ProcessorTrustError } = await import("../processors/descriptor.ts");

beforeAll(ready);

const encoder = new TextEncoder();
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const P = "/v1/projects/{project_id}";
const page = (items: unknown[]) => ({ items, next: null });
const META: Record<string, object> = {
  patient: { pseudonym: "P-001" },
  asset: { format: "dicom", mediaType: "application/dicom" },
};

/** A project with two patients, each with a study, a CT series, an image and a member's mask. */
async function project() {
  const keys = worker();
  current = keys;
  const bundle = await keys.setUp(uuidv7());
  const log = await ProjectLog.create(person());
  await log.admit(bundle);
  const epoch = createProjectEpoch();
  await log.publishEpoch(epoch);
  await sync(keys, log);
  const key = await wrapEpochKeyFor(log.projectId, epoch, bundle.x25519);
  await keys.openWrap(log.projectId, { epoch: 1, key, chain: [] });
  const secret = await epochSecret(log.projectId, epoch);
  const projectId = log.projectId;
  const userId = bundle.userId;

  /** A row as a member's upload writes it, bound to its true parent. */
  const row = (kind: string, parentId: string | null, extra: object = {}) => {
    const id = uuidv7();
    const context = { type: "entity-meta", projectId, kind, parentId } as BoundContext;
    const plaintext = encoder.encode(JSON.stringify({ kind, ...META[kind] }));
    const enc = sealBoundObject(deriveObjectKey(secret, id), plaintext, {
      context,
      objectId: id,
      revision: 0,
    });
    const encMeta = { enc: toBase64(enc), epoch: 1, keyMode: "derived", revision: 0 };
    return { id, encMeta, deletedAt: null, ...extra };
  };
  /**
   * The caller's annotation of `task` on a series, bound to it, its body naming `mask`, sealed
   * and signed by the worker as the caller's client does (YGG1 1.7 §6.5).
   */
  const annotation = async (
    series: { id: string },
    patientId: string,
    mask: string | null,
    task = "finding@1",
    revision = 1,
    id = uuidv7(),
  ) => {
    const body = mask ? { mask } : { choice: "lesion" };
    const signed = await keys.sealAnnotation(
      projectId,
      {
        annotationId: id,
        revision,
        context: { targetKind: "series", targetId: series.id, task },
        consensus: null,
        derivedFrom: [],
      },
      encoder.encode(JSON.stringify({ body })),
    );
    const enc = signed.sealed;
    const signedBy = { user: userId, signature: toBase64(signed.signedBy.signature) };
    return {
      id,
      revision,
      task,
      type: "ygg.classification.single@1",
      status: "submitted",
      target: { kind: "series", id: series.id },
      patientId,
      seriesId: series.id,
      provenance: { actor: { kind: "user", id: userId }, method: "manual" },
      payload: { enc: toBase64(enc), epoch: 1, keyMode: "derived", sealedKey: null, signedBy },
      assets: mask ? [mask] : [],
      deletedAt: null,
    };
  };
  const patient = () => {
    const p = row("patient", null);
    const study = row("study", p.id, { patientId: p.id });
    const series = row("series", study.id, { studyId: study.id, plugin: "ygg.volume@1" });
    const image = row("asset", series.id, {
      seriesId: series.id,
      state: "complete",
      role: "source",
      size: 10,
    });
    const mask = row("asset", series.id, {
      seriesId: series.id,
      state: "complete",
      role: "derived",
      size: 5,
    });
    return { patient: p, study, series, image, mask };
  };
  return { keys, projectId, userId, mine: patient(), other: patient(), annotation };
}

/** The server's honest answers for a patient's rows. */
function serve(p: Awaited<ReturnType<typeof project>>["mine"]) {
  routes.set(`${P}/patients/{patient_id} ${p.patient.id}`, p.patient);
  routes.set(`${P}/studies/{study_id} ${p.study.id}`, p.study);
  routes.set(`${P}/series/{series_id} ${p.series.id}`, p.series);
  routes.set(`${P}/assets/{asset_id} ${p.image.id}`, p.image);
  routes.set(`${P}/assets/{asset_id} ${p.mask.id}`, p.mask);
  routes.set(`${P}/studies patientId=${p.patient.id}`, page([p.study]));
  routes.set(`${P}/series studyId=${p.study.id}`, page([p.series]));
  routes.set(`${P}/assets seriesId=${p.series.id}`, page([p.image]));
}

const DESCRIPTOR = {
  id: "ygg.threshold",
  version: "1.0.0",
  name: "Threshold",
  inputs: {
    level: "patient",
    modalities: ["ygg.volume@1"],
    annotations: [{ type: "ygg.classification.single@1", status: ["submitted"] }],
  },
  outputs: [],
  triggers: ["manual"],
  access: "per-job",
} as unknown as ProcessorDescriptor;

/** The verified manifest's task types. */
const TYPES = new Map([["finding", "ygg.classification.single@1"]]);

describe("per-job scope (G2-M1)", () => {
  it("refuses a target the server substituted", async () => {
    const { keys, projectId, mine, other } = await project();
    routes.clear();
    serve(mine);
    serve(other);
    // Asked for this patient, the server answers with the other one.
    routes.set(`${P}/patients/{patient_id} ${mine.patient.id}`, other.patient);
    const target = { kind: "patient", id: mine.patient.id } as const;
    const scope = await jobInputs(projectId, DESCRIPTOR, [target], { types: TYPES, worker: keys });
    expect(scope.inputs).toEqual([]);
    expect(scope.leftOut).toEqual([
      { kind: "patient", id: mine.patient.id, reason: "substituted-row" },
    ]);
  });

  it("grants a derived asset under the ID the payload names, inside the target only", async () => {
    const { keys, projectId, mine, other, annotation } = await project();
    routes.clear();
    serve(mine);
    serve(other);
    const finding = await annotation(mine.series, mine.patient.id, mine.mask.id);
    routes.set(`${P}/annotations patientId=${mine.patient.id}`, page([finding]));
    const target = { kind: "patient", id: mine.patient.id } as const;

    const honest = await jobInputs(projectId, DESCRIPTOR, [target], { types: TYPES, worker: keys });
    expect(honest.inputs.map((ref) => ref.id)).toContain(mine.mask.id);

    // Asked for the mask, the server answers with the other patient's image.
    routes.set(`${P}/assets/{asset_id} ${mine.mask.id}`, other.image);
    const substituted = await jobInputs(projectId, DESCRIPTOR, [target], {
      types: TYPES,
      worker: keys,
    });
    const granted = substituted.inputs.map((ref) => ref.id);
    expect(granted).not.toContain(other.image.id);
    expect(granted).not.toContain(mine.mask.id);
    expect(substituted.leftOut).toContainEqual({
      kind: "asset",
      id: mine.mask.id,
      reason: "substituted-row",
    });

    // A payload of this patient naming the other patient's mask: it lies outside the target.
    const naming = await annotation(mine.series, mine.patient.id, other.mask.id);
    routes.set(`${P}/annotations patientId=${mine.patient.id}`, page([naming]));
    const foreign = await jobInputs(projectId, DESCRIPTOR, [target], {
      types: TYPES,
      worker: keys,
    });
    expect(foreign.inputs.map((ref) => ref.id)).not.toContain(other.mask.id);
    expect(foreign.leftOut).toContainEqual({
      kind: "asset",
      id: other.mask.id,
      reason: "outside-target",
    });
  });
});

describe("export scope (G2-M2)", () => {
  it("takes a derived asset under the ID the payload names, from the export's series only", async () => {
    const { keys, projectId, mine, other, annotation } = await project();
    routes.clear();
    serve(mine);
    serve(other);
    routes.set(`${P}/patients`, page([mine.patient, other.patient]));
    routes.set(`${P}/studies`, page([mine.study, other.study]));
    routes.set(`${P}/series`, page([mine.series, other.series]));
    const resolved = {
      patients: [{ id: mine.patient.id }],
      studies: [{ id: mine.study.id, patientId: mine.patient.id }],
      series: [{ id: mine.series.id, studyId: mine.study.id }],
    } as unknown as Resolved;
    const choice = { tasks: [{ task: "finding", labels: null }], statuses: null };
    const run = (rows: unknown[]) =>
      collectInputs(projectId, resolved, choice, {
        types: TYPES,
        worker: keys as unknown as Pick<
          KeyService,
          "openRows" | "openAnnotations" | "verifyOutputs"
        >,
        listed: async () => rows as never,
      });
    const finding = await annotation(mine.series, mine.patient.id, mine.mask.id);

    const honest = await run([finding]);
    expect(honest.inputs.map((input) => input.ref.id)).toContain(mine.mask.id);
    expect(honest.bytes).toBe(15);

    routes.set(`${P}/assets/{asset_id} ${mine.mask.id}`, other.image);
    const substituted = await run([finding]);
    const taken = substituted.inputs.map((input) => input.ref.id);
    expect(taken).not.toContain(other.image.id);
    expect(taken).not.toContain(mine.mask.id);
    expect(substituted.leftOut).toContainEqual({
      kind: "asset",
      id: mine.mask.id,
      reason: "substituted-row",
    });

    const naming = await annotation(mine.series, mine.patient.id, other.mask.id);
    const foreign = await run([naming]);
    expect(foreign.inputs.map((input) => input.ref.id)).not.toContain(other.mask.id);
    expect(foreign.leftOut).toContainEqual({
      kind: "asset",
      id: other.mask.id,
      reason: "outside-selection",
    });
  });
});

describe("series viewer (G2-M3)", () => {
  it("shows only assets sealed under the series asked for", async () => {
    const { projectId, mine, other } = await project();
    routes.clear();
    // The other patient's image listed as this series', once with its own column and once with
    // the column rewritten to match.
    const moved = { ...other.image, seriesId: mine.series.id };
    routes.set(`${P}/assets seriesId=${mine.series.id}`, page([mine.image, other.image]));
    const client = new QueryClient();
    client.setQueryData(projectKeysQuery(projectId).queryKey, {} as never);
    const listed = await client.fetchQuery(seriesAssetsQuery(projectId, mine.series.id));
    expect(listed.assets.map((asset) => asset.row.id)).toEqual([mine.image.id]);
    expect(listed.unreadable).toEqual([]);

    routes.set(`${P}/assets seriesId=${mine.series.id}`, page([mine.image, moved]));
    client.removeQueries({ queryKey: seriesAssetsQuery(projectId, mine.series.id).queryKey });
    const result = await client.fetchQuery(seriesAssetsQuery(projectId, mine.series.id));
    expect(result.assets.map((asset) => asset.row.id)).toEqual([mine.image.id]);
    expect(result.unreadable).toEqual([{ row: moved, error: "authentication-failed" }]);
  });
});

describe("my annotation (G2-L2)", () => {
  it("loads only the caller's annotation of this task on this target", async () => {
    const { projectId, userId, mine, annotation } = await project();
    routes.clear();
    const target = { kind: "series", id: mine.series.id } as const;
    const here = await annotation(mine.series, mine.patient.id, null);
    const elsewhere = await annotation(mine.study, mine.patient.id, null);
    const otherTask = await annotation(mine.series, mine.patient.id, null, "notes@1");
    const listing = `${P}/annotations targetId=${mine.series.id}`;

    routes.set(listing, page([elsewhere, otherTask]));
    expect(await fetchMine(projectId, userId, "finding", target)).toBeNull();

    routes.set(listing, page([elsewhere, otherTask, here]));
    const found = await fetchMine(projectId, userId, "finding", target);
    expect(found?.row.id).toBe(here.id);
    expect(found?.body).toEqual({ choice: "lesion" });

    // One annotation asked for, another answered.
    routes.set(`${P}/annotations/{annotation_id} ${here.id}`, elsewhere);
    await expect(fetchAnnotation(projectId, here.id)).rejects.toBeInstanceOf(SubstitutedRow);
  });
});

// Review round 1 (docs/security/g2-review-1.md), batch 4: grant scope.

/** The descriptor an admin signed: one CT series at a time, run on upload. */
const SERIES_LEVEL = {
  ...DESCRIPTOR,
  inputs: { level: "series", modalities: ["ygg.volume@1"] },
  triggers: ["on-upload"],
} as unknown as ProcessorDescriptor;

/** A header a server would serve for a container (the signature cannot cover it). */
const anyHeader = async () => new Uint8Array(37);

describe("job targets come from the signed descriptor (R1-M4)", () => {
  it("refuses a target of another level than the signed descriptor's", async () => {
    const { keys, projectId, mine, other } = await project();
    routes.clear();
    serve(mine);
    serve(other);
    const series = { kind: "series", id: mine.series.id } as const;
    const honest = await jobInputs(projectId, SERIES_LEVEL, [series], {
      types: TYPES,
      worker: keys,
    });
    expect(honest.counts).toMatchObject({ patient: 0, study: 0, series: 1, asset: 1 });
    // The reviewer's repro: a patient target for a series-level descriptor granted the patient.
    const widened = jobInputs(projectId, SERIES_LEVEL, [{ kind: "patient", id: mine.patient.id }], {
      types: TYPES,
      worker: keys,
    });
    await expect(widened).rejects.toBeInstanceOf(ProcessorTrustError);
    await expect(widened).rejects.toMatchObject({ code: "target-refused" });
  });

  it("refuses a series target of a modality the signed descriptor does not take", async () => {
    const { keys, projectId, mine } = await project();
    routes.clear();
    serve(mine);
    routes.set(`${P}/series/{series_id} ${mine.series.id}`, {
      ...mine.series,
      plugin: "ygg.image2d@1",
    });
    await expect(
      jobInputs(projectId, SERIES_LEVEL, [{ kind: "series", id: mine.series.id }], {
        types: TYPES,
        worker: keys,
      }),
    ).rejects.toMatchObject({ code: "target-refused" });
  });

  it("checks a document served later with the same bytes again, and targets the signed one", async () => {
    const client = new QueryClient();
    // A real descriptor file, series level (the SDK's threshold example).
    const bytes = new Uint8Array(
      readFileSync(
        new URL(
          "../../../../sdk/python-processor/examples/threshold/descriptor.json",
          import.meta.url,
        ),
      ),
    );
    const signed = JSON.parse(new TextDecoder().decode(bytes)) as ProcessorDescriptor;
    const sha = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    client.setQueryData(projectKeysQuery("p").queryKey, {
      log: {
        alert: null,
        processors: [
          {
            id: "r",
            entryId: "ygg.threshold",
            access: "per-job",
            descriptorSha256: sha,
            active: true,
          },
        ],
      },
      epochs: [],
    } as never);
    const honest = {
      id: "r",
      processor: "ygg.threshold",
      access: "per-job",
      status: "active",
      descriptorBytes: toBase64(bytes),
      descriptorDocument: signed,
    } as never;
    expect(await verifiedDescriptor(client, "p", honest)).toEqual(signed);
    // The same bytes with a document that says level `patient` (the reviewer's repro): a new
    // check, which fails, instead of the cached verdict.
    const altered = {
      ...(honest as object),
      descriptorDocument: { ...signed, inputs: { level: "patient", modalities: [] } },
    } as never;
    expect(descriptorCheckQuery("p", altered).queryKey).not.toEqual(
      descriptorCheckQuery("p", honest).queryKey,
    );
    await expect(verifiedDescriptor(client, "p", altered)).rejects.toMatchObject({
      code: "descriptor-unverified",
    });
    // The on-upload trigger targets what the verified descriptor takes.
    const uploaded = [{ patientId: "P", studyId: "S", seriesId: "X", plugin: "ygg.volume@1" }];
    const takes = seriesTaken(signed, undefined, undefined);
    expect(uploadTargets(signed, uploaded, takes)).toEqual([{ kind: "series", id: "X" }]);
  });
});

describe("a member's mask relabelled sealed (R1-L7)", () => {
  it("is not granted to a job or an export without a processor's signature", async () => {
    const { keys, projectId, mine, annotation } = await project();
    routes.clear();
    serve(mine);
    const finding = await annotation(mine.series, mine.patient.id, mine.mask.id);
    routes.set(`${P}/annotations patientId=${mine.patient.id}`, page([finding]));
    // The server reports the member's mask as a processor's, with a key sealed to the epoch.
    const relabelled = {
      ...mine.mask,
      encMeta: { ...mine.mask.encMeta, keyMode: "sealed", sealedKey: toBase64(new Uint8Array(80)) },
      signature: null,
      statementHash: null,
    };
    routes.set(`${P}/assets/{asset_id} ${mine.mask.id}`, relabelled);
    const target = { kind: "patient", id: mine.patient.id } as const;
    const job = await jobInputs(projectId, DESCRIPTOR, [target], {
      types: TYPES,
      worker: keys,
      headerOf: anyHeader,
    });
    expect(job.inputs.map((ref) => ref.id)).not.toContain(mine.mask.id);
    expect(job.leftOut.find((left) => left.id === mine.mask.id)).toBeDefined();

    routes.set(`${P}/patients`, page([mine.patient]));
    routes.set(`${P}/studies`, page([mine.study]));
    routes.set(`${P}/series`, page([mine.series]));
    const resolved = {
      patients: [{ id: mine.patient.id }],
      studies: [{ id: mine.study.id, patientId: mine.patient.id }],
      series: [{ id: mine.series.id, studyId: mine.study.id }],
    } as unknown as Resolved;
    const exported = await collectInputs(
      projectId,
      resolved,
      { tasks: [{ task: "finding", labels: null }], statuses: null },
      { types: TYPES, worker: keys, listed: async () => [finding] as never, headerOf: anyHeader },
    );
    expect(exported.inputs.map((input) => input.ref.id)).not.toContain(mine.mask.id);
    expect(exported.leftOut.find((left) => left.id === mine.mask.id)).toBeDefined();
    // And the worker grants no sealed key it has not verified, whoever asks.
    await expect(
      keys.grantExportKeys(projectId, uuidv7(), uuidv7(), [
        { id: mine.mask.id, epoch: 1, keyMode: "sealed", sealedKey: new Uint8Array(80) },
      ]),
    ).rejects.toBeDefined();
  });
});

describe("type columns (R1-L8)", () => {
  it("grants no annotation whose type column is not its task's in the verified manifest", async () => {
    const { keys, projectId, mine, annotation } = await project();
    routes.clear();
    serve(mine);
    const types = new Map([
      ["finding", "ygg.classification.single@1"],
      ["notes", "ygg.free-text@1"],
    ]);
    // The reviewer's repro: a draft of another task relabelled as a submitted finding.
    const draft = await annotation(mine.series, mine.patient.id, mine.mask.id, "notes@1");
    const relabelled = { ...draft, status: "submitted", type: "ygg.classification.single@1" };
    routes.set(`${P}/annotations patientId=${mine.patient.id}`, page([relabelled]));
    const target = { kind: "patient", id: mine.patient.id } as const;
    await expect(
      jobInputs(projectId, DESCRIPTOR, [target], { types, worker: keys }),
    ).rejects.toMatchObject({ type: "ygg.classification.single@1" });
  });
});

describe("annotation revisions (R1-L9)", () => {
  it("refuses a revision older than one already read", async () => {
    const { keys, projectId, mine, annotation } = await project();
    const second = await annotation(mine.series, mine.patient.id, null, "finding@1", 2);
    const first = await annotation(mine.series, mine.patient.id, null, "finding@1", 1, second.id);
    const open = async (row: typeof first) => (await openAnnotations(projectId, [row as never]))[0];
    expect(await open(first)).toMatchObject({ body: { choice: "lesion" } });
    expect(await open(second)).toMatchObject({ body: { choice: "lesion" } });
    expect(await open(second)).toMatchObject({ body: { choice: "lesion" } });
    // Revision 1 again, its real ciphertext and column: refused once revision 2 was read.
    expect(await open(first)).toMatchObject({ error: "rejected" });
    void keys;
  });
});
