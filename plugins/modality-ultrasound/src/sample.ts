/**
 * The ultrasound plugin's sample for the wizard's workspace preview (declared by the plugin): a
 * synthetic cine loop as a DICOM Ultrasound Multi-frame Image, made in the page. Its frames are
 * RLE Lossless (PS3.5 Annex G), which needs no compressor; one Sequence of Ultrasound Regions item
 * calibrates the sector at a quarter of a millimetre a pixel, so a calliper measures in
 * millimetres. What it shows is drawn, not scanned: a sector of speckle with a bright near field,
 * a dark oval nodule with a bright rim and enhancement behind it (something to measure and box),
 * and a round vessel that pulses once a loop. Its header names no one.
 */
import type { PreviewSeries } from "@yggdrasil/plugin-api";
import type { DicomAssetStructure } from "@yggdrasil/specs";

/** The sample's size, timing and calibration. */
export const SAMPLE_ULTRASOUND = {
  width: 320,
  height: 240,
  frames: 10,
  /** Frame Time, in milliseconds: ten frames a second. */
  frameTime: 100,
  /** The sector's apex, its depth and its half angle (radians). */
  apex: [160, 10] as const,
  depth: 226,
  halfAngle: 0.62,
  /** Physical Delta X and Y, in centimetres: 0.25 mm a pixel. */
  delta: 0.025,
} as const;

/** The nodule: centre and radii in pixels (17 × 12 mm). */
export const SAMPLE_NODULE = { x: 178, y: 128, rx: 34, ry: 24 } as const;

const VESSEL = { x: 104, y: 152, r: 11 } as const;

const UIDS = {
  study: "2.25.231915604934611180785146620337926350091",
  series: "2.25.231915604934611180785146620337926350092",
  instance: "2.25.231915604934611180785146620337926350093",
} as const;

/** The scan region: the sector's bounding box, inclusive. */
export function sampleRegion() {
  const { width, apex, depth, halfAngle, delta } = SAMPLE_ULTRASOUND;
  const reach = Math.ceil(depth * Math.sin(halfAngle));
  return {
    x0: Math.max(0, apex[0] - reach),
    y0: apex[1],
    x1: Math.min(width - 1, apex[0] + reach),
    y1: apex[1] + depth,
    spatialFormat: 1,
    dataType: 1,
    unitsX: 3,
    unitsY: 3,
    deltaX: delta,
    deltaY: delta,
  };
}

/** The structure ingest records for the sample (`DicomAssetStructure`). */
export function sampleStructure(): DicomAssetStructure {
  const { width, height, frames, frameTime } = SAMPLE_ULTRASOUND;
  return {
    instanceNumber: 1,
    frames,
    rows: height,
    columns: width,
    frameTime,
    ultrasoundRegions: [sampleRegion()],
  };
}

/** A small deterministic generator (mulberry32): the same speckle on every call. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The frames' pixels, frame after frame, 8-bit grey. */
export function sampleFrames(): Uint8Array {
  const { width, height, frames, apex, depth, halfAngle } = SAMPLE_ULTRASOUND;
  const next = random(5150);
  // Speckle: runs of a few pixels across (speckle is wider than it is deep), a few rows taller
  // than a frame so the tissue can rise and fall with each beat.
  const margin = 4;
  const speckle = new Uint8Array(width * (height + 2 * margin));
  for (let y = 0; y < height + 2 * margin; y++) {
    for (let x = 0; x < width; ) {
      const run = 3 + Math.floor(next() * 6);
      // Rayleigh-distributed brightness, as speckle is, in sixteen steps.
      const value = Math.min(15, Math.round(Math.sqrt(-2 * Math.log(1 - next())) * 5));
      speckle.fill(value, y * width + x, y * width + Math.min(width, x + run));
      x += run;
    }
  }
  const out = new Uint8Array(width * height * frames);
  const nodule = SAMPLE_NODULE;
  for (let f = 0; f < frames; f++) {
    const beat = Math.sin((2 * Math.PI * f) / frames);
    const shift = Math.round(margin + 2 * beat);
    const vessel = VESSEL.r + 1.5 * beat;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = x - apex[0];
        const dy = y - apex[1];
        const r = Math.hypot(dx, dy);
        const angle = Math.atan2(dx, dy);
        if (dy <= 0 || r > depth || r < 4 || Math.abs(angle) > halfAngle) continue;
        // Brightness by depth: the bright near field, then tissue fading with depth.
        let level = r < 30 ? 11 : 8 - (r / depth) * 3;
        // A fascia: a bright curved line across the sector.
        if (Math.abs(r - 92 - 6 * Math.sin(angle * 3)) < 2.5) level = 13;
        const n = Math.hypot((x - nodule.x) / nodule.rx, (y - nodule.y) / nodule.ry);
        if (n < 0.92) level = 2.4;
        else if (n < 1.08) level = 13;
        else if (y > nodule.y && Math.abs(x - nodule.x) < nodule.rx * 0.8) level += 3;
        const v = Math.hypot(x - VESSEL.x, y - VESSEL.y);
        if (v < vessel) level = 0.3;
        else if (v < vessel + 2) level = 12;
        const grain = speckle[(y + shift) * width + x] ?? 0;
        out[(f * height + y) * width + x] =
          Math.min(255, Math.round(level * 1.4 * (2 + grain))) & 0xfc;
      }
    }
  }
  return out;
}

// --- RLE Lossless ----------------------------------------------------------------------------

/** One frame as RLE Lossless: a header naming one segment, then the bytes PackBits-coded by row. */
export function rleFrame(pixels: Uint8Array, width: number): Uint8Array {
  const out: number[] = [];
  for (let row = 0; row < pixels.length; row += width) {
    let i = row;
    const end = row + width;
    while (i < end) {
      let run = 1;
      while (i + run < end && run < 128 && pixels[i + run] === pixels[i]) run++;
      if (run >= 2) {
        out.push(257 - run, pixels[i] ?? 0);
        i += run;
        continue;
      }
      // Literal bytes up to the next run of two or more.
      const start = i;
      while (i < end && i - start < 128 && !(i + 1 < end && pixels[i + 1] === pixels[i])) i++;
      if (i === start) i++;
      out.push(i - start - 1);
      for (let k = start; k < i; k++) out.push(pixels[k] ?? 0);
    }
  }
  const frame = new Uint8Array(64 + out.length + (out.length % 2));
  const view = new DataView(frame.buffer);
  view.setUint32(0, 1, true);
  view.setUint32(4, 64, true);
  frame.set(out, 64);
  return frame;
}

// --- DICOM -----------------------------------------------------------------------------------

/** VRs whose explicit-VR length field is 4 bytes, after 2 reserved bytes. */
const LONG_VRS = new Set(["OB", "OD", "OF", "OL", "OW", "SQ", "UC", "UN", "UR", "UT"]);

interface Element {
  readonly tag: number;
  readonly vr: string;
  readonly value: Uint8Array;
  readonly undefinedLength?: boolean;
}

const ascii = (text: string) => new TextEncoder().encode(text);

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function text(tag: number, vr: string, value: string): Element {
  const padded = value.length % 2 === 0 ? value : value + (vr === "UI" ? "\0" : " ");
  return { tag, vr, value: ascii(padded) };
}

function binary(tag: number, vr: "US" | "UL" | "SL" | "FD", value: number): Element {
  const bytes = new Uint8Array(vr === "US" ? 2 : vr === "FD" ? 8 : 4);
  const view = new DataView(bytes.buffer);
  if (vr === "US") view.setUint16(0, value, true);
  else if (vr === "UL") view.setUint32(0, value, true);
  else if (vr === "SL") view.setInt32(0, value, true);
  else view.setFloat64(0, value, true);
  return { tag, vr, value: bytes };
}

function encode(elements: readonly Element[]): Uint8Array {
  return concat(
    [...elements]
      .sort((a, b) => a.tag - b.tag)
      .map(({ tag, vr, value, undefinedLength }) => {
        const long = LONG_VRS.has(vr);
        const head = new Uint8Array(long ? 12 : 8);
        const view = new DataView(head.buffer);
        view.setUint16(0, tag >>> 16, true);
        view.setUint16(2, tag & 0xffff, true);
        head.set(ascii(vr), 4);
        if (long) view.setUint32(8, undefinedLength ? 0xffff_ffff : value.length, true);
        else view.setUint16(6, value.length, true);
        return concat([head, value]);
      }),
  );
}

/** An item of a sequence or of encapsulated pixel data (`FFFE,element`), with its length. */
function item(element: number, data: Uint8Array): Uint8Array {
  const head = new Uint8Array(8);
  const view = new DataView(head.buffer);
  view.setUint16(0, 0xfffe, true);
  view.setUint16(2, element, true);
  view.setUint32(4, data.length, true);
  return concat([head, data]);
}

const US_MULTI_FRAME_STORAGE = "1.2.840.10008.5.1.4.1.1.3.1";
const RLE_LOSSLESS = "1.2.840.10008.1.2.5";
const IMPLEMENTATION_UID = "2.25.231915604934611180785146620337926350090";

/** The cine loop as a DICOM Part 10 file. */
export function sampleDicom(): Uint8Array<ArrayBuffer> {
  const { width, height, frames, frameTime } = SAMPLE_ULTRASOUND;
  const region = sampleRegion();
  const pixels = sampleFrames();
  const fragments = Array.from({ length: frames }, (_, f) =>
    rleFrame(pixels.subarray(f * width * height, (f + 1) * width * height), width),
  );
  const offsets = new Uint8Array(frames * 4);
  let offset = 0;
  fragments.forEach((fragment, f) => {
    new DataView(offsets.buffer).setUint32(f * 4, offset, true);
    offset += 8 + fragment.length;
  });
  const pixelData: Element = {
    tag: 0x7fe0_0010,
    vr: "OB",
    value: concat([
      item(0xe000, offsets),
      ...fragments.map((fragment) => item(0xe000, fragment)),
      item(0xe0dd, new Uint8Array()),
    ]),
    undefinedLength: true,
  };
  const regionItem = encode([
    binary(0x0018_6012, "US", region.spatialFormat),
    binary(0x0018_6014, "US", region.dataType),
    binary(0x0018_6016, "UL", 0),
    binary(0x0018_6018, "UL", region.x0),
    binary(0x0018_601a, "UL", region.y0),
    binary(0x0018_601c, "UL", region.x1),
    binary(0x0018_601e, "UL", region.y1),
    binary(0x0018_6020, "SL", 0),
    binary(0x0018_6022, "SL", 0),
    binary(0x0018_6024, "US", region.unitsX),
    binary(0x0018_6026, "US", region.unitsY),
    binary(0x0018_602c, "FD", region.deltaX),
    binary(0x0018_602e, "FD", region.deltaY),
  ]);
  const regions: Element = {
    tag: 0x0018_6011,
    vr: "SQ",
    value: concat([item(0xe000, regionItem)]),
  };
  const meta = encode([
    { tag: 0x0002_0001, vr: "OB", value: new Uint8Array([0, 1]) },
    text(0x0002_0002, "UI", US_MULTI_FRAME_STORAGE),
    text(0x0002_0003, "UI", UIDS.instance),
    text(0x0002_0010, "UI", RLE_LOSSLESS),
    text(0x0002_0012, "UI", IMPLEMENTATION_UID),
  ]);
  const dataset = encode([
    text(0x0008_0008, "CS", "ORIGINAL\\PRIMARY"),
    text(0x0008_0016, "UI", US_MULTI_FRAME_STORAGE),
    text(0x0008_0018, "UI", UIDS.instance),
    text(0x0008_0060, "CS", "US"),
    text(0x0008_0070, "LO", "Synthetic"),
    text(0x0008_103e, "LO", "Synthetic sample"),
    text(0x0010_0010, "PN", "SAMPLE"),
    text(0x0010_0020, "LO", "SAMPLE"),
    text(0x0018_0040, "IS", String(1000 / frameTime)),
    text(0x0018_1063, "DS", String(frameTime)),
    regions,
    text(0x0020_000d, "UI", UIDS.study),
    text(0x0020_000e, "UI", UIDS.series),
    text(0x0020_0011, "IS", "1"),
    text(0x0020_0013, "IS", "1"),
    binary(0x0028_0002, "US", 1),
    text(0x0028_0004, "CS", "MONOCHROME2"),
    text(0x0028_0008, "IS", String(frames)),
    { tag: 0x0028_0009, vr: "AT", value: new Uint8Array([0x18, 0x00, 0x63, 0x10]) },
    binary(0x0028_0010, "US", height),
    binary(0x0028_0011, "US", width),
    binary(0x0028_0100, "US", 8),
    binary(0x0028_0101, "US", 8),
    binary(0x0028_0102, "US", 7),
    binary(0x0028_0103, "US", 0),
    text(0x0028_0301, "CS", "NO"),
    pixelData,
  ]);
  return concat([
    new Uint8Array(128),
    ascii("DICM"),
    encode([binary(0x0002_0000, "UL", meta.length)]),
    meta,
    dataset,
  ]);
}

/** One series holding the cine loop. */
export function ultrasoundSamples(): PreviewSeries[] {
  return [
    {
      key: "cine",
      assets: [
        {
          key: "cine",
          meta: {
            kind: "asset",
            format: "dicom",
            mediaType: "application/dicom",
            dicom: sampleStructure(),
          },
          bytes: sampleDicom,
        },
      ],
    },
  ];
}
