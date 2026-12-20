import { createHash } from "node:crypto";
import { readPart10 } from "@yggdrasil/deid";
import { createIngest } from "@yggdrasil/ingest";
import type { ManifestModality } from "@yggdrasil/specs";
import { expect, test } from "vitest";
import { ultrasound } from "../src/index.ts";
import { ULTRASOUND_INGEST } from "../src/ingest.ts";
import {
  rleFrame,
  SAMPLE_NODULE,
  SAMPLE_ULTRASOUND,
  sampleDicom,
  sampleFrames,
} from "../src/sample.ts";

const entry: ManifestModality = {
  id: "abdomen",
  plugin: "ygg.ultrasound@1",
  formats: ["dicom", "mp4", "webm"],
  deid: { profile: "ps3.15-basic" },
};

/** Undoes PackBits, as the DICOM image loader's RLE decoder does for one segment. */
function unpack(frame: Uint8Array, length: number): Uint8Array {
  const view = new DataView(frame.buffer, frame.byteOffset);
  expect(view.getUint32(0, true)).toBe(1);
  const out = new Uint8Array(length);
  let at = view.getUint32(4, true);
  let o = 0;
  while (o < length) {
    const n = frame[at++] ?? 0;
    if (n < 128) {
      out.set(frame.subarray(at, at + n + 1), o);
      at += n + 1;
      o += n + 1;
    } else if (n > 128) {
      out.fill(frame[at++] ?? 0, o, o + 257 - n);
      o += 257 - n;
    }
  }
  return out;
}

test("the wizard preview's sample is the cine loop ingest records, with what its asset says", async () => {
  const [series] = ultrasound.previewSamples?.([]) ?? [];
  const [asset] = series?.assets ?? [];
  if (!series || !asset) throw new Error("no sample");
  expect([series.key, asset.key]).toEqual(["cine", "cine"]);
  const bytes = asset.bytes();
  // What the upload would write for this file.
  const pipeline = createIngest(ULTRASOUND_INGEST);
  await pipeline.open([new File([bytes], "sample.dcm")], ["sample/sample.dcm"]);
  const { series: scanned, rejected } = await pipeline.scan([entry]);
  expect(rejected).toEqual([]);
  const [found] = scanned;
  if (!found) throw new Error("not scanned");
  expect(found.riskFlags).toEqual(["ultrasound"]);
  const prepared = await pipeline.prepare(found, 0, {
    entry,
    uidKey: new Uint8Array(32),
    dateShiftDays: 0,
    pseudonym: "SAMPLE",
  });
  const { sopInstanceUid: _, ...recorded } = prepared.meta.dicom ?? {};
  expect(recorded).toEqual(asset.meta.dicom);
  // Calibrated: a quarter of a millimetre a pixel, so the nodule is 17 × 12 mm.
  const [region] = asset.meta.dicom?.ultrasoundRegions ?? [];
  expect(SAMPLE_NODULE.rx * 2 * (region?.deltaX ?? 0) * 10).toBeCloseTo(17);
});

test("its frames are RLE Lossless that decodes to the drawn pixels", () => {
  const { width, height, frames } = SAMPLE_ULTRASOUND;
  const dataset = readPart10(sampleDicom());
  expect(dataset.meta?.["00020010"]?.Value).toEqual(["1.2.840.10008.1.2.5"]);
  const pixels = sampleFrames();
  for (let f = 0; f < frames; f++) {
    const frame = pixels.subarray(f * width * height, (f + 1) * width * height);
    expect(unpack(rleFrame(frame, width), width * height)).toEqual(frame);
  }
  // The nodule is darker than the tissue beside it; outside the sector is black.
  const mean = (x: number, y: number) => {
    let sum = 0;
    for (let v = y - 8; v < y + 8; v++)
      for (let u = x - 8; u < x + 8; u++) sum += pixels[v * width + u] ?? 0;
    return sum / 256;
  };
  const { x, y, rx } = SAMPLE_NODULE;
  expect(mean(x, y) * 2).toBeLessThan(mean(x - rx - 16, y));
  expect(pixels[(height - 1) * width]).toBe(0);
});

test("its bytes are the same on every call, and small", () => {
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const started = performance.now();
  const bytes = sampleDicom();
  const took = performance.now() - started;
  expect(hash(bytes)).toBe(hash(sampleDicom()));
  expect(bytes.length).toBeLessThan(300 * 1024);
  console.info(`ultrasound sample: ${bytes.length} bytes in ${took.toFixed(0)} ms`);
});
