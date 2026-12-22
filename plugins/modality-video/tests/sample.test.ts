import { readFileSync } from "node:fs";
import { bufferSource, webmTrack } from "@yggdrasil/deid/video";
import { createIngest } from "@yggdrasil/ingest";
import type { ManifestModality } from "@yggdrasil/specs";
import { afterEach, expect, test, vi } from "vitest";
import { video } from "../src/index.ts";
import { VIDEO_INGEST } from "../src/ingest.ts";
import { SAMPLE_VIDEO } from "../src/sample.ts";

const entry: ManifestModality = {
  id: "laparoscopy",
  plugin: "ygg.video@1",
  formats: ["mp4", "webm"],
  deid: { profile: "strip-metadata" },
};

afterEach(() => vi.unstubAllGlobals());

const file = () => new Uint8Array(readFileSync(SAMPLE_VIDEO.file));

test("the wizard preview's sample is the WebM ingest records, with what its asset says", async () => {
  const fetched = vi.fn(async (url: URL) => new Response(readFileSync(url)));
  vi.stubGlobal("fetch", fetched);
  const [series] = video.previewSamples?.([]) ?? [];
  const [asset] = series?.assets ?? [];
  if (!series || !asset) throw new Error("no sample");
  expect([series.key, asset.key, series.credit?.licence]).toEqual(["video", "video", "CC BY 4.0"]);
  expect(fetched).not.toHaveBeenCalled();
  const bytes = await asset.bytes();
  expect(bytes).toEqual(file());
  expect(bytes.length).toBeLessThan(1024 * 1024);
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
  expect(prepared.meta).toEqual(asset.meta);
});

test("a key frame every 3 seconds, so a phase's first frame shows soon", async () => {
  const track = await webmTrack(bufferSource(file()));
  expect(track.samples).toHaveLength(SAMPLE_VIDEO.frames);
  expect(track.samples.filter((sample) => sample.key).map((sample) => sample.frame)).toEqual([
    0, 45, 90, 135,
  ]);
});
