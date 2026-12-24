// @vitest-environment node
import { readFileSync } from "node:fs";
import type { Manifest, ProcessorDescriptor } from "@yggdrasil/specs";
import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import type { OpenedAnnotation } from "../annotate/api.ts";
import { ProjectIndex, type SeriesEntry } from "../data/projectIndex.ts";
import { locate } from "../workspace/worklist.ts";
import type { Processor } from "./api.ts";
import {
  entryIdOf,
  entryProblems,
  inputTasks,
  isProblem,
  newEntry,
  outputModalities,
  parseDescriptor,
  parsePublicKeys,
  seriesTaken,
  sha256,
} from "./descriptor.ts";
import { invalidDescriptorText } from "./descriptorText.ts";
import { keptFor } from "./keptDescriptors.ts";
import { proposerName } from "./names.tsx";
import { initialValues, parameterForm, parameterProblems, parseStrings } from "./parameters.ts";
import { targetOf } from "./RunDialog.tsx";
import { inputText, waitingText } from "./stacking.tsx";
import { targetParts } from "./targets.ts";
import { onUploadProcessors, uploadTargets, waitingFor } from "./trigger.ts";

const THRESHOLD = new URL(
  "../../../../sdk/python-processor/examples/threshold/descriptor.json",
  import.meta.url,
);
const CLASSIFIER = new URL(
  "../../../../sdk/python-processor/examples/classify-from-segmentation/descriptor.json",
  import.meta.url,
);
const TOTALSEG = new URL(
  "../../../../sdk/python-processor/examples/totalsegmentator/descriptor.json",
  import.meta.url,
);

const AGENT_READER = new URL(
  "../../../../processors/agent-reader/descriptor.json",
  import.meta.url,
);

const bytes = (url: URL) => new Uint8Array(readFileSync(url));

async function descriptor(url: URL): Promise<ProcessorDescriptor> {
  const parsed = await parseDescriptor(bytes(url));
  if (isProblem(parsed)) throw new Error(parsed.code);
  return parsed.descriptor;
}

describe("descriptors", () => {
  it("keeps the exact bytes and their hash, and refuses what is not a descriptor", async () => {
    const file = bytes(THRESHOLD);
    const parsed = await parseDescriptor(file);
    if (isProblem(parsed)) throw new Error(parsed.code);
    expect(parsed.bytes).toEqual(file);
    expect(parsed.sha256).toEqual(await sha256(file));
    expect(parsed.descriptor.id).toBe("ygg.threshold");

    expect(await parseDescriptor(new TextEncoder().encode("{"))).toEqual({ code: "not-json" });
    const invalid = await parseDescriptor(new TextEncoder().encode('{"id": "x"}'));
    expect(isProblem(invalid) && invalid.code).toBe("invalid");
    // Every problem, in plain words.
    if (!isProblem(invalid) || invalid.code !== "invalid") throw new Error("not refused");
    const intl = createIntl({ locale: "en", messages: {} });
    const text = invalidDescriptorText(intl, invalid.problems);
    expect(text).toMatch(/^This descriptor cannot be used: /);
    expect(text).toContain("inputs is missing");
    expect(invalid.problems.filter((p) => p.kind === "missing").length).toBeGreaterThan(1);
  });

  it("reads the operator's public keys", () => {
    const key = (n: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(n)));
    expect(parsePublicKeys(JSON.stringify({ x25519: key(1), ed25519: key(2) }))).toEqual({
      x25519: key(1),
      ed25519: key(2),
    });
    expect(parsePublicKeys(JSON.stringify({ x25519: key(1), ed25519: key(1) }))).toEqual({
      code: "keys",
    });
    expect(parsePublicKeys('{"x25519": "short", "ed25519": "short"}')).toEqual({ code: "keys" });
    expect(parsePublicKeys("nope")).toEqual({ code: "not-json" });
    // The keys file `ygg-processor keygen` writes holds the private keys: recognised, refused.
    const keysFile = {
      format: "ygg-processor-keys",
      version: 1,
      x25519: { private: key(3), public: key(1) },
      ed25519: { seed: key(4), public: key(2) },
    };
    expect(parsePublicKeys(JSON.stringify(keysFile))).toEqual({ code: "private-keys" });
  });

  it("makes and checks manifest entries as the server does", async () => {
    const threshold = await descriptor(THRESHOLD);
    expect(entryIdOf(threshold, [])).toBe("threshold");
    expect(entryIdOf(threshold, ["threshold"])).toBe("threshold-2");
    const foreground = { labels: [{ id: "foreground" }] };
    const tasks = [
      { id: "mask", type: "ygg.segmentation.labelmap@1", config: foreground },
      { id: "grade", type: "ygg.classification.single@1" },
    ];
    const entry = newEntry(threshold, "threshold", tasks);
    expect(entry).toEqual({
      id: "threshold",
      trigger: "on-upload",
      access: "per-job",
      outputs: [{ output: "mask", task: "mask" }],
    });
    expect(entryProblems(threshold, entry, tasks)).toEqual([]);
    expect(entryProblems(threshold, undefined, tasks)).toEqual([{ code: "not-in-manifest" }]);
    expect(
      entryProblems(
        threshold,
        { ...entry, access: "full-project", outputs: [{ output: "mask", task: "grade" }] },
        tasks,
      ),
    ).toEqual([
      { code: "access-mismatch" },
      { code: "invalid-binding", output: "mask", task: "grade" },
    ]);
    // Two labelmap tasks: the output is left for the admin to bind.
    const two = [
      ...tasks,
      { id: "organs", type: "ygg.segmentation.labelmap@1", config: foreground },
    ];
    expect(newEntry(threshold, "t", two).outputs).toBeUndefined();
    // A task without the labels the output writes does not fit it, and binding it is refused
    // (registration.py): the processor's results would be.
    const unlabeled = [...tasks, { id: "organs", type: "ygg.segmentation.labelmap@1" }];
    expect(newEntry(threshold, "t", unlabeled).outputs).toEqual([{ output: "mask", task: "mask" }]);
    expect(
      entryProblems(
        threshold,
        { ...entry, outputs: [{ output: "mask", task: "organs" }] },
        unlabeled,
      ),
    ).toEqual([{ code: "missing-labels", output: "mask", task: "organs", labels: ["foreground"] }]);
  });

  it("binds a stacked processor's inputs to tasks, as the server checks them (1.34.0)", async () => {
    const classifier = await descriptor(CLASSIFIER);
    const tasks = [
      { id: "teeth", type: "ygg.segmentation.labelmap@1" },
      { id: "caries", type: "ygg.classification.single@1" },
    ];
    const entry = newEntry(classifier, "burden", tasks);
    expect(entry).toEqual({
      id: "burden",
      trigger: "on-upload",
      access: "per-job",
      inputs: [{ input: "segmentation", task: "teeth" }],
      outputs: [{ output: "burden", task: "caries" }],
    });
    expect(entryProblems(classifier, entry, tasks)).toEqual([]);
    expect(inputTasks(classifier, entry)).toEqual(["teeth"]);
    expect(inputTasks(classifier, { ...entry, inputs: undefined })).toEqual([undefined]);
    expect(waitingFor(classifier, entry)).toEqual([
      { type: "ygg.segmentation.labelmap@1", task: "teeth", statuses: ["submitted"] },
    ]);
    for (const inputs of [
      [{ input: "nope", task: "teeth" }],
      [{ input: "segmentation", task: "caries" }],
      [
        { input: "segmentation", task: "teeth" },
        { input: "segmentation", task: "teeth" },
      ],
    ] as const) {
      const problems = entryProblems(classifier, { ...entry, inputs: [...inputs] }, tasks);
      expect(problems.map((p) => p.code)).toContain("invalid-input-binding");
    }
    // Two labelmap tasks: the input is left for the admin to bind (any task of its type).
    const two = [...tasks, { id: "organs", type: "ygg.segmentation.labelmap@1" }];
    expect(newEntry(classifier, "b", two).inputs).toBeUndefined();

    const intl = createIntl({ locale: "en", defaultLocale: "en" });
    const manifest = { tasks: [{ id: "teeth", name: "Tooth segmentation" }] } as never;
    expect(waitingText(intl, manifest, waitingFor(classifier, entry))).toBe(
      "submitted annotations of Tooth segmentation",
    );
    expect(
      inputText(intl, manifest, {
        type: "ygg.segmentation.labelmap@1",
        task: undefined,
        statuses: ["submitted", "proposal"],
      }),
    ).toBe("submitted or proposed annotations of any ygg.segmentation.labelmap@1 task");
  });
});

describe("parameters", () => {
  it("renders the reference processors' schemas as forms with their defaults", async () => {
    const threshold = parameterForm((await descriptor(THRESHOLD)).parameters);
    expect(threshold).toEqual({
      kind: "form",
      fields: [
        { key: "threshold", kind: "number", label: "Threshold", required: false, default: 300 },
      ],
    });
    expect(initialValues(threshold)).toEqual({ threshold: 300 });

    const totalseg = parameterForm((await descriptor(TOTALSEG)).parameters);
    if (totalseg.kind !== "form") throw new Error("a form");
    expect(totalseg.fields.map((f) => [f.key, f.kind])).toEqual([
      ["fast", "boolean"],
      ["device", "enum"],
    ]);
    expect(initialValues(totalseg)).toEqual({ fast: true, device: "gpu" });
    expect(parameterProblems(totalseg, { fast: true, device: "tpu" })).toEqual(
      new Map([["device", "option"]]),
    );
  });

  it("checks types, bounds and required values; other schemas are edited as JSON", () => {
    const form = parameterForm({
      type: "object",
      required: ["level", "name"],
      properties: {
        level: { type: "integer", minimum: 1, exclusiveMaximum: 10 },
        name: { type: "string", maxLength: 3 },
        scale: { type: "number" },
      },
    });
    expect(parameterProblems(form, {})).toEqual(
      new Map([
        ["level", "required"],
        ["name", "required"],
      ]),
    );
    expect(parameterProblems(form, { level: 2.5, name: "abcd", scale: "x" })).toEqual(
      new Map([
        ["level", "integer"],
        ["name", "length"],
        ["scale", "type"],
      ]),
    );
    expect(parameterProblems(form, { level: 10, name: "ab" })).toEqual(
      new Map([["level", "maximum"]]),
    );
    expect(parameterProblems(form, { level: 9, name: "ab", scale: 0.5 }).size).toBe(0);

    const nested = parameterForm({
      type: "object",
      required: ["roi"],
      properties: { roi: { type: "array", items: { type: "number" } } },
    });
    expect(nested).toEqual({ kind: "json", required: ["roi"] });
    expect(parameterProblems(nested, {})).toEqual(new Map([["roi", "required"]]));
    expect(parameterForm(undefined)).toEqual({ kind: "form", fields: [] });
  });

  it("renders the agent reader's schema as a form, its labels a list of strings", async () => {
    const form = parameterForm((await descriptor(AGENT_READER)).parameters);
    if (form.kind !== "form") throw new Error("a form");
    expect(form.fields.find((f) => f.key === "labels")).toEqual({
      key: "labels",
      kind: "strings",
      label: "Labels",
      description: "IDs of the task's labels to annotate; empty for all.",
      required: false,
      default: [],
    });
    expect(initialValues(form)).toMatchObject({ labels: [], model: "opus" });
    expect(parameterProblems(form, { sendViews: true, labels: ["liver", "spleen"] }).size).toBe(0);
    expect(parameterProblems(form, { sendViews: true, labels: "liver" })).toEqual(
      new Map([["labels", "type"]]),
    );
  });

  it("checks lists of strings: options, counts and repeats; other arrays are edited as JSON", () => {
    const form = parameterForm({
      type: "object",
      properties: {
        organs: {
          type: "array",
          items: { type: "string", enum: ["liver", "spleen", "kidney"] },
          minItems: 1,
          maxItems: 2,
          uniqueItems: true,
        },
        tags: { type: "array", items: { type: "string" } },
      },
    });
    if (form.kind !== "form") throw new Error("a form");
    expect(form.fields[0]).toMatchObject({
      kind: "strings",
      itemOptions: ["liver", "spleen", "kidney"],
      minItems: 1,
      maxItems: 2,
      uniqueItems: true,
    });
    expect(form.fields[1]).toMatchObject({ kind: "strings" });
    expect(form.fields[1]?.itemOptions).toBeUndefined();
    const problems = (organs: unknown) => parameterProblems(form, { organs }).get("organs");
    expect(problems(["liver"])).toBeUndefined();
    expect(problems(["lung"])).toBe("option");
    expect(problems([])).toBe("tooFew");
    expect(problems(["liver", "spleen", "kidney"])).toBe("tooMany");
    expect(problems(["liver", "liver"])).toBe("duplicate");
    expect(problems([1])).toBe("type");
    expect(parameterProblems(form, { tags: ["a", "a"] }).size).toBe(0);

    for (const property of [
      { type: "array", items: { type: "string", pattern: "^a" } },
      { type: "array", items: { type: "string", enum: [1, 2] } },
      { type: "array", items: { type: "string" }, contains: { const: "a" } },
      { type: "array", items: { type: "string" }, default: "a" },
      { type: "array" },
    ]) {
      expect(parameterForm({ type: "object", properties: { list: property } }).kind).toBe("json");
    }
  });

  it("reads a list typed with commas", () => {
    expect(parseStrings("")).toEqual([]);
    expect(parseStrings(" liver, spleen ,, ")).toEqual(["liver", "spleen"]);
  });
});

describe("the series a step takes", () => {
  const manifest = (outputs?: unknown) =>
    ({
      tasks: [
        { id: "pano-report", level: "series", modality: "panoramic" },
        { id: "ceph-report", level: "series", modality: "teleradiography" },
        { id: "summary", level: "study" },
      ],
      processors: [{ id: "step", trigger: "manual", access: "per-job", outputs }],
    }) as unknown as Manifest;
  const modalitiesOf = (...outputs: object[]) => {
    const found = outputModalities({ outputs } as never, manifest());
    return found && [...found];
  };
  const PANO = { output: "a", task: "pano-report" };
  const CEPH = { output: "b", task: "ceph-report" };

  it("are of the modality entries of the tasks all its outputs are bound to", () => {
    expect(modalitiesOf(PANO)).toEqual(["panoramic"]);
    expect(modalitiesOf(PANO, CEPH)).toEqual(["panoramic", "teleradiography"]);
    // Nothing bound, a task of no modality, or new series: no restriction.
    expect(modalitiesOf()).toBeUndefined();
    expect(outputModalities(undefined, manifest())).toBeUndefined();
    expect(modalitiesOf(PANO, { output: "b", task: "summary" })).toBeUndefined();
    expect(modalitiesOf(PANO, { output: "b", modality: "panoramic" })).toBeUndefined();
  });

  it("are also of a plugin its descriptor reads", () => {
    const reads = { inputs: { level: "series", modalities: ["ygg.image2d@1"] } } as never;
    const takes = seriesTaken(reads, { outputs: [PANO] } as never, manifest());
    expect(takes({ plugin: "ygg.image2d@1", modality: "panoramic" })).toBe(true);
    expect(takes({ plugin: "ygg.image2d@1", modality: "teleradiography" })).toBe(false);
    expect(takes({ plugin: "ygg.volume@1", modality: "panoramic" })).toBe(false);
    // An upload kept by an earlier version of the app does not say its entry.
    expect(takes({ plugin: "ygg.image2d@1" })).toBe(true);
  });

  it("decide the item a manual run is offered on", () => {
    const base = { siteId: "s", createdAt: "", updatedAt: "", revision: 1 };
    const built = new ProjectIndex();
    built.patients.set("p", {
      ...base,
      id: "p",
      completion: {},
      meta: { kind: "patient", pseudonym: "PAT-1" },
    });
    for (const [study, series, modality] of [
      ["t1", "pano", "panoramic"],
      ["t2", "ceph", "teleradiography"],
    ] as const) {
      built.studies.set(study, {
        ...base,
        id: study,
        patientId: "p",
        ordinal: 0,
        meta: { kind: "study" },
      });
      built.series.set(series, {
        ...base,
        id: series,
        studyId: study,
        modality,
        plugin: "ygg.image2d@1",
      } as SeriesEntry);
    }
    // Read back, so that the index knows each item's children.
    const index = ProjectIndex.deserialize(built.serialize());
    if (!index) throw new Error("no index");
    const target = (level: string, item: string, outputs?: unknown) =>
      targetOf(
        {
          processor: { processor: "step" } as Processor,
          descriptor: { inputs: { level, modalities: ["ygg.image2d@1"] } } as never,
        },
        locate(index, item),
        manifest(outputs),
        index,
      )?.id;
    expect(target("series", "pano", [PANO])).toBe("pano");
    expect(target("series", "ceph", [PANO])).toBeUndefined();
    expect(target("series", "ceph")).toBe("ceph");
    expect(target("study", "pano", [PANO])).toBe("t1");
    expect(target("study", "ceph", [PANO])).toBeUndefined();
    expect(target("study", "ceph")).toBe("t2");
    // The patient has a panoramic, whichever series is open.
    expect(target("patient", "ceph", [PANO])).toBe("p");
  });
});

describe("on-upload trigger", () => {
  it("runs registered on-upload processors on the new series at their level", async () => {
    const threshold = await descriptor(THRESHOLD);
    const processor = (id: string, entry: string, level = threshold.inputs.level) =>
      ({
        id,
        processor: entry,
        status: "active",
        access: "per-job",
        holdsKey: false,
        descriptorDocument: { ...threshold, inputs: { ...threshold.inputs, level } },
      }) as unknown as Processor;
    const manifest = {
      manifestVersion: 2,
      modalities: [],
      tasks: [],
      processors: [
        { id: "threshold", trigger: "on-upload", access: "per-job" },
        { id: "manual", trigger: "manual", access: "per-job" },
      ],
    } as never;
    const onUpload = processor("p1", "threshold");
    expect(
      onUploadProcessors([onUpload, processor("p2", "manual"), processor("p3", "gone")], manifest),
    ).toEqual([onUpload]);

    const uploaded = [
      { patientId: "a", studyId: "s1", seriesId: "x1", plugin: "ygg.volume@1" },
      { patientId: "a", studyId: "s1", seriesId: "x2", plugin: "ygg.volume@1" },
      { patientId: "a", studyId: "s2", seriesId: "x3", plugin: "ygg.image2d@1" },
    ];
    const at = (level: string) =>
      ({ ...threshold, inputs: { ...threshold.inputs, level } }) as ProcessorDescriptor;
    const targets = (of: ProcessorDescriptor) =>
      uploadTargets(of, uploaded, seriesTaken(of, undefined, undefined));
    expect(targets(threshold)).toEqual([
      { kind: "series", id: "x1" },
      { kind: "series", id: "x2" },
    ]);
    expect(targets(at("study"))).toEqual([{ kind: "study", id: "s1" }]);
    expect(targets(at("patient"))).toEqual([{ kind: "patient", id: "a" }]);
  });
});

describe("job targets and proposal names", () => {
  const base = { siteId: "s", createdAt: "", updatedAt: "", revision: 1 };

  it("names a target by pseudonym, study and series from the index", () => {
    const index = new ProjectIndex();
    index.patients.set("p", {
      ...base,
      id: "p",
      completion: {},
      meta: { kind: "patient", pseudonym: "PAT-1" },
    });
    index.studies.set("t", {
      ...base,
      id: "t",
      patientId: "p",
      ordinal: 1,
      meta: { kind: "study" },
    });
    index.studies.set("u", {
      ...base,
      id: "u",
      patientId: "p",
      ordinal: 0,
      meta: { kind: "study", label: "Baseline" },
    });
    index.series.set("s", {
      ...base,
      id: "s",
      studyId: "t",
      modality: "ct",
      plugin: "ygg.volume@1",
      assetCount: 1,
      totalBytes: 1,
      deidReceipt: null,
      meta: { kind: "series" },
    } as SeriesEntry);
    expect(targetParts(index, { kind: "series", id: "s" })).toEqual({
      patient: "PAT-1",
      study: { ordinal: 2 },
      series: "ct",
    });
    expect(targetParts(index, { kind: "study", id: "u" })).toEqual({
      patient: "PAT-1",
      study: "Baseline",
    });
    expect(targetParts(index, { kind: "patient", id: "p" })).toEqual({ patient: "PAT-1" });
    expect(targetParts(index, { kind: "series", id: "gone" })).toBeNull();
  });

  it("offers the kept descriptor of the entry, else one that fits it", async () => {
    const parsed = await parseDescriptor(bytes(THRESHOLD));
    const other = await parseDescriptor(bytes(TOTALSEG));
    if (isProblem(parsed) || isProblem(other)) throw new Error("not a descriptor");
    const kept = [
      { ...other, entry: "totalseg" },
      { ...parsed, entry: "renamed" },
    ];
    const isThreshold = (d: { descriptor: ProcessorDescriptor }) =>
      d.descriptor.id === "ygg.threshold";
    expect(keptFor(kept, "totalseg", () => true)?.entry).toBe("totalseg");
    expect(keptFor(kept, "threshold", isThreshold)?.entry).toBe("renamed");
    expect(keptFor(kept, "threshold", () => false)).toBeUndefined();
  });

  it("names a proposal after the verified descriptor of the registration that signed it", () => {
    const intl = createIntl({ locale: "en", messages: {} });
    const row = {
      provenance: { actor: { kind: "processor", id: "threshold", version: "1.0.0" } },
    } as unknown as OpenedAnnotation["row"];
    const verified = new Map([["reg", { name: "Threshold segmentation" } as ProcessorDescriptor]]);
    expect(proposerName(intl, verified, { row, signer: "reg" })).toBe(
      "Threshold segmentation 1.0.0",
    );
    // Not signed by a registration whose descriptor verified: the provenance names it.
    expect(proposerName(intl, verified, { row, signer: "other" })).toBe(
      "Processor threshold 1.0.0",
    );
    expect(proposerName(intl, verified, { row })).toBe("Processor threshold 1.0.0");
    // A registration the verified log removed is marked (YGG1 §6.2, R1-L2).
    expect(proposerName(intl, verified, { row, signer: "reg" }, new Set(["reg"]))).toMatch(
      /\(removed processor\)$/,
    );
  });
});

describe("run again", () => {
  it("starts from the job's parameters", async () => {
    const { parametersOf } = await import("./RunDialog.tsx");
    expect(parametersOf('{"threshold": 3}')).toEqual({ threshold: 3 });
    expect(parametersOf("")).toBeUndefined();
    expect(parametersOf("[1]")).toBeUndefined();
    expect(parametersOf("{")).toBeUndefined();
  });
});

describe("pipeline zoom", () => {
  it("fits the graph's width, never above 1, and steps", async () => {
    const { fitScale, stepZoom } = await import("./PipelineView.tsx");
    expect(fitScale(800, 1200)).toBe(1);
    expect(fitScale(1600, 1200)).toBe(0.75);
    expect(fitScale(10_000, 1200)).toBe(0.4);
    expect(stepZoom(0.75, 1)).toBe(0.8);
    expect(stepZoom(0.75, -1)).toBe(0.67);
    expect(stepZoom(1.5, 1)).toBe(1.5);
    expect(stepZoom(0.4, -1)).toBe(0.4);
  });
});

describe("parameter labels", () => {
  it("are words when the schema has no title", async () => {
    const { keyLabel } = await import("./parameters.ts");
    expect(keyLabel("threshold")).toBe("Threshold");
    expect(keyLabel("min_size")).toBe("Min size");
    expect(keyLabel("maxIterations")).toBe("Max iterations");
  });
});
