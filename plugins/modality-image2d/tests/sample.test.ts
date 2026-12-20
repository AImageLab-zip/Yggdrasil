import { readFileSync } from "node:fs";
import { createIngest } from "@yggdrasil/ingest";
import type { ManifestModality } from "@yggdrasil/specs";
import { afterEach, expect, test, vi } from "vitest";
import { image2d } from "../src/index.ts";
import { IMAGE2D_INGEST } from "../src/ingest.ts";
import { type PictureKind, pictureKind, SAMPLE_PICTURES } from "../src/sample.ts";

const entry: ManifestModality = {
  id: "pictures",
  plugin: "ygg.image2d@1",
  formats: ["png", "jpeg"],
  deid: { profile: "strip-metadata" },
};

afterEach(() => vi.unstubAllGlobals());

test("the entry's name picks the picture; a radiograph by default", () => {
  const kinds: [string, PictureKind][] = [
    ["Mammography", "mammogram"],
    ["Mammografia", "mammogram"],
    ["Clinical photo", "dermoscopy"],
    ["Dermoscopy", "dermoscopy"],
    ["Skin lesion", "dermoscopy"],
    ["Fundus photo", "fundus"],
    ["Retina", "fundus"],
    ["Fondo oculare", "fundus"],
    ["Chest X-ray", "radiograph"],
    ["Acute findings", "radiograph"],
  ];
  for (const [name, kind] of kinds)
    expect([name, pictureKind({ id: "x", name })]).toEqual([name, kind]);
  expect(pictureKind({ id: "derm" })).toBe("dermoscopy");
  expect(pictureKind(undefined)).toBe("radiograph");
});

test.each(Object.keys(SAMPLE_PICTURES) as PictureKind[])(
  "the %s sample is the JPEG ingest records, credited, and loads only when asked",
  async (kind) => {
    const file = readFileSync(SAMPLE_PICTURES[kind].file);
    const fetched = vi.fn(async () => new Response(file));
    vi.stubGlobal("fetch", fetched);
    const names: Record<PictureKind, string> = {
      mammogram: "Mammography",
      dermoscopy: "Dermoscopy",
      fundus: "Fundus photo",
      radiograph: "Chest X-ray",
    };
    const [series] = image2d.previewSamples?.([], { id: "x", name: names[kind] }) ?? [];
    const [asset] = series?.assets ?? [];
    if (!series || !asset) throw new Error("no sample");
    expect(series.credit?.licence).toMatch(/^CC/);
    expect(fetched).not.toHaveBeenCalled();
    const bytes = await asset.bytes();
    expect(fetched).toHaveBeenCalledWith(SAMPLE_PICTURES[kind].file);
    expect(bytes).toEqual(new Uint8Array(file));
    // Small, and what the upload would write for this file.
    expect(bytes.length).toBeLessThan(400 * 1024);
    const pipeline = createIngest(IMAGE2D_INGEST);
    await pipeline.open([new File([bytes], "sample.jpg")], ["sample/sample.jpg"]);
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
    // Nothing for de-identification to take out: the file carries no metadata.
    expect(new Uint8Array(prepared.bytes)).toEqual(bytes);
  },
);
