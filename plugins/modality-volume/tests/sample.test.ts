import { readFileSync } from "node:fs";
import { readVolumeFile } from "@yggdrasil/cornerstone/volume-file";
import { afterEach, describe, expect, test, vi } from "vitest";
import { volume } from "../src/index.ts";
import { type Contrast, contrastOf, SAMPLE_CT, SAMPLE_MR } from "../src/sample.ts";

afterEach(() => vi.unstubAllGlobals());

const peak = (values: ArrayLike<number>) => {
  let top = -Infinity;
  for (let i = 0; i < values.length; i++) top = Math.max(top, values[i] ?? top);
  return top;
};

/** Serves the samples' files as the app's origin would. */
function serveSamples() {
  const fetched = vi.fn(async (url: URL) => new Response(readFileSync(url)));
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

describe("the wizard preview's samples", () => {
  test("the chest CT: a NIfTI in Hounsfield units, air outside the body, small", async () => {
    const file = readFileSync(SAMPLE_CT.file);
    expect(file.length).toBeLessThan(1.5 * 1024 * 1024);
    const { geometry, scalars } = await readVolumeFile(new Uint8Array(file), "nifti");
    expect(geometry.spacing.map((s) => Math.round(s * 100) / 100)).toEqual([1.41, 1.41, 5]);
    expect(geometry.dimensions[2]).toBe(66);
    expect(scalars[0]).toBe(-1024);
    expect(peak(scalars)).toBeGreaterThan(500);
  });

  test.each(Object.keys(SAMPLE_MR.files) as Contrast[])(
    "the %s MR: an 8-bit NIfTI of the same head, small",
    async (contrast) => {
      const file = readFileSync(SAMPLE_MR.files[contrast]);
      expect(file.length).toBeLessThan(400 * 1024);
      const { geometry, scalars } = await readVolumeFile(new Uint8Array(file), "nifti");
      expect(geometry.dimensions[0]).toBeGreaterThan(80);
      expect(scalars[0]).toBe(0);
      expect(peak(scalars)).toBe(255);
    },
  );

  test("a series per sequence, a contrast from each name, loaded only when asked", async () => {
    const fetched = serveSamples();
    expect(contrastOf({ id: "a", name: "T1c" })).toBe("t1c");
    expect(contrastOf({ id: "flair" })).toBe("flair");
    expect(contrastOf({ id: "dwi" }, 1)).toBe("t2");
    const series =
      volume.previewSamples?.([
        { id: "t1", name: "T1" },
        { id: "t2", name: "T2" },
      ]) ?? [];
    expect(series.map((s) => s.sequence)).toEqual(["t1", "t2"]);
    expect(series.map((s) => s.credit?.title)).toEqual(["UPENN-GBM", "UPENN-GBM"]);
    expect(fetched).not.toHaveBeenCalled();
    const bytes = await series[1]?.assets[0]?.bytes();
    expect(fetched).toHaveBeenCalledWith(SAMPLE_MR.files.t2);
    expect(bytes).toEqual(new Uint8Array(readFileSync(SAMPLE_MR.files.t2)));
    expect(series[0]?.assets[0]?.meta.format).toBe("nifti");
  });

  test("without sequences, the CT, or the MR for an entry named as one", () => {
    const first = (name?: string) =>
      volume.previewSamples?.([], { id: "v", ...(name !== undefined && { name }) })?.[0]?.credit
        ?.title;
    expect(first()).toBe("LIDC-IDRI");
    expect(first("Chest CT")).toBe("LIDC-IDRI");
    expect(first("CBCT")).toBe("LIDC-IDRI");
    expect(first("Brain CT")).toBe("LIDC-IDRI");
    expect(first("Brain MRI")).toBe("UPENN-GBM");
    expect(first("RM encefalo")).toBe("UPENN-GBM");
    expect(volume.previewSamples?.([])).toHaveLength(1);
  });
});
