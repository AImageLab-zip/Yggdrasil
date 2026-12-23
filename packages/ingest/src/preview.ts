/**
 * Pictures of pixels for series' thumbnails: the first frame of an asset as 8-bit RGBA. They stay in the ingest worker's and the page's memory
 * (a canvas at most), never in a Blob or URL.
 *
 * - DICOM: native pixel data is read directly (grey through the rescale and the first window,
 *   or the frame's range; MONOCHROME1 inverted; RGB and YBR_FULL as colour); JPEG Baseline frames
 *   go to the browser's `ImageDecoder`. Other compressed transfer syntaxes have no preview.
 * - PNG and JPEG: the de-identified file (so no EXIF orientation turns it) through `ImageDecoder`.
 * - HEIC: libheif (`@yggdrasil/deid/heic-decode`).
 */
import { type DecodedPicture, decodeHeic } from "@yggdrasil/deid/heic-decode";
import type { DicomDict } from "dcmjs";

/** Fails a preview: these pixels have none (`no-preview`). */
export class NoPreview extends Error {
  readonly code = "no-preview";

  constructor(message: string) {
    super(message);
    this.name = "NoPreview";
  }
}

const NATIVE = new Set(["1.2.840.10008.1.2", "1.2.840.10008.1.2.1"]);
const JPEG_BASELINE = "1.2.840.10008.1.2.4.50";
/** The largest picture previewed: 2^28 pixels. */
const MAX_PIXELS = 2 ** 28;

const firstValue = (dicom: DicomDict, tag: string): unknown => dicom.dict[tag]?.Value?.[0];
const numberAt = (dicom: DicomDict, tag: string, fallback: number): number => {
  const value = Number(firstValue(dicom, tag) ?? fallback);
  return Number.isFinite(value) ? value : fallback;
};

function checkedSize(width: number, height: number): void {
  if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0)) {
    throw new NoPreview("The image's size is missing");
  }
  if (width * height > MAX_PIXELS) throw new NoPreview("The image is too large to preview");
}

/** Bytes of a picture decoded by the browser (`ImageDecoder`), drawn on a canvas to read them. */
export async function decodePicture(
  bytes: Uint8Array<ArrayBuffer>,
  type: string,
): Promise<DecodedPicture> {
  if (typeof ImageDecoder === "undefined" || typeof OffscreenCanvas === "undefined") {
    throw new NoPreview("This browser decodes no pictures here");
  }
  const decoder = new ImageDecoder({ data: bytes, type, preferAnimation: false });
  try {
    const { image } = await decoder.decode({ frameIndex: 0 });
    try {
      const width = image.displayWidth;
      const height = image.displayHeight;
      checkedSize(width, height);
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new NoPreview("No canvas to read the picture");
      context.drawImage(image, 0, 0);
      return { width, height, rgba: context.getImageData(0, 0, width, height).data };
    } finally {
      image.close();
    }
  } finally {
    decoder.close();
  }
}

export { decodeHeic };

/** A first frame of native pixel data as RGBA. */
function nativeFrame(dicom: DicomDict): DecodedPicture {
  const width = numberAt(dicom, "00280011", 0);
  const height = numberAt(dicom, "00280010", 0);
  checkedSize(width, height);
  const allocated = numberAt(dicom, "00280100", 0);
  const stored = numberAt(dicom, "00280101", allocated);
  const samples = numberAt(dicom, "00280002", 1);
  const signed = numberAt(dicom, "00280103", 0) === 1;
  const planar = numberAt(dicom, "00280006", 0) === 1;
  const photometric = String(firstValue(dicom, "00280004") ?? "")
    .trim()
    .toUpperCase();
  const colour = photometric === "RGB" || photometric === "YBR_FULL";
  if (
    (allocated !== 8 && allocated !== 16) ||
    !(photometric.startsWith("MONOCHROME") ? samples === 1 : colour && samples === 3)
  ) {
    throw new NoPreview(`No preview of ${photometric || "these"} pixels`);
  }
  const buffer = dicom.dict["7FE00010"]?.Value?.[0];
  const count = width * height;
  const bytes = allocated / 8;
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < count * samples * bytes) {
    throw new NoPreview("The pixel data is shorter than the image");
  }
  const view = new DataView(buffer);
  const shift = 32 - stored;
  const sample = (index: number) => {
    const raw = bytes === 1 ? view.getUint8(index) : view.getUint16(index * 2, true);
    return signed ? (raw << shift) >> shift : stored < 32 ? raw & (2 ** stored - 1) : raw;
  };
  const rgba = new Uint8ClampedArray(count * 4);
  if (colour) {
    const scale = bytes === 2 ? 1 / 257 : 1;
    const at = (pixel: number, s: number) =>
      sample(planar ? s * count + pixel : pixel * 3 + s) * scale;
    for (let i = 0; i < count; i++) {
      let [r, g, b] = [at(i, 0), at(i, 1), at(i, 2)];
      if (photometric === "YBR_FULL") {
        const [y, cb, cr] = [r, g - 128, b - 128];
        [r, g, b] = [y + 1.402 * cr, y - 0.344136 * cb - 0.714136 * cr, y + 1.772 * cb];
      }
      rgba.set([r, g, b, 255], i * 4);
    }
    return { width, height, rgba };
  }
  const slope = numberAt(dicom, "00281053", 1) || 1;
  const intercept = numberAt(dicom, "00281052", 0);
  const values = new Float64Array(count);
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const value = sample(i) * slope + intercept;
    values[i] = value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const centre = Number(firstValue(dicom, "00281050"));
  const widthOfWindow = Number(firstValue(dicom, "00281051"));
  let [low, high] = [min, max];
  if (Number.isFinite(centre) && Number.isFinite(widthOfWindow) && widthOfWindow > 1) {
    [low, high] = [centre - widthOfWindow / 2, centre + widthOfWindow / 2];
  }
  const range = high > low ? high - low : 1;
  const inverted = photometric === "MONOCHROME1";
  for (let i = 0; i < count; i++) {
    const grey = (((values[i] ?? 0) - low) / range) * 255;
    const shown = inverted ? 255 - grey : grey;
    rgba.set([shown, shown, shown, 255], i * 4);
  }
  return { width, height, rgba };
}

/** The first frame of a parsed DICOM instance as RGBA. */
export async function dicomPicture(dicom: DicomDict): Promise<DecodedPicture> {
  const syntax = String(dicom.meta["00020010"]?.Value?.[0] ?? "").replace(/\0+$/, "");
  if (NATIVE.has(syntax)) return nativeFrame(dicom);
  if (syntax !== JPEG_BASELINE) {
    throw new NoPreview("No preview of pixels in this compressed transfer syntax");
  }
  const fragments = (dicom.dict["7FE00010"]?.Value ?? []) as ArrayBuffer[];
  const frames = numberAt(dicom, "00280008", 1);
  // A single frame may span fragments; of several frames, the first fragment starts the first.
  const parts = frames === 1 ? fragments : fragments.slice(0, 1);
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const joined = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    joined.set(new Uint8Array(part), at);
    at += part.byteLength;
  }
  return decodePicture(joined, "image/jpeg");
}
