import type { Manifest, ProcessorDescriptor } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import type { Processor } from "./api.ts";
import {
  buildPipeline,
  type CheckStatus,
  countJobs,
  neighbourhood,
  nodeId,
  type PipelineInput,
  processorState,
  sideways,
} from "./pipeline.ts";

const descriptor = (over: Partial<ProcessorDescriptor>): ProcessorDescriptor =>
  ({
    id: "ygg.x",
    version: "1.0.0",
    name: "X",
    inputs: { level: "series", modalities: ["ygg.volume@1"] },
    outputs: [{ id: "mask", type: "ygg.segmentation.labelmap@1" }],
    triggers: ["manual", "on-upload"],
    access: "per-job",
    ...over,
  }) as ProcessorDescriptor;

const SEGMENTER = descriptor({ name: "Segmenter" });
const CLASSIFIER = descriptor({
  name: "Classifier",
  inputs: {
    level: "series",
    modalities: ["ygg.volume@1"],
    annotations: [{ id: "segmentation", type: "ygg.segmentation.labelmap@1" }],
  },
  outputs: [{ id: "grade", type: "ygg.classification.single@1" }],
});
const PROJECTOR = descriptor({
  name: "Projector",
  outputs: [{ id: "projection", kind: "series", modality: "ygg.image2d@1" }],
  triggers: ["manual"],
});
const TOOL = descriptor({
  name: "Tool",
  triggers: ["interactive"],
  interaction: { mode: "segment" },
});

const registration = (id: string, entry: string, over: Partial<Processor> = {}): Processor =>
  ({
    id,
    processor: entry,
    status: "active",
    access: "per-job",
    holdsKey: false,
    ...over,
  }) as Processor;

const MANIFEST = {
  modalities: [
    { id: "ct", plugin: "ygg.volume@1", name: "CT" },
    { id: "mr", plugin: "ygg.volume@1", name: "MR" },
    { id: "proj", plugin: "ygg.image2d@1", name: "Projections" },
  ],
  tasks: [
    { id: "teeth", name: "Teeth", type: "ygg.segmentation.labelmap@1", level: "series" },
    { id: "grade", name: "Grade", type: "ygg.classification.single@1", level: "series" },
    { id: "notes", name: "Notes", type: "ygg.value.text@1", level: "series" },
  ],
  processors: [
    {
      id: "seg",
      trigger: "on-upload",
      access: "per-job",
      outputs: [{ output: "mask", task: "teeth" }],
    },
    {
      id: "cls",
      trigger: "on-upload",
      access: "per-job",
      inputs: [{ input: "segmentation", task: "teeth" }],
      outputs: [{ output: "grade", task: "grade" }],
    },
    {
      id: "proj",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "projection", modality: "proj" }],
    },
    {
      id: "tool",
      trigger: "interactive",
      access: "per-job",
      outputs: [{ output: "mask", task: "teeth" }],
    },
  ],
} as unknown as Manifest;

const PROCESSORS = [
  registration("r-seg", "seg"),
  registration("r-cls", "cls"),
  registration("r-proj", "proj"),
  registration("r-tool", "tool"),
];
const VERIFIED = new Map<string, ProcessorDescriptor>([
  ["r-seg", SEGMENTER],
  ["r-cls", CLASSIFIER],
  ["r-proj", PROJECTOR],
  ["r-tool", TOOL],
]);
const CHECKS = new Map<string, CheckStatus>([...VERIFIED.keys()].map((id) => [id, "verified"]));

const input = (over: Partial<PipelineInput> = {}): PipelineInput => ({
  manifest: MANIFEST,
  processors: PROCESSORS,
  verified: VERIFIED,
  checks: CHECKS,
  ...over,
});

const columnOf = (pipeline: ReturnType<typeof buildPipeline>, id: string) =>
  pipeline.nodes.find((n) => n.node.id === id)?.column;
const edge = (pipeline: ReturnType<typeof buildPipeline>, from: string, to: string) =>
  pipeline.edges.find((e) => e.from === from && e.to === to);

describe("buildPipeline", () => {
  it("is empty without processor entries", () => {
    const pipeline = buildPipeline(input({ manifest: { ...MANIFEST, processors: [] } }));
    expect(pipeline.nodes).toEqual([]);
    expect(pipeline.edges).toEqual([]);
    expect(pipeline.columns).toEqual([]);
  });

  it("starts an on-upload processor from each modality its descriptor reads", () => {
    const pipeline = buildPipeline(input());
    expect(edge(pipeline, nodeId.upload("ct"), nodeId.processor("seg"))?.kind).toBe("trigger");
    expect(edge(pipeline, nodeId.upload("mr"), nodeId.processor("seg"))?.kind).toBe("trigger");
    expect(edge(pipeline, nodeId.upload("proj"), nodeId.processor("seg"))).toBeUndefined();
    expect(columnOf(pipeline, nodeId.upload("ct"))).toBe(0);
    expect(columnOf(pipeline, nodeId.processor("seg"))).toBe(1);
  });

  it("draws what a processor writes: tasks, derived series, and a tool's results", () => {
    const pipeline = buildPipeline(input());
    expect(edge(pipeline, nodeId.processor("seg"), nodeId.task("teeth"))?.kind).toBe("writes");
    expect(edge(pipeline, nodeId.processor("proj"), nodeId.series("proj"))?.kind).toBe("writes");
    expect(edge(pipeline, nodeId.processor("tool"), nodeId.task("teeth"))?.kind).toBe("tool");
    expect(edge(pipeline, nodeId.manual, nodeId.processor("proj"))?.kind).toBe("trigger");
    expect(edge(pipeline, nodeId.interactive, nodeId.processor("tool"))?.kind).toBe("trigger");
    expect(columnOf(pipeline, nodeId.task("teeth"))).toBe(2);
    expect(columnOf(pipeline, nodeId.series("proj"))).toBe(2);
  });

  it("chains a stacked processor after the processor that writes what it reads", () => {
    const pipeline = buildPipeline(input());
    const ready = edge(pipeline, nodeId.task("teeth"), nodeId.processor("cls"));
    expect(ready).toMatchObject({ kind: "ready", statuses: ["submitted"] });
    // It waits for its input: no upload edge.
    expect(edge(pipeline, nodeId.upload("ct"), nodeId.processor("cls"))).toBeUndefined();
    expect(columnOf(pipeline, nodeId.processor("cls"))).toBe(3);
    expect(columnOf(pipeline, nodeId.task("grade"))).toBe(4);
    expect(pipeline.columns).toEqual(["when", "processor", "writes", "chained", "writes"]);
  });

  it("starts a processor on upload when what it reads is optional", () => {
    const [read] = CLASSIFIER.inputs.annotations ?? [];
    const optional = {
      ...CLASSIFIER,
      inputs: { ...CLASSIFIER.inputs, annotations: [{ ...read, optional: true }] },
    } as ProcessorDescriptor;
    const pipeline = buildPipeline(input({ verified: new Map(VERIFIED).set("r-cls", optional) }));
    expect(edge(pipeline, nodeId.task("teeth"), nodeId.processor("cls"))?.kind).toBe("reads");
    expect(edge(pipeline, nodeId.upload("ct"), nodeId.processor("cls"))?.kind).toBe("trigger");
  });

  it("draws only the uploads of the modality entry whose task a step writes", () => {
    const manifest = {
      ...MANIFEST,
      modalities: [...MANIFEST.modalities, { id: "mri", plugin: "ygg.volume@1" }],
      tasks: MANIFEST.tasks.map((task) => ({ ...task, modality: "ct" })),
    } as unknown as Manifest;
    const pipeline = buildPipeline(input({ manifest }));
    expect(edge(pipeline, nodeId.upload("ct"), nodeId.processor("seg"))).toBeDefined();
    expect(edge(pipeline, nodeId.upload("mri"), nodeId.processor("seg"))).toBeUndefined();
  });

  it("puts tasks only people write in the first column", () => {
    const manifest = {
      ...MANIFEST,
      processors: [MANIFEST.processors?.[1]],
    } as unknown as Manifest;
    const pipeline = buildPipeline(input({ manifest }));
    const teeth = pipeline.nodes.find((n) => n.node.id === nodeId.task("teeth"));
    expect(teeth).toMatchObject({ column: 0, node: { kind: "task", source: true } });
    expect(columnOf(pipeline, nodeId.processor("cls"))).toBe(1);
  });

  it("reads every task of an unbound input's type", () => {
    const manifest = {
      ...MANIFEST,
      tasks: [
        ...MANIFEST.tasks,
        { id: "caries", name: "Caries", type: "ygg.segmentation.labelmap@1", level: "series" },
      ],
      processors: [{ id: "cls", trigger: "manual", access: "per-job" }],
    } as unknown as Manifest;
    const pipeline = buildPipeline(input({ manifest }));
    expect(edge(pipeline, nodeId.task("teeth"), nodeId.processor("cls"))?.kind).toBe("reads");
    expect(edge(pipeline, nodeId.task("caries"), nodeId.processor("cls"))?.kind).toBe("reads");
  });

  it("shows an unregistered entry from its manifest bindings only", () => {
    const pipeline = buildPipeline(input({ processors: [], verified: new Map() }));
    const seg = pipeline.nodes.find((n) => n.node.id === nodeId.processor("seg"))?.node;
    expect(seg).toMatchObject({
      kind: "processor",
      state: "unregistered",
      registration: undefined,
    });
    // Without a descriptor, which modalities it reads is unknown: any upload.
    expect(edge(pipeline, nodeId.upload(undefined), nodeId.processor("seg"))).toBeDefined();
    expect(edge(pipeline, nodeId.processor("seg"), nodeId.task("teeth"))).toBeDefined();
    // The input binding still chains the classifier.
    expect(edge(pipeline, nodeId.task("teeth"), nodeId.processor("cls"))?.statuses).toEqual([]);
    expect(columnOf(pipeline, nodeId.processor("cls"))).toBe(3);
  });

  it("never reads a descriptor that does not check", () => {
    const pipeline = buildPipeline(
      input({
        verified: new Map([...VERIFIED].filter(([id]) => id !== "r-seg")),
        checks: new Map([...CHECKS, ["r-seg", "mismatch"]]),
      }),
    );
    const seg = pipeline.nodes.find((n) => n.node.id === nodeId.processor("seg"))?.node;
    expect(seg).toMatchObject({ state: "untrusted", registration: "r-seg" });
    expect(edge(pipeline, nodeId.upload("ct"), nodeId.processor("seg"))).toBeUndefined();
    expect(edge(pipeline, nodeId.upload(undefined), nodeId.processor("seg"))).toBeDefined();
  });

  it("survives processors that read each other's tasks", () => {
    const manifest = {
      ...MANIFEST,
      processors: [
        {
          id: "a",
          trigger: "manual",
          access: "per-job",
          inputs: [{ input: "segmentation", task: "grade" }],
          outputs: [{ output: "mask", task: "teeth" }],
        },
        {
          id: "b",
          trigger: "manual",
          access: "per-job",
          inputs: [{ input: "segmentation", task: "teeth" }],
          outputs: [{ output: "grade", task: "grade" }],
        },
      ],
    } as unknown as Manifest;
    const pipeline = buildPipeline(input({ manifest, processors: [], verified: new Map() }));
    expect(pipeline.nodes.length).toBe(5);
    expect(pipeline.edges.length).toBe(6);
  });

  it("lists nodes column by column, each a pitch apart, aligned with their feeders", () => {
    const pipeline = buildPipeline(input());
    const columns = pipeline.nodes.map((n) => n.column);
    expect(columns).toEqual([...columns].sort((a, b) => a - b));
    for (let col = 0; col < pipeline.columns.length; col++) {
      const slots = pipeline.nodes.filter((n) => n.column === col).map((n) => n.slot);
      for (let i = 1; i < slots.length; i++) {
        expect(slots[i] ?? 0).toBeGreaterThanOrEqual((slots[i - 1] ?? 0) + 1);
      }
    }
    // The chained classifier lines up with the task that feeds it.
    const slotOf = (id: string) => pipeline.nodes.find((n) => n.node.id === id)?.slot;
    expect(slotOf(nodeId.processor("cls"))).toBe(slotOf(nodeId.task("teeth")));
    expect(pipeline.slots).toBeGreaterThanOrEqual(4);
  });
});

describe("processorState", () => {
  it("ranks what stops a processor", () => {
    expect(processorState(undefined, undefined)).toBe("unregistered");
    expect(processorState(registration("r", "e", { status: "revoked" }), "verified")).toBe(
      "unregistered",
    );
    expect(processorState(registration("r", "e"), "mismatch")).toBe("untrusted");
    expect(processorState(registration("r", "e"), "unverified")).toBe("untrusted");
    expect(
      processorState(
        registration("r", "e", { access: "full-project", holdsKey: false }),
        "verified",
      ),
    ).toBe("needs-key");
    expect(processorState(registration("r", "e"), undefined)).toBe("checking");
    expect(processorState(registration("r", "e"), "verified")).toBe("ready");
  });

  it("says a registration nothing has reached the server from for five minutes is silent", () => {
    const now = Date.parse("2026-11-20T12:00:00Z");
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const state = (over: Partial<Processor>) =>
      processorState(registration("r", "e", over), "verified", now);
    expect(state({ created: at(60), lastSeenAt: at(1) })).toBe("ready");
    expect(state({ created: at(60), lastSeenAt: at(6) })).toBe("silent");
    // Never seen: a fresh registration gets time to start, an older one is silent.
    expect(state({ created: at(2), lastSeenAt: null })).toBe("ready");
    expect(state({ created: at(6), lastSeenAt: null })).toBe("silent");
    // What stops it outranks silence.
    expect(
      processorState(
        registration("r", "e", { created: at(60), lastSeenAt: null }),
        "mismatch",
        now,
      ),
    ).toBe("untrusted");
  });

  it("shows the active registration over an older revoked one", () => {
    const processors = [
      registration("old", "seg", { status: "revoked" }),
      registration("r-seg", "seg"),
      ...PROCESSORS.slice(1),
    ];
    const pipeline = buildPipeline(input({ processors }));
    const seg = pipeline.nodes.find((n) => n.node.id === nodeId.processor("seg"))?.node;
    expect(seg).toMatchObject({ registration: "r-seg", state: "ready" });
  });

  it("shows an entry whose registrations are all revoked as not registered", () => {
    const processors = [registration("old", "seg", { status: "revoked" }), ...PROCESSORS.slice(1)];
    const pipeline = buildPipeline(input({ processors }));
    const seg = pipeline.nodes.find((n) => n.node.id === nodeId.processor("seg"))?.node;
    expect(seg).toMatchObject({ state: "unregistered" });
  });
});

describe("neighbourhood and countJobs", () => {
  it("finds the edges and nodes around a node", () => {
    const pipeline = buildPipeline(input());
    const around = neighbourhood(pipeline, nodeId.task("teeth"));
    expect([...around.nodes].sort()).toEqual(
      [nodeId.processor("cls"), nodeId.processor("seg"), nodeId.processor("tool")].sort(),
    );
    expect(around.edges.size).toBe(3);
    expect(neighbourhood(pipeline, null).edges.size).toBe(0);
  });

  it("counts open jobs by registration, not failures", () => {
    const counts = countJobs([
      { processor: "a", status: "queued" },
      { processor: "a", status: "claimed" },
      { processor: "a", status: "running" },
      { processor: "a", status: "uploading" },
      { processor: "a", status: "failed" },
      { processor: "a", status: "succeeded" },
      { processor: "b", status: "cancelled" },
    ]);
    expect(counts.get("a")).toEqual({ queued: 2, running: 2 });
    expect(counts.has("b")).toBe(false);
  });
});

describe("sideways", () => {
  it("moves along the edges first, else to the nearest card of the next column", () => {
    const pipeline = buildPipeline(input());
    expect(sideways(pipeline, nodeId.processor("seg"), 1)).toBe(nodeId.task("teeth"));
    expect(sideways(pipeline, nodeId.task("teeth"), 1)).toBe(nodeId.processor("cls"));
    expect(sideways(pipeline, nodeId.processor("cls"), -1)).toBe(nodeId.task("teeth"));
    expect(sideways(pipeline, nodeId.processor("seg"), -1)).toBe(nodeId.upload("ct"));
    expect(sideways(pipeline, nodeId.task("grade"), 1)).toBeUndefined();
    expect(sideways(pipeline, "nowhere", 1)).toBeUndefined();
  });
});
