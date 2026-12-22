import { readFileSync } from "node:fs";
import { createIngest } from "@yggdrasil/ingest";
import type { ManifestModality } from "@yggdrasil/specs";
import { afterEach, expect, test, vi } from "vitest";
import { ultrasound } from "../src/index.ts";
import { ULTRASOUND_INGEST } from "../src/ingest.ts";
import { SAMPLE_ULTRASOUND } from "../src/sample.ts";

const entry: ManifestModality = {
  id: "abdomen",
  plugin: "ygg.ultrasound@1",
  formats: ["dicom", "mp4", "webm"],
  deid: { profile: "ps3.15-basic" },
};

afterEach(() => vi.unstubAllGlobals());

test("the wizard preview's sample is the cine loop ingest records, with what its asset says", async () => {
  const fetched = vi.fn(async (url: URL) => new Response(readFileSync(url)));
  vi.stubGlobal("fetch", fetched);
  const [series] = ultrasound.previewSamples?.([]) ?? [];
  const [asset] = series?.assets ?? [];
  if (!series || !asset) throw new Error("no sample");
  expect([series.key, asset.key, series.credit?.licence]).toEqual(["cine", "cine", "CC BY 4.0"]);
  expect(fetched).not.toHaveBeenCalled();
  const bytes = await asset.bytes();
  expect(fetched).toHaveBeenCalledWith(SAMPLE_ULTRASOUND.file);
  expect(bytes.length).toBeLessThan(512 * 1024);
  // What the upload would write for this file.
  const pipeline = createIngest(ULTRASOUND_INGEST);
  await pipeline.open([new File([bytes], "sample.webm")], ["sample/sample.webm"]);
  const { series: scanned, rejected } = await pipeline.scan([entry]);
  expect(rejected).toEqual([]);
  const [found] = scanned;
  if (!found) throw new Error("not scanned");
  expect(found.riskFlags).toContain("ultrasound");
  const prepared = await pipeline.prepare(found, 0, {
    entry,
    uidKey: new Uint8Array(32),
    dateShiftDays: 0,
    pseudonym: "SAMPLE",
  });
  expect(prepared.meta).toEqual(asset.meta);
});
