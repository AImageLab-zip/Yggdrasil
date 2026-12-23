import type { IngestContext } from "@yggdrasil/plugin-api";
import type { ManifestModality } from "@yggdrasil/specs";
import { describe, expect, test } from "vitest";
import { messages } from "../src/messages.ts";
import { orientationTransform, scaledSize } from "../src/photo/orientation.ts";
import { KEEP_ICC, PHOTO_SET_REF, photoPipeline } from "../src/photo/pipeline.ts";
import { crc32, encodePng, photoSamples, pngChunk, samplePhoto } from "../src/photo/samples.ts";
import { formatOf, stripJpeg, stripPng } from "../src/photo/strip.ts";
import { sequenceMatches, viewOf } from "../src/photo/views.ts";
import { modality } from "./host.ts";

const text = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
const ascii = (value: string) => new TextEncoder().encode(value);

/** A JPEG segment: marker and length-prefixed payload. */
const segment = (marker: number, payload: Uint8Array) => {
  const out = new Uint8Array(4 + payload.length);
  out.set([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]);
  out.set(payload, 4);
  return out;
};

/** A big-endian TIFF with one IFD entry: Orientation = `value`. */
const tiff = (value: number) =>
  new Uint8Array([
    0x4d,
    0x4d,
    0,
    42,
    0,
    0,
    0,
    8,
    0,
    1,
    0x01,
    0x12,
    0,
    3,
    0,
    0,
    0,
    1,
    0,
    value,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ]);

const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/**
 * A structurally valid JPEG of 3 × 2 pixels with JFIF, EXIF (orientation 6, a camera serial and
 * GPS), an ICC profile, a comment, Adobe's segment with trailing text, and data after its end.
 */
function jpeg(): Uint8Array {
  return join(
    new Uint8Array([0xff, 0xd8]),
    segment(0xe0, join(ascii("JFIF\0"), new Uint8Array([1, 1, 0, 0, 1, 0, 1, 0, 0]))),
    segment(0xe1, join(ascii("Exif\0\0"), tiff(6), ascii("SERIAL-1234 GPS 44.6N"))),
    segment(0xe2, join(ascii("ICC_PROFILE\0"), new Uint8Array([1, 1, 9, 9, 9]))),
    segment(0xfe, ascii("Patient Mario Rossi")),
    segment(0xee, join(ascii("Adobe"), new Uint8Array([0, 100, 0, 0, 0, 0, 1]), ascii("secret"))),
    segment(0xdb, new Uint8Array(65)),
    segment(0xc0, new Uint8Array([8, 0, 2, 0, 3, 1, 1, 0x11, 0])),
    segment(0xc4, new Uint8Array(17)),
    segment(0xda, new Uint8Array([1, 1, 0, 0, 63, 0])),
    new Uint8Array([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]),
    new Uint8Array([0xff, 0xd9]),
    ascii("trailing GPS"),
  );
}

/** A 4 × 3 PNG with text, EXIF (orientation 3), a time stamp and an ICC profile. */
function png(): Uint8Array {
  return encodePng(4, 3, () => [200, 180, 160], [
    pngChunk("tEXt", ascii("Author\0Mario Rossi")),
    pngChunk("eXIf", tiff(3)),
    pngChunk("tIME", new Uint8Array(7)),
    pngChunk("iCCP", join(ascii("cam\0\0"), new Uint8Array([1, 2, 3]))),
  ]);
}

describe("view assignment from file names", () => {
  test.each([
    ["P001/frontal.jpg", "frontal"],
    ["IMG_0001_front.JPG", "frontal"],
    ["laterale_sx.jpeg", "left-buccal"],
    ["buccalLeft.png", "left-buccal"],
    ["03-DX.jpg", "right-buccal"],
    ["right buccal.jpg", "right-buccal"],
    ["occlusal_max.jpg", "upper-occlusal"],
    ["upperOcclusal.png", "upper-occlusal"],
    ["occ-sup.jpg", "upper-occlusal"],
    ["occlusale inferiore.jpg", "lower-occlusal"],
    ["mand.jpg", "lower-occlusal"],
  ])("%s is %s", (path, view) => expect(viewOf(path)).toBe(view));

  test.each([["upper_left.jpg"], ["IMG_0001.jpg"], ["occlusal.jpg"], ["maximum/photo.jpg"]])(
    "%s names no view, or two",
    (path) => expect(viewOf(path)).toBeUndefined(),
  );

  test("a manifest sequence stands for a view by its ID, its name or a keyword", () => {
    expect(sequenceMatches("left-buccal", { id: "leftBuccal" })).toBe(true);
    expect(sequenceMatches("left-buccal", { id: "s2", name: "Left buccal" })).toBe(true);
    expect(sequenceMatches("frontal", { id: "front" })).toBe(true);
    expect(sequenceMatches("frontal", { id: "s1", name: { encrypted: true } })).toBe(false);
  });
});

describe("metadata stripping", () => {
  test("a JPEG keeps what decoders need and nothing else", () => {
    const stripped = stripJpeg(jpeg(), { keepIcc: true });
    const out = text(stripped.bytes);
    expect(out).not.toContain("Exif");
    expect(out).not.toContain("SERIAL");
    expect(out).not.toContain("Mario");
    expect(out).not.toContain("secret");
    expect(out).not.toContain("trailing");
    expect(out).not.toContain("JFIF");
    expect(out).toContain("ICC_PROFILE");
    expect(out).toContain("Adobe");
    expect(stripped).toMatchObject({ width: 3, height: 2, orientation: 6 });
    expect(stripped.changes.map((change) => change.field)).toEqual([
      "APP0 JFIF",
      "APP1 Exif",
      "COM",
      "APP14 Adobe trailing data",
      "trailing data",
    ]);
    // The scan's entropy data, stuffed bytes and restarts, is kept byte for byte.
    expect([...stripped.bytes.slice(-9)]).toEqual([
      0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xd9,
    ]);
    expect(text(stripJpeg(jpeg(), { keepIcc: false }).bytes)).not.toContain("ICC_PROFILE");
  });

  test("a PNG keeps its critical chunks and nothing that describes the patient", () => {
    const stripped = stripPng(png(), { keepIcc: false });
    const out = text(stripped.bytes);
    expect(out).not.toContain("Mario");
    expect(out).not.toContain("eXIf");
    expect(out).not.toContain("iCCP");
    expect(stripped).toMatchObject({ width: 4, height: 3, orientation: 3 });
    expect(stripped.changes.map((change) => change.field)).toEqual([
      "tEXt",
      "eXIf",
      "tIME",
      "iCCP",
    ]);
    expect(text(stripPng(png(), { keepIcc: true }).bytes)).toContain("iCCP");
    // What stays is the encoder's output without the extra chunks, unchanged.
    expect(stripped.bytes).toEqual(encodePng(4, 3, () => [200, 180, 160]));
  });

  test("damaged files are refused", () => {
    expect(() => stripJpeg(jpeg().subarray(0, 40), { keepIcc: true })).toThrow(/truncated|end/);
    expect(() => stripPng(png().subarray(0, 30), { keepIcc: true })).toThrow();
    expect(formatOf(ascii("hello"))).toBeUndefined();
  });
});

describe("the ingest pipeline", () => {
  const entry: ManifestModality = {
    id: "photos",
    plugin: PHOTO_SET_REF,
    sequences: [
      { id: "frontal", name: "Frontal" },
      { id: "right-buccal", name: "Right buccal" },
    ],
  };
  const context = (deid?: ManifestModality["deid"]): IngestContext => ({
    entry: { ...entry, ...(deid && { deid }) },
    uidKey: new Uint8Array(32),
    dateShiftDays: 0,
    pseudonym: "P-1",
  });
  const files = [
    new File([jpeg() as Uint8Array<ArrayBuffer>], "frontal.jpg"),
    new File([jpeg() as Uint8Array<ArrayBuffer>], "IMG_dx.jpg"),
    new File([png() as Uint8Array<ArrayBuffer>], "lower.png"),
    new File([jpeg() as Uint8Array<ArrayBuffer>], "upper_left.jpg"),
    new File([ascii("notes")], "frontal.txt"),
  ];
  const paths = files.map((file) => `P001/${file.name}`);

  test("groups photos by folder and view, matched to the entry's sequences; refuses the rest", async () => {
    const pipeline = photoPipeline();
    await pipeline.open(files, paths);
    const { series, rejected } = await pipeline.scan([entry]);
    expect(
      series.map(({ key, patient, sequence, format, assets }) => ({
        key,
        patient,
        sequence,
        format,
        assets,
      })),
    ).toEqual([
      {
        key: "photo P001/frontal/jpeg",
        patient: "P001",
        sequence: "frontal",
        format: "jpeg",
        assets: [[0]],
      },
      {
        key: "photo P001/right-buccal/jpeg",
        patient: "P001",
        sequence: "right-buccal",
        format: "jpeg",
        assets: [[1]],
      },
      // The entry declares no lower occlusal sequence: the series has none.
      {
        key: "photo P001/lower-occlusal/png",
        patient: "P001",
        sequence: undefined,
        format: "png",
        assets: [[2]],
      },
    ]);
    expect(rejected.map(({ file, code }) => [file, code])).toEqual([
      [3, "view"],
      [4, "format"],
    ]);
    // A code the host does not know comes with the reason it shows (plugin API 1.10.0); the
    // host explains `format` itself.
    expect(rejected[0]?.reason).toEqual(messages.rejectedView);
    expect(rejected[1]?.reason).toBeUndefined();
    // The pipeline draws each series' thumbnail upright.
    expect(series.every((item) => item.thumbnail === true)).toBe(true);
  });

  test("a thumbnail needs ImageDecoder, which jsdom lacks", async () => {
    const pipeline = photoPipeline();
    await pipeline.open(files, paths);
    const [frontal] = (await pipeline.scan([entry])).series;
    if (!frontal || !pipeline.thumbnail) throw new Error("no series or no thumbnail");
    await expect(pipeline.thumbnail(frontal, context())).rejects.toMatchObject({
      code: "no-preview",
    });
  });

  test("prepares stripped bytes only, with the orientation as metadata", async () => {
    const pipeline = photoPipeline();
    await pipeline.open(files, paths);
    const { series } = await pipeline.scan([entry]);
    const [frontal, , lower] = series;
    if (!frontal || !lower) throw new Error("no series");
    const prepared = await pipeline.prepare(frontal, 0, context());
    expect(text(new Uint8Array(prepared.bytes))).not.toContain("Mario");
    expect(text(new Uint8Array(prepared.bytes))).toContain("ICC_PROFILE");
    expect(prepared.meta).toEqual({
      kind: "asset",
      format: "jpeg",
      mediaType: "image/jpeg",
      image: { width: 3, height: 2, orientation: 6 },
    });
    // An entry that names its options without the colour profile drops it.
    const bare = await pipeline.prepare(
      frontal,
      0,
      context({ profile: "strip-metadata", options: [] }),
    );
    expect(text(new Uint8Array(bare.bytes))).not.toContain("ICC_PROFILE");
    const described = await pipeline.describe(lower, context());
    expect(described.receipt).toEqual({
      profile: { id: "strip-metadata", version: 1 },
      options: [KEEP_ICC],
      tool: { name: "it.unimore.aimagelab.dental", version: "1.0.0" },
      riskFlags: ["photo"],
    });
    expect(described.meta).toEqual({ kind: "series", description: "Lower occlusal" });
    const [review] = await pipeline.review(lower, context());
    expect(review?.files).toEqual(["P001/lower.png"]);
    expect(review?.changes.map((change) => change.field)).toEqual(["tEXt", "eXIf", "tIME"]);
    expect(await pipeline.identify(lower, context())).toEqual([null]);
  });
});

describe("the modality", () => {
  test("accepts JPEG and PNG by their first bytes", () => {
    const probe = (head: Uint8Array) => ({ name: "x", size: head.length, head });
    const [jpegRule, pngRule] = modality.accept ?? [];
    expect(jpegRule?.matches(probe(jpeg().subarray(0, 3)))).toBe(true);
    expect(pngRule?.matches(probe(png().subarray(0, 8)))).toBe(true);
    expect(pngRule?.matches(probe(jpeg().subarray(0, 8)))).toBe(false);
  });

  test("hangs the five views on a 2 × 3 grid", () => {
    const protocol = modality.hangingProtocols?.["five-views"];
    expect(protocol?.rows).toBe(2);
    expect(protocol?.columns).toBe(3);
    expect(protocol?.cells.map((cell) => cell.sequence)).toEqual([
      "right-buccal",
      "frontal",
      "left-buccal",
      "upper-occlusal",
      "lower-occlusal",
      undefined,
    ]);
    expect(Object.keys(modality.viewers ?? {})).toEqual(modality.descriptor.layouts);
  });

  test("previews synthetic photos, one per view, valid PNGs without metadata", () => {
    const all = photoSamples([]);
    expect(all.map((series) => series.key)).toHaveLength(5);
    const some = photoSamples([
      { id: "front", name: "Front" },
      { id: "s2", name: "Upper occlusal" },
    ]);
    expect(some.map((series) => series.sequence)).toEqual(["front", "s2"]);
    const bytes = samplePhoto("upper-occlusal");
    expect(stripPng(bytes, { keepIcc: false }).changes).toEqual([]);
    // Every chunk's CRC holds.
    const view = new DataView(bytes.buffer);
    for (let at = 8; at < bytes.length; ) {
      const length = view.getUint32(at);
      expect(view.getUint32(at + 8 + length)).toBe(crc32(bytes.subarray(at + 4, at + 8 + length)));
      at += 12 + length;
    }
  });

  test("turns photos upright by their EXIF orientation", () => {
    expect(orientationTransform(1, 40, 30)).toEqual({
      matrix: [1, 0, 0, 1, 0, 0],
      width: 40,
      height: 30,
    });
    expect(orientationTransform(6, 40, 30)).toEqual({
      matrix: [0, 1, -1, 0, 30, 0],
      width: 30,
      height: 40,
    });
    expect(orientationTransform(3, 40, 30).matrix).toEqual([-1, 0, 0, -1, 40, 30]);
  });

  test("scales a thumbnail's picture down, never up", () => {
    expect(scaledSize(4000, 3000)).toEqual({ width: 256, height: 192 });
    expect(scaledSize(3000, 4000)).toEqual({ width: 192, height: 256 });
    expect(scaledSize(100, 50)).toEqual({ width: 100, height: 50 });
    expect(scaledSize(5000, 1)).toEqual({ width: 256, height: 1 });
  });
});
