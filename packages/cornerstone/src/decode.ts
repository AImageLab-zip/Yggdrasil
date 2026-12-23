/**
 * PNG and JPEG decoding from memory (`docs/architecture.md` §11). `createImageBitmap` and `<img>`
 * need a Blob or a URL for encoded bytes, which plaintext may never become (§4.7), so images go
 * through WebCodecs' `ImageDecoder`, which takes the ArrayBuffer itself. The decoded frame is
 * drawn on an OffscreenCanvas to read its pixels; canvases may hold plaintext. A canvas holds 8
 * bits per sample, so 16-bit PNGs are decoded by `png.ts` instead, at full depth.
 *
 * Where the browser has no `ImageDecoder`, PNGs are decoded by `png.ts` and JPEGs by
 * libjpeg-turbo, the WASM codec the DICOM image loader decodes JPEG Baseline frames with, in its
 * decode worker: the same pixels, still from memory. HEIC photos are decoded by libheif
 * (`@yggdrasil/deid/heic-decode`) in every browser.
 */
import { getWebWorkerManager } from "@cornerstonejs/core";
import { decodeHeic } from "@yggdrasil/deid/heic-decode";
import { checkImageSize } from "./imageSize.ts";
import { decodePng8, decodePng16, isPng16 } from "./png.ts";

export interface DecodedImage {
  readonly width: number;
  readonly height: number;
  /**
   * Row-major samples: one per pixel (grey) or three (RGB); 16 bits for grey images of 16-bit
   * PNGs, 8 otherwise.
   */
  readonly pixels: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;
  readonly samples: 1 | 3;
}

export async function decodeImage(
  bytes: Uint8Array<ArrayBuffer>,
  mediaType: string,
): Promise<DecodedImage> {
  if (mediaType === "image/png" && isPng16(bytes)) return decodePng16(bytes);
  // HEIC: libheif, with the picture's rotation, mirror and crop applied.
  if (mediaType === "image/heic") {
    const { width, height, rgba } = await decodeHeic(bytes);
    return pixelsFromRgba(rgba, width, height);
  }
  if (typeof ImageDecoder === "undefined") {
    if (mediaType === "image/png") {
      const { width, height, rgba } = await decodePng8(bytes);
      return pixelsFromRgba(rgba, width, height);
    }
    if (mediaType === "image/jpeg") return decodeJpeg(bytes);
    throw new Error(`no decoder for ${mediaType}`);
  }
  const decoder = new ImageDecoder({ data: bytes, type: mediaType, preferAnimation: false });
  try {
    const { image } = await decoder.decode({ frameIndex: 0 });
    try {
      const width = image.displayWidth;
      const height = image.displayHeight;
      checkImageSize(width, height);
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("no 2D context to read the decoded image");
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, width, height);
      return pixelsFromRgba(data, width, height);
    } finally {
      image.close();
    }
  } finally {
    decoder.close();
  }
}

/** What the DICOM image loader's decode task gives back for a JPEG Baseline frame. */
interface DecodedFrame {
  readonly pixelData: Uint8Array;
  readonly columns: number;
  readonly rows: number;
  readonly componentsPerPixel: number;
}

/**
 * A JPEG decoded by libjpeg-turbo in the DICOM image loader's decode worker (the task its own
 * JPEG Baseline frames go to): grey or YCbCr pictures, baseline or progressive, come back as grey
 * or interleaved RGB samples. Other component counts (CMYK) are refused.
 */
async function decodeJpeg(bytes: Uint8Array<ArrayBuffer>): Promise<DecodedImage> {
  const frame = (await getWebWorkerManager().executeTask("dicomImageLoader", "decodeTask", {
    imageFrame: { bitsAllocated: 8, pixelRepresentation: 0, photometricInterpretation: "RGB" },
    transferSyntax: "1.2.840.10008.1.2.4.50",
    pixelData: bytes,
    options: { preScale: { enabled: false } },
    decodeConfig: {},
  })) as DecodedFrame;
  const { pixelData, columns: width, rows: height, componentsPerPixel } = frame;
  if (componentsPerPixel !== 1 && componentsPerPixel !== 3) {
    throw new Error(`a JPEG of ${componentsPerPixel} components is not one the viewer decodes`);
  }
  if (pixelData.length !== width * height * componentsPerPixel) {
    throw new Error("the decoded JPEG does not have the size it declares");
  }
  return pixelsFrom(pixelData, width, height, componentsPerPixel);
}

/**
 * Drops alpha, and keeps one sample per pixel when every pixel is grey (radiographs exported
 * as PNG or JPEG), so window/level works on them as on monochrome DICOM.
 */
export function pixelsFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): DecodedImage {
  return pixelsFrom(rgba, width, height, 4);
}

/** {@link pixelsFromRgba} for `channels` samples per pixel: 1 (grey), 3 (RGB) or 4 (RGBA). */
function pixelsFrom(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  channels: number,
): DecodedImage {
  const count = width * height;
  let grey = true;
  for (let i = 0; i < count && grey && channels >= 3; i++) {
    const r = data[channels * i];
    grey = r === data[channels * i + 1] && r === data[channels * i + 2];
  }
  if (grey) {
    const pixels = new Uint8Array(count);
    for (let i = 0; i < count; i++) pixels[i] = data[channels * i] ?? 0;
    return { width, height, pixels, samples: 1 };
  }
  const pixels = new Uint8Array(count * 3);
  for (let i = 0; i < count; i++) {
    pixels[3 * i] = data[channels * i] ?? 0;
    pixels[3 * i + 1] = data[channels * i + 1] ?? 0;
    pixels[3 * i + 2] = data[channels * i + 2] ?? 0;
  }
  return { width, height, pixels, samples: 3 };
}
