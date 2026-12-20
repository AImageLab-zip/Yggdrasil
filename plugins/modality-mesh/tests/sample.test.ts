import { readFileSync } from "node:fs";
import { deidentifyMesh, readMesh } from "@yggdrasil/deid/mesh";
import { afterEach, expect, test, vi } from "vitest";
import { mesh } from "../src/index.ts";
import { SAMPLE_MESH } from "../src/sample.ts";

afterEach(() => vi.unstubAllGlobals());

test("the wizard preview's sample is an STL whose structure is the one ingest records", async () => {
  const fetched = vi.fn(async (url: URL) => new Response(readFileSync(url)));
  vi.stubGlobal("fetch", fetched);
  const [series] = mesh.previewSamples?.([]) ?? [];
  const [asset] = series?.assets ?? [];
  if (!asset) throw new Error("no sample");
  expect(series?.credit?.licence).toBe("CC BY 4.0");
  expect(fetched).not.toHaveBeenCalled();
  const bytes = await asset.bytes();
  expect(fetched).toHaveBeenCalledWith(SAMPLE_MESH.file);
  expect(bytes.length).toBeLessThan(1.5 * 1024 * 1024);
  // An empty header, and what the upload would write for this file.
  expect(bytes.subarray(0, 80).every((byte) => byte === 0)).toBe(true);
  expect(asset.meta.mesh).toEqual(deidentifyMesh(bytes, "stl").mesh);
  const read = readMesh(bytes, "stl");
  expect(read.positions.length / 3).toBe(asset.meta.mesh?.vertices);
  // A heart's size, in millimetres.
  expect((asset.meta.mesh?.max[1] ?? 0) - (asset.meta.mesh?.min[1] ?? 0)).toBe(120);
});
