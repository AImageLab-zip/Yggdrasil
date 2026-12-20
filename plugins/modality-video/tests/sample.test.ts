import { createHash } from "node:crypto";
import { bufferSource, webmTrack } from "@yggdrasil/deid/video";
import { createIngest } from "@yggdrasil/ingest";
import type { ManifestModality } from "@yggdrasil/specs";
import { expect, test } from "vitest";
import { video } from "../src/index.ts";
import { VIDEO_INGEST } from "../src/ingest.ts";
import { SAMPLE_VIDEO, sampleWebm } from "../src/sample.ts";

const entry: ManifestModality = {
  id: "laparoscopy",
  plugin: "ygg.video@1",
  formats: ["mp4", "webm"],
  deid: { profile: "strip-metadata" },
};

test("the wizard preview's sample is the WebM ingest records, with what its asset says", async () => {
  const [series] = video.previewSamples?.([]) ?? [];
  const [asset] = series?.assets ?? [];
  if (!series || !asset) throw new Error("no sample");
  expect([series.key, asset.key]).toEqual(["video", "video"]);
  const bytes = asset.bytes();
  // What the upload would write for this file.
  const pipeline = createIngest(VIDEO_INGEST);
  await pipeline.open([new File([bytes], "sample.webm")], ["sample/sample.webm"]);
  const { series: scanned, rejected } = await pipeline.scan([entry]);
  expect(rejected).toEqual([]);
  const [found] = scanned;
  if (!found) throw new Error("not scanned");
  const prepared = await pipeline.prepare(found, 0, {
    entry,
    uidKey: new Uint8Array(32),
    dateShiftDays: 0,
    pseudonym: "SAMPLE",
  });
  expect(prepared.meta.video).toEqual(asset.meta.video);
  expect(asset.meta).toMatchObject({ format: "webm", mediaType: "video/webm" });
});

test("its scenes start on key frames, so a phase's first frame shows at once", async () => {
  const track = await webmTrack(bufferSource(sampleWebm()));
  expect(track.samples).toHaveLength(SAMPLE_VIDEO.frames);
  expect(track.samples.filter((sample) => sample.key).map((sample) => sample.frame)).toEqual([
    0, 30, 60, 90,
  ]);
});

test("its bytes are the same on every call", () => {
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  expect(hash(sampleWebm())).toBe(hash(sampleWebm()));
  expect(sampleWebm().length).toBeLessThan(64 * 1024);
});
