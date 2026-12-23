// @vitest-environment node
import { readFileSync } from "node:fs";
import type { PipelineStep, ProcessorDescriptor } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import type { OfferedProcessor } from "./catalog.ts";
import { isProblem, parseDescriptor } from "./descriptor.ts";
import { dictationOffer, dictationPlan } from "./dictationSetup.ts";

// Which free-text tasks get dictation, and with what: the project's own transcriber when it has
// one, else the installation's. Nothing is added when there is nothing to dictate.

const WHISPER = new URL("../../../../processors/whisper-captions/descriptor.json", import.meta.url);
const THRESHOLD = new URL(
  "../../../../sdk/python-processor/examples/threshold/descriptor.json",
  import.meta.url,
);
const KEYS = { x25519: btoa("x".repeat(32)), ed25519: btoa("e".repeat(32)) };

async function offer(
  file: URL,
  fields: Partial<OfferedProcessor> = { dictation: true },
): Promise<OfferedProcessor> {
  const parsed = await parseDescriptor(new Uint8Array(readFileSync(file)));
  if (isProblem(parsed)) throw new Error("not a descriptor");
  const id = "0192f0c4-0001-7a51-9b3e-5c2a1f0e0001";
  return { id, parsed, image: null, note: null, publicKeys: KEYS, ...fields };
}

const text = (id: string, more: object = { level: "series", modality: "ct" }) => ({
  id,
  type: "ygg.value.text@1",
  ...more,
});
const MASK = { id: "mask", type: "ygg.segmentation.labelmap@1", level: "series", modality: "ct" };
const CT = { id: "ct", plugin: "ygg.volume@1" };
const manifest = (...tasks: { id: string; type: string }[]) => ({ modalities: [CT], tasks });
const NONE = new Map<string, ProcessorDescriptor>();

describe("the installation's dictation processor", () => {
  it("is the marked entry, only when it transcribes and the installation runs it", async () => {
    const whisper = await offer(WHISPER);
    expect(dictationOffer([await offer(WHISPER, {}), whisper])).toBe(whisper);
    expect(dictationOffer([await offer(WHISPER, { dictation: true, publicKeys: null })])).toBe(
      undefined,
    );
    // The server's mark alone is not enough: its own descriptor must say it transcribes.
    expect(dictationOffer([await offer(THRESHOLD)])).toBeUndefined();
    expect(dictationOffer(undefined)).toBeUndefined();
  });
});

describe("adding dictation", () => {
  it("binds one new step to every free-text task of whole items", async () => {
    const whisper = await offer(WHISPER);
    const plan = dictationPlan(
      manifest(
        text("report"),
        MASK,
        text("impression", { level: "study" }),
        text("lesion-note", { level: "region", regionOf: "mask" }),
      ),
      [],
      NONE,
      whisper,
    );
    expect(plan?.tasks).toEqual(["report", "impression"]);
    expect(plan?.steps).toEqual([
      {
        id: "whisper-captions",
        name: whisper.parsed.descriptor.name,
        catalogEntry: whisper.id,
        trigger: "interactive",
        access: "per-job",
        outputs: [
          { output: "caption", task: "report" },
          { output: "caption", task: "impression" },
        ],
      },
    ]);
    expect(plan?.register?.offer).toBe(whisper);
  });

  it("does nothing without a free-text task, an offer, or data the processor is for", async () => {
    const whisper = await offer(WHISPER);
    expect(dictationPlan(manifest(MASK), [], NONE, whisper)).toBeNull();
    expect(dictationPlan(manifest(text("report")), [], NONE, undefined)).toBeNull();
    const other = { modalities: [{ id: "ct", plugin: "org.example.other@1" }] };
    const tasks = [text("report"), text("impression", { level: "study" })];
    expect(dictationPlan({ ...other, tasks }, [], NONE, whisper)).toBeNull();
    expect(dictationPlan(undefined, [], NONE, whisper)).toBeNull();
  });

  it("keeps the project's own transcriber, which takes the tasks it lacks", async () => {
    const whisper = await offer(WHISPER);
    const mine: PipelineStep = {
      id: "captions",
      trigger: "interactive",
      access: "per-job",
      outputs: [{ output: "caption", task: "report" }],
    };
    const other: PipelineStep = { id: "threshold", trigger: "manual", access: "per-job" };
    const active = new Map([["captions", whisper.parsed.descriptor]]);
    expect(dictationPlan(manifest(text("report")), [mine, other], active, whisper)).toBeNull();
    // Whether or not the installation has one of its own.
    for (const offered of [whisper, undefined]) {
      const plan = dictationPlan(
        manifest(text("report"), text("impression")),
        [mine, other],
        active,
        offered,
      );
      expect(plan?.register).toBeUndefined();
      expect(plan?.tasks).toEqual(["impression"]);
      expect(plan?.steps).toEqual([
        {
          ...mine,
          outputs: [
            { output: "caption", task: "report" },
            { output: "caption", task: "impression" },
          ],
        },
        other,
      ]);
    }
  });

  it("finishes an attempt whose processor was not registered", async () => {
    const whisper = await offer(WHISPER);
    const first = dictationPlan(manifest(text("report")), [], NONE, whisper);
    const again = dictationPlan(manifest(text("report")), first?.steps ?? [], NONE, whisper);
    expect(again?.steps).toEqual(first?.steps);
    expect(again?.register?.step.id).toBe("whisper-captions");
  });
});
