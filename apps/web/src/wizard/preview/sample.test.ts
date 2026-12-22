import type { ModalityPlugin, PreviewCredit, PreviewSeries } from "@yggdrasil/plugin-api";
import { expect, test, vi } from "vitest";
import { loadSamples, sampleCredits, sampleSources } from "./sample.ts";

const credit: PreviewCredit = {
  title: "A dataset",
  url: "https://example.org/dataset",
  licence: "CC0 1.0",
  licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
};

function pluginOf(series: (bytes: PreviewSeries["assets"][number]["bytes"]) => PreviewSeries[]) {
  const bytes = vi.fn(async () => new Uint8Array([1, 2, 3, 4]));
  const previewSamples = vi.fn((_sequences: unknown, _entry: unknown) => series(bytes));
  return { plugin: { previewSamples } as unknown as ModalityPlugin, bytes, previewSamples };
}

test("sources describe the plugin's series without loading them; credits are listed once", () => {
  const { plugin, bytes, previewSamples } = pluginOf((bytes) => [
    { key: "t1", sequence: "t1", credit, assets: [{ key: "a-t1", meta: {} as never, bytes }] },
    { key: "t2", sequence: "t2", credit, assets: [{ key: "a-t2", meta: {} as never, bytes }] },
    { key: "made", assets: [{ key: "a-made", meta: {} as never, bytes }] },
  ]);
  const entry = { id: "mr", name: "Brain MRI" };
  const sources = sampleSources("test.sources", plugin, [], entry);
  expect(previewSamples).toHaveBeenCalledWith([], entry);
  expect(bytes).not.toHaveBeenCalled();
  expect(sources.map((source) => [source.sequence, source.credit?.title])).toEqual([
    ["t1", "A dataset"],
    ["t2", "A dataset"],
    [undefined, undefined],
  ]);
  // The same series keeps its ID from one draft to the next.
  expect(sampleSources("test.sources", plugin, [], entry)[0]?.id).toBe(sources[0]?.id);
  expect(sampleCredits(sources)).toEqual([credit]);
  expect(sampleSources("test.none", undefined, [], entry)).toEqual([]);
});

test("loads each asset once, reads ranges of it, and loads it again after a failure", async () => {
  const { plugin, bytes } = pluginOf((bytes) => [
    { key: "s", assets: [{ key: "a-once", meta: {} as never, bytes }] },
  ]);
  bytes.mockRejectedValueOnce(new Error("offline"));
  const sources = sampleSources("test.load", plugin, [], { id: "x" });
  await expect(loadSamples("test.load", sources)).rejects.toThrow("offline");
  const [series] = await loadSamples("test.load", sources);
  await loadSamples("test.load", sources);
  expect(bytes).toHaveBeenCalledTimes(2);
  if (!series) throw new Error("no series");
  const [asset] = series.data.assets;
  if (!asset) throw new Error("no asset");
  expect(asset.size).toBe(4);
  expect([...(await series.data.read(asset.id, 1, 3))]).toEqual([2, 3]);
  await expect(series.data.read("other")).rejects.toThrow();
});
