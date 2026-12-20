import { readFileSync } from "node:fs";
import { edfChannels, edfSamples, readEdfHeader } from "@yggdrasil/deid/signal";
import { afterEach, expect, test, vi } from "vitest";
import { signal } from "../src/index.ts";
import { SAMPLE_SIGNAL } from "../src/sample.ts";

afterEach(() => vi.unstubAllGlobals());

test("the wizard preview's sample is an EDF whose channels are the ones ingest records", async () => {
  vi.stubGlobal("fetch", async (url: URL) => new Response(readFileSync(url)));
  const [series] = signal.previewSamples?.([]) ?? [];
  const [asset] = series?.assets ?? [];
  if (!asset) throw new Error("no sample");
  expect(series?.credit?.title).toBe("PTB-XL");
  const bytes = await asset.bytes();
  const header = readEdfHeader(bytes);
  expect(header.kind).toBe("edf");
  // A header that names no one.
  const text = new TextDecoder().decode(bytes.subarray(8, 168));
  expect(text.trim().replace(/\s+/g, " ")).toBe("X X X X Startdate X X X X");
  const meta = asset.meta.signal;
  expect(meta && "channels" in meta ? meta.channels : undefined).toEqual(edfChannels(header));
  expect(meta && "duration" in meta ? meta.duration : 0).toBe(
    header.records * header.recordDuration,
  );
});

test("its samples are the record's, in millivolts", () => {
  const bytes = new Uint8Array(readFileSync(SAMPLE_SIGNAL.file));
  const header = readEdfHeader(bytes);
  expect(header.signals.map((s) => s.label)).toEqual([...SAMPLE_SIGNAL.leads]);
  const [window] = edfSamples(header, bytes.subarray(header.headerBytes), 0, [1]);
  const lead = window?.values ?? new Float32Array();
  expect(lead).toHaveLength(SAMPLE_SIGNAL.rate * SAMPLE_SIGNAL.seconds);
  // A real ECG: lead II swings over more than half a millivolt, never past a few.
  let low = Infinity;
  let high = -Infinity;
  for (const value of lead) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  expect(high - low).toBeGreaterThan(0.5);
  expect(high - low).toBeLessThan(6);
});
