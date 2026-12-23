import { MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE } from "@yggdrasil/cornerstone/image-size";
import type { ManifestModality } from "@yggdrasil/specs";
import dcmjs from "dcmjs";
import { describe, expect, it } from "vitest";
import { ctSeries, photoPng } from "../../../scripts/seed/synthetic.ts";
import { createIngest } from "../src/index.ts";

// Images no browser shows are refused at the scan, before anything is sent. The files are small:
// their headers state the size.

const entry: ManifestModality = {
  id: "pictures",
  plugin: "ygg.image2d@1",
  name: "Pictures",
  deid: { profile: "ps3.15-basic" },
};
const SIDE = Math.sqrt(MAX_IMAGE_PIXELS);

function png(width: number, height: number): Uint8Array {
  const bytes = photoPng(8, 8);
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

/** A JPEG up to its frame header, after `metadata` bytes of EXIF. */
function jpeg(width: number, height: number, metadata = 0): Uint8Array {
  const u16 = (n: number) => [n >> 8, n & 255];
  const segments = [0xff, 0xd8];
  for (let left = metadata; left > 0; left -= 60_000) {
    const length = Math.min(left, 60_000);
    segments.push(0xff, 0xe1, ...u16(length + 2), ...new Array<number>(length).fill(0));
  }
  segments.push(0xff, 0xff, 0xc0, ...u16(11), 8, ...u16(height), ...u16(width), 1, 1, 0x11, 0);
  return Uint8Array.from(segments);
}

function dicom(columns: number, rows: number, modality: "DX"): Uint8Array {
  const [file] = ctSeries("Doe^Jane", { slices: 1, size: 8, modality }).files;
  if (!file) throw new Error("no file");
  const parsed = dcmjs.data.DicomMessage.readFile(new Uint8Array(file).buffer);
  parsed.dict["00280010"] = { vr: "US", Value: [rows] };
  parsed.dict["00280011"] = { vr: "US", Value: [columns] };
  return new Uint8Array(parsed.write());
}

async function scan(files: Record<string, Uint8Array>) {
  const ingest = createIngest({ formats: ["dicom", "png", "jpeg"], dicomModalities: ["DX"] });
  const names = Object.keys(files);
  await ingest.open(
    names.map((name) => new File([new Uint8Array(files[name] ?? [])], name)),
    names,
  );
  const { series, rejected } = await ingest.scan([entry]);
  return {
    taken: series.map(({ label }) => label).sort(),
    refused: rejected.map(({ file, code }) => [names[file], code]).sort(),
  };
}

describe("images too large for a browser", () => {
  it("are refused by their pixels or a side, whatever the format", async () => {
    const { taken, refused } = await scan({
      "most.png": png(SIDE, SIDE),
      "more.png": png(SIDE + 1, SIDE),
      "wide.png": png(MAX_IMAGE_SIDE + 1, 10),
      "longest.jpg": jpeg(MAX_IMAGE_SIDE, 10),
      "wide.jpg": jpeg(MAX_IMAGE_SIDE + 1, 10),
      // The size lies past the bytes the scan reads first.
      "exif.jpg": jpeg(40_000, 10, 150_000),
      "wide.dcm": dicom(40_000, 8, "DX"),
    });
    expect(taken).toEqual(["longest.jpg", "most.png"]);
    expect(refused).toEqual([
      ["exif.jpg", "image-size"],
      ["more.png", "image-size"],
      ["wide.dcm", "image-size"],
      ["wide.jpg", "image-size"],
      ["wide.png", "image-size"],
    ]);
  });

  it("leaves files whose size does not read to de-identification", async () => {
    const cut = jpeg(40_000, 10).slice(0, 8);
    expect((await scan({ "cut.jpg": cut })).refused).toEqual([]);
  });
});
