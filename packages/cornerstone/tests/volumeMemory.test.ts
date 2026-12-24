// @vitest-environment jsdom
/**
 * What the open volumes may hold (`volumeMemory.ts`) and what goes when the reader moves on: the
 * cache makes room for the volume on screen whatever its size, one no viewer holds goes before the
 * next is loaded, and one that cannot be shown is refused with its size.
 */
import { cache } from "@cornerstonejs/core";
import type { ViewerAsset } from "@yggdrasil/plugin-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CACHE_BYTES } from "../src/largeImage.ts";
import type { VolumeRequest } from "../src/volume.worker.ts";
import { readVolumeFile, voxelRange } from "../src/volumeFile.ts";
import { heldLimit, holdVolume, letGoVolume, MAX_HELD_BYTES } from "../src/volumeMemory.ts";
import { forgetVolumeFiles, loadVolume, VolumeLoadError } from "../src/volumes.ts";

const GIB = 2 ** 30;

/** The volume worker, on this thread. */
class HereWorker {
  static running = 0;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor() {
    HereWorker.running++;
  }
  postMessage({ bytes, format, volume }: VolumeRequest): void {
    void readVolumeFile(new Uint8Array(bytes), format, { volume }).then((read) =>
      this.onmessage?.({ data: { ok: true, volume: read, ...voxelRange(read.scalars) } }),
    );
  }
  terminate(): void {
    HereWorker.running--;
  }
}

/** An int16 NIfTI-1 file whose header says `dimensions`; its voxels are there up to `voxels`. */
function nifti(dimensions: readonly [number, number, number], voxels: number) {
  const file = new Uint8Array(352 + 2 * voxels);
  const view = new DataView(file.buffer);
  view.setInt32(0, 348, true);
  for (const [i, n] of [3, ...dimensions, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, 4, true);
  for (let i = 0; i < 8; i++) view.setFloat32(76 + 4 * i, 1, true);
  view.setFloat32(108, 352, true);
  return file;
}

const asset = (n: number) =>
  ({
    id: `0192f0c4-0001-7a51-9b3e-5c2a1f0e${String(n).padStart(4, "0")}`,
    meta: { format: "nifti" },
  }) as unknown as ViewerAsset;

const small = async () => nifti([4, 4, 4], 64);
const images = () => cache.getCacheSize();

describe("the memory of open volumes", () => {
  beforeEach(() => {
    vi.stubGlobal("Worker", HereWorker);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    forgetVolumeFiles();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("grows the cache by the volumes held, and shrinks it as they go", () => {
    expect(holdVolume("a", GIB)).toBe(true);
    expect(cache.getMaxCacheSize()).toBe(CACHE_BYTES + GIB);
    // Its size once known replaces the first.
    expect(holdVolume("a", GIB / 2)).toBe(true);
    expect(holdVolume("b", 2 * GIB)).toBe(true);
    expect(cache.getMaxCacheSize()).toBe(CACHE_BYTES + 2.5 * GIB);
    expect(holdVolume("c", GIB)).toBe(false);
    expect(cache.getMaxCacheSize()).toBe(CACHE_BYTES + 2.5 * GIB);
    letGoVolume("b");
    letGoVolume("a");
    expect(cache.getMaxCacheSize()).toBe(CACHE_BYTES);
  });

  it("holds less on a device with little memory", () => {
    expect(heldLimit(undefined)).toBe(MAX_HELD_BYTES);
    expect(heldLimit(16)).toBe(MAX_HELD_BYTES);
    expect(heldLimit(4)).toBe(1.5 * GIB);
    // The largest scan of the report opens where there are 4 GiB, as 16-bit voxels.
    expect(801 ** 3 * 2).toBeLessThan(heldLimit(4));
  });

  it("releases the volume left behind before the next one is in", async () => {
    const first = await loadVolume([asset(1)], small);
    expect(images()).toBe(128);
    first.release();
    const second = await loadVolume([asset(2)], small);
    expect(images()).toBe(128);
    expect(cache.getVolume(first.volumeId)).toBeUndefined();
    expect(cache.getMaxCacheSize()).toBe(CACHE_BYTES + 128);
    second.release();
  });

  it("stops the loads of patients paged through", async () => {
    const loads = [3, 4, 5].map((n) => {
      const left = new AbortController();
      const parsed = vi.fn(small);
      const load = loadVolume([asset(n)], parsed, 0, left.signal);
      if (n < 5) left.abort();
      return load;
    });
    const results = await Promise.allSettled(loads);
    expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(HereWorker.running).toBe(0);
    expect(images()).toBe(128);
  });

  it("keeps a running load for the viewer of another layout", async () => {
    const read = vi.fn(small);
    const left = new AbortController();
    const first = loadVolume([asset(6)], read, 0, left.signal);
    left.abort();
    const second = loadVolume([asset(6)], read);
    await expect(first).rejects.toThrow();
    expect((await second).geometry.dimensions).toEqual([4, 4, 4]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("refuses a volume there is no room for, with its size, before reading its voxels", async () => {
    holdVolume("others", 2.5 * GIB);
    const failure = await loadVolume([asset(7)], async () => nifti([801, 801, 801], 0)).catch(
      (error: unknown) => error,
    );
    letGoVolume("others");
    expect(failure).toBeInstanceOf(VolumeLoadError);
    expect(failure).toMatchObject({
      code: "memory",
      size: { dimensions: [801, 801, 801], bytes: 801 ** 3 * 2 },
    });
    expect(cache.getMaxCacheSize()).toBe(CACHE_BYTES);
  });

  it("says that a file holds more voxels than a browser opens", async () => {
    class Refusing extends HereWorker {
      override postMessage(request: VolumeRequest): void {
        void readVolumeFile(new Uint8Array(request.bytes), request.format).catch((error) =>
          this.onmessage?.({ data: { ok: false, code: error.code, message: String(error) } }),
        );
      }
    }
    vi.stubGlobal("Worker", Refusing);
    const failure = loadVolume([asset(8)], async () => nifti([1100, 1100, 1100], 0));
    await expect(failure).rejects.toMatchObject({
      code: "too-large",
      size: { dimensions: [1100, 1100, 1100] },
    });
  });

  it("takes a buffer the browser refuses for missing memory", async () => {
    const failure = loadVolume([asset(9)], async () => {
      throw new RangeError("Array buffer allocation failed");
    });
    await expect(failure).rejects.toMatchObject({ code: "memory" });
  });
});
