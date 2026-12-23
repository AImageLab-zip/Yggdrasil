/**
 * PNG decoding from memory. `ImageDecoder` hands frames to a canvas, which holds 8 bits per
 * sample, so a 16-bit radiograph exported as PNG would lose its low byte: PNGs of bit depth 16 are
 * decoded here. So are all PNGs where the browser has no `ImageDecoder`, since a
 * Blob or a URL is never an option for plaintext. The image data is inflated through
 * `DecompressionStream` (bounded by the size IHDR implies), unfiltered and de-interlaced (Adam7).
 *
 * - 16 bits: grey images (and colour ones whose pixels are all grey) keep 16 bits per sample;
 *   colour images keep the high byte of each sample, as the viewer shows colour at 8 bits.
 * - 8 bits and fewer: samples as the canvas path gives them, grey of 1, 2 or 4 bits scaled to
 *   0–255 and palette indices looked up in PLTE (`decodePng8` returns RGBA).
 *
 * Alpha is dropped by the caller, as on the canvas path, and so is a palette's tRNS. No colour
 * management: the stored samples are what the viewer shows (gAMA, cHRM, sRGB and iCCP ignored).
 */

import type { DecodedImage } from "./decode.ts";
import { checkImageSize } from "./imageSize.ts";

/** Thrown for a PNG this module cannot decode (the viewer says the image cannot be shown). */
export class PngError extends Error {
  constructor(message: string) {
    super(`PNG: ${message}`);
    this.name = "PngError";
  }
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Samples per pixel and the bit depths PNG allows, by colour type (PNG §11.2.2). */
const COLOUR_TYPES = new Map([
  [0, { channels: 1, depths: [1, 2, 4, 8, 16] }],
  [2, { channels: 3, depths: [8, 16] }],
  [3, { channels: 1, depths: [1, 2, 4, 8] }],
  [4, { channels: 2, depths: [8, 16] }],
  [6, { channels: 4, depths: [8, 16] }],
]);

export interface Header {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly interlaced: boolean;
}

/** IHDR of a PNG, or undefined when the bytes are not a PNG. */
export function pngHeader(bytes: Uint8Array): Header | undefined {
  if (bytes.length < 33 || !SIGNATURE.every((byte, i) => bytes[i] === byte)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || ascii(bytes, 12) !== "IHDR") return undefined;
  return {
    width: view.getUint32(16),
    height: view.getUint32(20),
    bitDepth: bytes[24] ?? 0,
    colorType: bytes[25] ?? 0,
    interlaced: bytes[28] === 1,
  };
}

/** Whether a PNG has 16 bits per sample, which only {@link decodePng16} keeps. */
export const isPng16 = (bytes: Uint8Array) => pngHeader(bytes)?.bitDepth === 16;

const ascii = (bytes: Uint8Array, at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));

/** The Adam7 passes: start column and row, then the step of each. */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

/** The passes of an image: their pixel sizes and where each pixel goes. */
function passesOf({ width, height, interlaced }: Header) {
  if (!interlaced) return [{ x0: 0, y0: 0, dx: 1, dy: 1, w: width, h: height }];
  return ADAM7.map(([x0, y0, dx, dy]) => ({
    x0,
    y0,
    dx,
    dy,
    w: Math.ceil(Math.max(0, width - x0) / dx),
    h: Math.ceil(Math.max(0, height - y0) / dy),
  }));
}

export interface Samples {
  readonly header: Header;
  readonly channels: number;
  /** Every pixel's samples in row-major order, unscaled (indices for palette images). */
  readonly samples: Uint16Array;
  /** PLTE's entries as RGB triples (palette images). */
  readonly palette?: Uint8Array;
}

/**
 * A PNG's samples as stored: grey values, palette indices or RGB(A) at the file's bit depth,
 * unfiltered and de-interlaced, with its palette. Masks need them as they are (`ygg annotate`
 * reads a dataset's mask values, which a palette or a scale would change).
 */
export async function pngSamples(bytes: Uint8Array): Promise<Samples> {
  return readSamples(bytes);
}

/** Reads, inflates, unfilters and de-interlaces a PNG's samples. */
async function readSamples(bytes: Uint8Array): Promise<Samples> {
  const header = pngHeader(bytes);
  if (!header) throw new PngError("not a PNG");
  const { width, height, bitDepth, colorType } = header;
  const type = COLOUR_TYPES.get(colorType);
  if (!type?.depths.includes(bitDepth)) {
    throw new PngError(`colour type ${colorType} at bit depth ${bitDepth} is not valid`);
  }
  const { channels } = type;
  if (!(width >= 1 && height >= 1)) {
    throw new PngError(`a ${width} × ${height} image is not one the viewer decodes`);
  }
  checkImageSize(width, height);
  if (bytes[26] !== 0 || bytes[27] !== 0) throw new PngError("unknown compression or filter");

  // The image data: every IDAT chunk's payload, in order; the palette from PLTE.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Uint8Array[] = [];
  let palette: Uint8Array | undefined;
  for (let at = 8; at + 12 <= bytes.length; ) {
    const length = view.getUint32(at);
    const chunk = ascii(bytes, at + 4);
    if (at + 12 + length > bytes.length) throw new PngError("truncated chunk");
    if (chunk === "IDAT") parts.push(bytes.subarray(at + 8, at + 8 + length));
    if (chunk === "PLTE") palette = bytes.slice(at + 8, at + 8 + length);
    if (chunk === "IEND") break;
    at += 12 + length;
  }
  if (colorType === 3 && (!palette || palette.length % 3 !== 0 || palette.length === 0)) {
    throw new PngError("a palette image without a valid PLTE");
  }
  const pixelBits = channels * bitDepth;
  const bpp = Math.max(1, pixelBits >> 3);
  const passes = passesOf(header);
  const strideOf = (w: number) => Math.ceil((w * pixelBits) / 8);
  const expected = passes.reduce((sum, { w, h }) => sum + (w && h ? h * (1 + strideOf(w)) : 0), 0);
  const raw = await inflate(parts, expected);
  if (raw.length < expected) throw new PngError("the image data is truncated");

  const samples = new Uint16Array(width * height * channels);
  const mask = (1 << bitDepth) - 1;
  let at = 0;
  for (const { x0, y0, dx, dy, w, h } of passes) {
    if (!w || !h) continue;
    const stride = strideOf(w);
    let previous = new Uint8Array(stride);
    for (let y = 0; y < h; y++) {
      const filter = raw[at] ?? 0;
      const line = raw.slice(at + 1, at + 1 + stride);
      at += 1 + stride;
      unfilter(filter, line, previous, bpp);
      for (let x = 0; x < w; x++) {
        const out = ((y0 + y * dy) * width + (x0 + x * dx)) * channels;
        for (let c = 0; c < channels; c++) {
          const index = x * channels + c;
          if (bitDepth === 16) {
            samples[out + c] = ((line[2 * index] ?? 0) << 8) | (line[2 * index + 1] ?? 0);
          } else if (bitDepth === 8) {
            samples[out + c] = line[index] ?? 0;
          } else {
            // Packed samples, most significant bits first (PNG §7.2).
            const bit = index * bitDepth;
            samples[out + c] = ((line[bit >> 3] ?? 0) >> (8 - bitDepth - (bit & 7))) & mask;
          }
        }
      }
      previous = line;
    }
  }
  return { header, channels, samples, palette };
}

/** Decodes a PNG of bit depth 16 (colour types 0, 2, 4 and 6; interlaced or not). */
export async function decodePng16(bytes: Uint8Array): Promise<DecodedImage> {
  if (!isPng16(bytes)) throw new PngError("not a 16-bit PNG");
  const { header, channels, samples } = await readSamples(bytes);
  return toImage(samples, header.width, header.height, channels);
}

/**
 * Decodes a PNG of bit depth 8 or fewer into RGBA, 8 bits per sample, as a canvas would hold it
 * (alpha 255 where the image has none; a palette's tRNS is not applied).
 */
export async function decodePng8(
  bytes: Uint8Array,
): Promise<{ width: number; height: number; rgba: Uint8Array }> {
  const { header, channels, samples, palette } = await readSamples(bytes);
  const { width, height, bitDepth, colorType } = header;
  if (bitDepth > 8) throw new PngError("not a PNG of 8 bits or fewer");
  const count = width * height;
  const rgba = new Uint8Array(count * 4);
  const scale = 255 / ((1 << bitDepth) - 1);
  for (let i = 0; i < count; i++) {
    const s = channels * i;
    let rgb: [number, number, number];
    let alpha = 255;
    if (colorType === 3) {
      const entry = (samples[s] ?? 0) * 3;
      if (!palette || entry + 3 > palette.length)
        throw new PngError("a palette index out of range");
      rgb = [palette[entry] ?? 0, palette[entry + 1] ?? 0, palette[entry + 2] ?? 0];
    } else if (channels <= 2) {
      const grey = Math.round((samples[s] ?? 0) * scale);
      rgb = [grey, grey, grey];
      if (channels === 2) alpha = samples[s + 1] ?? 255;
    } else {
      rgb = [samples[s] ?? 0, samples[s + 1] ?? 0, samples[s + 2] ?? 0];
      if (channels === 4) alpha = samples[s + 3] ?? 255;
    }
    rgba.set(rgb, 4 * i);
    rgba[4 * i + 3] = alpha;
  }
  return { width, height, rgba };
}

/** Grey images keep 16 bits; colour ones the high byte of R, G and B. Alpha goes. */
export function toImage(
  samples: Uint16Array,
  width: number,
  height: number,
  channels: number,
): DecodedImage {
  const count = width * height;
  const colour = channels >= 3;
  let grey = true;
  if (colour) {
    for (let i = 0; i < count && grey; i++) {
      const r = samples[channels * i];
      grey = r === samples[channels * i + 1] && r === samples[channels * i + 2];
    }
  }
  if (grey) {
    const pixels = new Uint16Array(count);
    for (let i = 0; i < count; i++) pixels[i] = samples[channels * i] ?? 0;
    return { width, height, pixels, samples: 1 };
  }
  const pixels = new Uint8Array(count * 3);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < 3; c++) pixels[3 * i + c] = (samples[channels * i + c] ?? 0) >> 8;
  }
  return { width, height, pixels, samples: 3 };
}

/** Reverses a scanline's filter (PNG §9) in place, from the line above. */
export function unfilter(filter: number, line: Uint8Array, above: Uint8Array, bpp: number): void {
  const n = line.length;
  switch (filter) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) line[i] = ((line[i] ?? 0) + (line[i - bpp] ?? 0)) & 0xff;
      return;
    case 2:
      for (let i = 0; i < n; i++) line[i] = ((line[i] ?? 0) + (above[i] ?? 0)) & 0xff;
      return;
    case 3:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? (line[i - bpp] ?? 0) : 0;
        line[i] = ((line[i] ?? 0) + ((left + (above[i] ?? 0)) >> 1)) & 0xff;
      }
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? (line[i - bpp] ?? 0) : 0;
        const b = above[i] ?? 0;
        const c = i >= bpp ? (above[i - bpp] ?? 0) : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        line[i] = ((line[i] ?? 0) + predictor) & 0xff;
      }
      return;
    default:
      throw new PngError(`unknown filter ${filter}`);
  }
}

/** Inflates a zlib stream split over `parts`, stopping once it passes `limit` bytes. */
async function inflate(parts: readonly Uint8Array[], limit: number): Promise<Uint8Array> {
  const reader = new ReadableStream<BufferSource>({
    start(controller) {
      for (const part of parts) controller.enqueue(part.slice());
      controller.close();
    },
  })
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  const out = new Uint8Array(limit);
  let length = 0;
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      const chunk = read.value;
      if (length + chunk.length > limit) {
        // More than IHDR implies: what fits is the image; the rest is not read.
        out.set(chunk.subarray(0, limit - length), length);
        length = limit;
        await reader.cancel();
        break;
      }
      out.set(chunk, length);
      length += chunk.length;
    }
  } catch {
    throw new PngError("corrupt image data");
  }
  return out.subarray(0, length);
}
