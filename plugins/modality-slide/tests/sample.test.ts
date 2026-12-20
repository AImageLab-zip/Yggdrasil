import { createHash } from "node:crypto";
import { lzwDecode, undoPredictor } from "@yggdrasil/cornerstone/slide";
import { readSlide, tileIndex } from "@yggdrasil/deid/slide";
import { bufferSource } from "@yggdrasil/deid/video";
import { createIngest } from "@yggdrasil/ingest";
import type { ManifestModality } from "@yggdrasil/specs";
import { expect, test } from "vitest";
import { slide } from "../src/index.ts";
import { SLIDE_INGEST } from "../src/ingest.ts";
import { lzwEncode, SAMPLE_SLIDE, sampleSlide } from "../src/sample.ts";

const entry: ManifestModality = {
  id: "slides",
  plugin: "ygg.slide@1",
  formats: ["tiff"],
  deid: { profile: "strip-metadata" },
};

test("the wizard preview's sample is the pyramid ingest records, with what its asset says", async () => {
  const [series] = slide.previewSamples?.([]) ?? [];
  const [asset] = series?.assets ?? [];
  if (!series || !asset) throw new Error("no sample");
  expect([series.key, asset.key]).toEqual(["slide", "slide"]);
  const bytes = asset.bytes();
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
  expect(asset.meta.slide?.mpp).toBe(1);
});

test("its tiles decode as the slide viewer decodes them: glass at the corner, tissue inside", async () => {
  const read = await readSlide(bufferSource(sampleSlide()));
  const pixelAt = async (level: number, x: number, y: number) => {
    const image = read.levels[level];
    if (!image) throw new Error(`no level ${level}`);
    expect([image.codec, image.predictor, image.samples]).toEqual(["lzw", true, 3]);
    const index = await tileIndex(read.tiff, image);
    const { tile } = SAMPLE_SLIDE;
    const at = Math.floor(y / tile) * index.columns + Math.floor(x / tile);
    const offset = index.offsets[at] ?? 0;
    const data = await read.tiff.reader.get(offset, index.counts[at] ?? 0);
    const raw = lzwDecode(data, tile * tile * 3);
    undoPredictor(raw, tile, tile, 3);
    const p = ((y % tile) * tile + (x % tile)) * 3;
    return [raw[p], raw[p + 1], raw[p + 2]];
  };
  expect(await pixelAt(0, 2, 2)).toEqual([244, 241, 245]);
  // The middle of the coarsest level is tissue: pink or purple, not glass.
  const [r, g] = (await pixelAt(2, 192, 128)) as [number, number, number];
  expect(r - g).toBeGreaterThan(30);
});

test("LZW round-trips through the viewer's decoder, table resets included", () => {
  const data = new Uint8Array(200_000);
  let state = 7;
  for (let i = 0; i < data.length; i++) {
    state = (state * 1103515245 + 12345) >>> 0;
    data[i] = i % 3 === 0 ? (state >>> 24) & 0x0f : i & 0xff;
  }
  expect(lzwDecode(lzwEncode(data), data.length)).toEqual(data);
  expect(lzwDecode(lzwEncode(new Uint8Array(70_000)), 70_000)).toEqual(new Uint8Array(70_000));
});

test("its bytes are the same on every call, and small", () => {
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const started = performance.now();
  const bytes = sampleSlide();
  const took = performance.now() - started;
  expect(hash(bytes)).toBe(hash(sampleSlide()));
  expect(bytes.length).toBeLessThan(300 * 1024);
  console.info(`slide sample: ${bytes.length} bytes in ${took.toFixed(0)} ms`);
});
