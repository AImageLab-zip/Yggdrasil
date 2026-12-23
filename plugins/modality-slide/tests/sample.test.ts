import { readFileSync } from "node:fs";
import { readSlide, tileIndex } from "@yggdrasil/deid/slide";
import { bufferSource } from "@yggdrasil/deid/video";
import { createIngest } from "@yggdrasil/ingest";
import type { ManifestModality } from "@yggdrasil/specs";
import { afterEach, expect, test, vi } from "vitest";
import { slide } from "../src/index.ts";
import { SLIDE_INGEST } from "../src/ingest.ts";
import { SAMPLE_SLIDE } from "../src/sample.ts";

const entry: ManifestModality = {
  id: "slides",
  plugin: "ygg.slide@1",
  formats: ["tiff"],
  deid: { profile: "strip-metadata" },
};

afterEach(() => vi.unstubAllGlobals());

const file = () => new Uint8Array(readFileSync(SAMPLE_SLIDE.file));

test("the wizard preview's sample is the pyramid ingest records, credited, loaded when asked", async () => {
  const fetched = vi.fn(async (url: URL) => new Response(readFileSync(url)));
  vi.stubGlobal("fetch", fetched);
  const [series] = slide.previewSamples?.([]) ?? [];
  const [asset] = series?.assets ?? [];
  if (!series || !asset) throw new Error("no sample");
  expect([series.key, asset.key, series.credit?.licence]).toEqual(["slide", "slide", "CC0 1.0"]);
  expect(fetched).not.toHaveBeenCalled();
  const bytes = await asset.bytes();
  expect(bytes).toEqual(file());
  expect(bytes.length).toBeLessThan(1.5 * 1024 * 1024);
  // What the upload would write for this file.
  const pipeline = createIngest(SLIDE_INGEST);
  await pipeline.open([new File([bytes], "sample.tif")], ["sample/sample.tif"]);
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
  expect(prepared.meta.slide).toEqual(asset.meta.slide);
  expect(asset.meta.slide?.levels).toHaveLength(SAMPLE_SLIDE.levels);
  expect(asset.meta.slide?.mpp).toBeCloseTo(0.499, 6);
  // It reads and de-identifies a whole pyramid: 6 s on a slow machine.
}, 30_000);

test("its tiles are YCbCr JPEGs that hold their own tables, as the viewer decodes them", async () => {
  const read = await readSlide(bufferSource(file()));
  for (const image of read.levels) {
    expect([image.codec, image.photometric, image.samples]).toEqual(["jpeg", 6, 3]);
    const index = await tileIndex(read.tiff, image);
    const data = await read.tiff.reader.get(index.offsets[0] ?? 0, index.counts[0] ?? 0);
    // A whole JPEG: start of image, then end of image last.
    expect([data[0], data[1]]).toEqual([0xff, 0xd8]);
    expect([data[data.length - 2], data[data.length - 1]]).toEqual([0xff, 0xd9]);
  }
});
