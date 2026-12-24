// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import type { ProcessorDescriptor } from "@yggdrasil/specs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../projects/data.ts";

// Stacked processors (contracts 1.34.0): an automatic processor that reads annotations waits for
// them instead of failing on new data, and the ready pass starts it on the targets the server
// lists, once per target.

const THRESHOLD = {
  id: "ygg.threshold",
  version: "1.0.0",
  name: "Threshold",
  inputs: { level: "series", modalities: ["ygg.volume@1"] },
  outputs: [{ id: "mask", type: "ygg.segmentation.labelmap@1" }],
  triggers: ["manual", "on-upload"],
  access: "per-job",
} as unknown as ProcessorDescriptor;
const CLASSIFIER = {
  ...THRESHOLD,
  id: "ygg.burden",
  name: "Burden",
  inputs: {
    level: "series",
    modalities: ["ygg.volume@1"],
    annotations: [{ id: "segmentation", type: "ygg.segmentation.labelmap@1" }],
  },
} as unknown as ProcessorDescriptor;

const processor = (id: string, entry: string) => ({
  id,
  processor: entry,
  status: "active",
  access: "per-job",
  holdsKey: false,
});
const PROCESSORS = [processor("p1", "threshold"), processor("p2", "burden")];
const DESCRIPTORS = new Map([
  ["p1", THRESHOLD],
  ["p2", CLASSIFIER],
]);
const MANIFEST = {
  manifestVersion: 2,
  modalities: [],
  tasks: [],
  processors: [
    { id: "threshold", trigger: "on-upload", access: "per-job" },
    {
      id: "burden",
      trigger: "on-upload",
      access: "per-job",
      inputs: [{ input: "segmentation", task: "teeth" }],
    },
  ],
} as never;

const runs: { processor: string; target: string; trigger: string | undefined }[] = [];
let ready: { kind: string; id: string }[] = [];
/** Derived series not chained yet, and those the pass recorded as chained. */
let pending: string[] = [];
const chained: string[] = [];
let refusal: (target: string) => unknown = () => undefined;

vi.mock("./api.ts", () => ({
  processorsQuery: (projectId: string) => ({
    queryKey: ["projects", projectId, "processors"],
    queryFn: async () => PROCESSORS,
  }),
  verifiedDescriptor: async (_client: unknown, _project: string, p: { id: string }) =>
    DESCRIPTORS.get(p.id),
  runJob: async (
    _client: unknown,
    _project: string,
    p: { processor: string },
    targets: { id: string }[],
    _parameters: unknown,
    _scope: unknown,
    trigger?: string,
  ) => {
    const target = targets[0]?.id ?? "";
    const error = refusal(target);
    if (error) throw error;
    runs.push({ processor: p.processor, target, trigger });
    return {};
  },
}));
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  const GET = async (path: string) => {
    if (path.endsWith("/series")) {
      const items = pending.map((id) => ({ id }));
      return { data: { items, next: null }, response: new Response(null, { status: 200 }) };
    }
    if (!path.endsWith("/ready")) throw new Error(`unexpected request: ${path}`);
    return { data: { items: ready, next: null }, response: new Response(null, { status: 200 }) };
  };
  const POST = async (_path: string, { params }: { params: { path: { series_id: string } } }) => {
    chained.push(params.path.series_id);
    return { data: {}, response: new Response(null, { status: 200 }) };
  };
  return { ...actual, api: { GET, POST } };
});

const { chainDerivedSeries, startReadyJobs, startUploadJobs } = await import("./trigger.ts");
const { ApiError } = await import("../api/client.ts");
const { MissingAnnotation } = await import("./inputs.ts");

const project = {
  id: "project",
  membership: { permissions: ["jobs.run"] },
} as unknown as Project;

beforeEach(() => {
  runs.length = 0;
  ready = [];
  pending = [];
  chained.length = 0;
  refusal = () => undefined;
});

describe("a processor added once per task", () => {
  // Two entries of one plugin; the step writes the first one's task.
  const manifest = {
    manifestVersion: 2,
    modalities: [],
    tasks: [{ id: "report", level: "series", modality: "ct" }],
    processors: [
      {
        id: "threshold",
        trigger: "on-upload",
        access: "per-job",
        outputs: [{ output: "mask", task: "report" }],
      },
    ],
  } as never;

  it("starts on upload only on the series of that task", async () => {
    const at = { patientId: "a", studyId: "s", plugin: "ygg.volume@1" };
    const uploaded = [
      { ...at, seriesId: "x1", modality: "ct" },
      { ...at, seriesId: "x2", modality: "mri" },
    ];
    await startUploadJobs(new QueryClient(), project, manifest, uploaded);
    expect(runs.map((run) => run.target)).toEqual(["x1"]);
  });

  it("starts only on the derived series of that task", async () => {
    const derived = (id: string, modality: string) =>
      [
        id,
        { id, modality, plugin: "ygg.volume@1", meta: { derivedFrom: { series: "o" } } },
      ] as const;
    const index = { series: new Map([derived("d1", "ct"), derived("d2", "mri")]) } as never;
    pending = ["d1", "d2"];
    await chainDerivedSeries(new QueryClient(), project, manifest, index);
    expect(runs.map((run) => run.target)).toEqual(["d1"]);
    // The other one has nothing to wait for either.
    expect(chained).toEqual(["d1", "d2"]);
  });
});

describe("stacked processors", () => {
  it("wait on upload instead of failing for want of their inputs", async () => {
    const uploaded = [{ patientId: "a", studyId: "s", seriesId: "x1", plugin: "ygg.volume@1" }];
    const report = await startUploadJobs(new QueryClient(), project, MANIFEST, uploaded);
    expect(runs).toEqual([{ processor: "threshold", target: "x1", trigger: "on-upload" }]);
    expect(report.failed.size).toBe(0);
    expect([...(report.waiting ?? [])]).toEqual([
      ["Burden", [{ type: "ygg.segmentation.labelmap@1", task: "teeth", statuses: ["submitted"] }]],
    ]);
  });

  it("start on new data when every annotation they read is optional", async () => {
    const [input] = CLASSIFIER.inputs.annotations ?? [];
    DESCRIPTORS.set("p2", {
      ...CLASSIFIER,
      inputs: { ...CLASSIFIER.inputs, annotations: [{ ...input, optional: true }] },
    } as ProcessorDescriptor);
    try {
      const uploaded = [{ patientId: "a", studyId: "s", seriesId: "x1", plugin: "ygg.volume@1" }];
      const report = await startUploadJobs(new QueryClient(), project, MANIFEST, uploaded);
      expect(runs.map((run) => run.processor)).toEqual(["threshold", "burden"]);
      expect(report.waiting?.size).toBe(0);
      // The ready pass leaves it alone, whatever the server lists.
      ready = [{ kind: "series", id: "x2" }];
      runs.length = 0;
      await startReadyJobs(new QueryClient(), project, MANIFEST);
      expect(runs).toEqual([]);
    } finally {
      DESCRIPTORS.set("p2", CLASSIFIER);
    }
  });

  it("start once on each target the server lists as ready", async () => {
    ready = [
      { kind: "series", id: "x1" },
      { kind: "series", id: "x2" },
      { kind: "series", id: "x3" },
    ];
    const exists = new ApiError(new Response(null, { status: 409 }), {
      type: "urn:ygg:problem:job-exists",
      title: "Job exists",
      status: 409,
    });
    refusal = (target) =>
      target === "x2"
        ? exists
        : target === "x3"
          ? new MissingAnnotation("ygg.segmentation.labelmap@1", "teeth")
          : undefined;
    const report = await startReadyJobs(new QueryClient(), project, MANIFEST);
    // Only the stacked processor, with the automatic trigger; another tab's job and inputs that
    // do not verify yet are no failure.
    expect(runs).toEqual([{ processor: "burden", target: "x1", trigger: "on-upload" }]);
    expect([...report.started]).toEqual([["Burden", 1]]);
    expect(report.failed.size).toBe(0);

    const reader = { ...project, membership: { permissions: [] } } as unknown as Project;
    runs.length = 0;
    await startReadyJobs(new QueryClient(), reader, MANIFEST);
    expect(runs).toEqual([]);
  });
});
