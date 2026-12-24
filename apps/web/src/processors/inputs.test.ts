// @vitest-environment node
import "fake-indexeddb/auto";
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
import { ProjectLog, person, sync, worker } from "../crypto/testing.ts";
import type { ScopeWorker } from "./inputs.ts";

// Review finding M3: a per-job processor receives only what verifiably lies inside its
// target, whatever the server's listings say.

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

const { jobInputs, MissingAnnotation } = await import("./inputs.ts");

beforeAll(ready);

const encoder = new TextEncoder();
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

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

async function project() {
  const keys = worker();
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
  /** A member's annotation on a series, bound to it and signed by its author (YGG1 §6.5). */
  const annotation = async (series: { id: string }, ids: object, task = "finding@1") => {
    const id = uuidv7();
    const target = { kind: "series", id: series.id };
    const signed = await keys.sealAnnotation(
      projectId,
      {
        annotationId: id,
        revision: 1,
        context: { targetKind: "series", targetId: series.id, task },
        consensus: null,
        derivedFrom: [],
      },
      encoder.encode('{"body":{"choice":"lesion"}}'),
    );
    return {
      id,
      revision: 1,
      task,
      type: "ygg.classification.single@1",
      status: "submitted",
      target,
      provenance: { actor: { kind: "user", id: bundle.userId }, method: "manual" },
      payload: {
        enc: toBase64(signed.sealed),
        epoch: 1,
        keyMode: "derived",
        sealedKey: null,
        signedBy: { user: bundle.userId, signature: toBase64(signed.signedBy.signature) },
      },
      assets: [],
      deletedAt: null,
      ...ids,
    };
  };
  return { keys, projectId, row, annotation };
}

const P = "/v1/projects/{project_id}";
const META: Record<string, object> = {
  patient: { pseudonym: "P-001" },
  asset: { format: "dicom", mediaType: "application/dicom" },
};

describe("job inputs", () => {
  it("grants only what lies inside the target, whatever the listings say (M3)", async () => {
    const { keys, projectId, row, annotation } = await project();
    // Two patients of the project, each with a study, a CT series and its image.
    const mine = row("patient", null);
    const study = row("study", mine.id, { patientId: mine.id });
    const series = row("series", study.id, { studyId: study.id, plugin: "ygg.volume@1" });
    const image = row("asset", series.id, {
      seriesId: series.id,
      state: "complete",
      role: "source",
    });
    const other = row("patient", null);
    const otherStudy = row("study", other.id, { patientId: other.id });
    const otherSeries = row("series", otherStudy.id, {
      studyId: otherStudy.id,
      plugin: "ygg.volume@1",
    });
    const otherImage = row("asset", otherSeries.id, {
      seriesId: otherSeries.id,
      state: "complete",
      role: "source",
    });
    const finding = await annotation(series, { patientId: mine.id, seriesId: series.id });
    const otherFinding = await annotation(otherSeries, {
      patientId: other.id,
      seriesId: otherSeries.id,
    });
    // A finding whose signature the server dropped: not granted.
    const unsigned = await annotation(series, { patientId: mine.id, seriesId: series.id });
    const { signedBy: _dropped, ...unsignedPayload } = unsigned.payload;
    unsigned.payload = unsignedPayload as typeof unsigned.payload;

    // The server lists the other patient's study, series, image and annotation as this
    // patient's, with their parent columns rewritten to match.
    const page = (items: unknown[]) => ({ items, next: null });
    routes.clear();
    routes.set(`${P}/patients/{patient_id} ${mine.id}`, mine);
    routes.set(
      `${P}/studies patientId=${mine.id}`,
      page([study, { ...otherStudy, patientId: mine.id }]),
    );
    routes.set(`${P}/series studyId=${study.id}`, page([series]));
    routes.set(
      `${P}/series studyId=${otherStudy.id}`,
      page([{ ...otherSeries, studyId: otherStudy.id }]),
    );
    routes.set(
      `${P}/assets seriesId=${series.id}`,
      page([image, { ...otherImage, seriesId: series.id }]),
    );
    routes.set(
      `${P}/annotations patientId=${mine.id}`,
      page([finding, unsigned, { ...otherFinding, patientId: mine.id }]),
    );
    routes.set(`${P}/assets seriesId=${otherSeries.id}`, page([otherImage]));
    // What a reader of the other annotation's target finds when it walks up.
    routes.set(`${P}/series/{series_id} ${otherSeries.id}`, otherSeries);
    routes.set(`${P}/studies/{study_id} ${otherStudy.id}`, otherStudy);

    const scope = await jobInputs(projectId, DESCRIPTOR, [{ kind: "patient", id: mine.id }], {
      types: new Map([["finding", "ygg.classification.single@1"]]),
      worker: keys,
    });
    const granted = scope.inputs.map((ref) => ref.id).sort();
    expect(granted).toEqual([mine.id, study.id, series.id, image.id, finding.id].sort());
    expect(scope.counts).toEqual({ patient: 1, study: 1, series: 1, asset: 1, annotation: 1 });
    for (const foreign of [otherStudy, otherSeries, otherImage, otherFinding]) {
      expect(granted).not.toContain(foreign.id);
    }
    expect(scope.leftOut).toEqual(
      expect.arrayContaining([
        { kind: "study", id: otherStudy.id, reason: "authentication-failed" },
        { kind: "asset", id: otherImage.id, reason: "authentication-failed" },
        { kind: "annotation", id: otherFinding.id, reason: "outside-target" },
        { kind: "annotation", id: unsigned.id, reason: "author-unverified" },
      ]),
    );

    // The other patient's series listed under this patient's own study.
    routes.set(
      `${P}/series studyId=${study.id}`,
      page([series, { ...otherSeries, studyId: study.id }]),
    );
    const again = await jobInputs(projectId, DESCRIPTOR, [{ kind: "patient", id: mine.id }], {
      types: new Map([["finding", "ygg.classification.single@1"]]),
      worker: keys,
    });
    expect(again.inputs.map((ref) => ref.id)).not.toContain(otherSeries.id);
    expect(again.leftOut).toContainEqual({
      kind: "series",
      id: otherSeries.id,
      reason: "authentication-failed",
    });
  });

  it("reads only the task an input is bound to (stacked processors, 1.34.0)", async () => {
    const { keys, projectId, row, annotation } = await project();
    const patient = row("patient", null);
    const study = row("study", patient.id, { patientId: patient.id });
    const series = row("series", study.id, { studyId: study.id, plugin: "ygg.volume@1" });
    const finding = await annotation(series, { patientId: patient.id, seriesId: series.id });
    const second = await annotation(
      series,
      { patientId: patient.id, seriesId: series.id },
      "second@1",
    );
    const page = (items: unknown[]) => ({ items, next: null });
    routes.clear();
    routes.set(`${P}/series/{series_id} ${series.id}`, series);
    routes.set(`${P}/assets seriesId=${series.id}`, page([]));
    routes.set(`${P}/annotations seriesId=${series.id}`, page([finding, second]));
    const stacked = {
      ...DESCRIPTOR,
      inputs: {
        level: "series",
        modalities: ["ygg.volume@1"],
        annotations: [{ id: "seeds", type: "ygg.classification.single@1", status: ["submitted"] }],
      },
    } as unknown as ProcessorDescriptor;
    const types = new Map([
      ["finding", "ygg.classification.single@1"],
      ["second", "ygg.classification.single@1"],
      ["empty", "ygg.classification.single@1"],
    ]);
    const target = [{ kind: "series" as const, id: series.id }];
    const read = async (task?: string) =>
      (
        await jobInputs(projectId, stacked, target, {
          types,
          worker: keys,
          entry: task === undefined ? undefined : { inputs: [{ input: "seeds", task }] },
        })
      ).inputs.map((ref) => ref.id);

    // Unbound: every task of the type, as before 1.34.0.
    expect((await read()).sort()).toEqual([series.id, finding.id, second.id].sort());
    expect((await read("second")).sort()).toEqual([series.id, second.id].sort());
    expect((await read("finding")).sort()).toEqual([series.id, finding.id].sort());
    const missing = await read("empty").catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(MissingAnnotation);
    expect(missing).toMatchObject({
      type: "ygg.classification.single@1",
      task: "empty",
      statuses: ["submitted"],
      targets: target,
    });
  });

  it("reads an optional input where there is one, and grants no more where there is none", async () => {
    const { keys, projectId, row, annotation } = await project();
    const patient = row("patient", null);
    const study = row("study", patient.id, { patientId: patient.id });
    const plain = row("series", study.id, { studyId: study.id, plugin: "ygg.volume@1" });
    const marked = row("series", study.id, { studyId: study.id, plugin: "ygg.volume@1" });
    const finding = await annotation(marked, { patientId: patient.id, seriesId: marked.id });
    const page = (items: unknown[]) => ({ items, next: null });
    routes.clear();
    for (const [one, items] of [
      [plain, []],
      [marked, [finding]],
    ] as const) {
      routes.set(`${P}/series/{series_id} ${one.id}`, one);
      routes.set(`${P}/assets seriesId=${one.id}`, page([]));
      routes.set(`${P}/annotations seriesId=${one.id}`, page([...items]));
    }
    const reads = (optional: boolean) =>
      jobInputs(
        projectId,
        {
          ...DESCRIPTOR,
          inputs: {
            level: "series",
            modalities: ["ygg.volume@1"],
            annotations: [{ id: "seeds", type: "ygg.classification.single@1", optional }],
          },
        } as unknown as ProcessorDescriptor,
        [plain, marked].map(({ id }) => ({ kind: "series" as const, id })),
        { types: new Map([["finding", "ygg.classification.single@1"]]), worker: keys },
      );
    const scope = await reads(true);
    expect(scope.inputs.map((ref) => ref.id).sort()).toEqual(
      [plain.id, marked.id, finding.id].sort(),
    );
    expect(scope.leftOut).toEqual([]);
    // Required: the refusal names the target that lacks it, and only that one.
    await expect(reads(false)).rejects.toMatchObject({
      targets: [{ kind: "series", id: plain.id }],
    });
  });

  it("grants nothing to a transcription session: it hears the voice only", async () => {
    routes.clear();
    const transcribe = {
      ...DESCRIPTOR,
      inputs: { level: "series", modalities: ["ygg.volume@1"] },
      triggers: ["interactive"],
      interaction: { mode: "transcribe", retainsAudio: false },
    } as unknown as ProcessorDescriptor;
    const none = { types: new Map(), worker: {} as ScopeWorker };
    const scope = await jobInputs("p", transcribe, [{ kind: "series", id: "s" }], none);
    expect(scope).toEqual({
      inputs: [],
      counts: { patient: 0, study: 0, series: 0, asset: 0, annotation: 0 },
      leftOut: [],
    });
    await expect(jobInputs("p", transcribe, [{ kind: "study", id: "s" }], none)).rejects.toThrow();
  });
});
