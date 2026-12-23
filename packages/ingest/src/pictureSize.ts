/** A picture file's size in pixels, read before it is decoded or uploaded. */
import { deidentifyHeic } from "@yggdrasil/deid";
import type { FileFormat } from "./accept.ts";

export interface PictureSize {
  readonly width: number;
  readonly height: number;
}

/** Reads the file's bytes `start` to `end`, fewer at its end. */
type Read = (start: number, end: number) => Promise<Uint8Array>;

const u16 = (bytes: Uint8Array, at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);

/** IHDR, always a PNG's first chunk. */
function pngSize(head: Uint8Array): PictureSize | undefined {
  if (head.length < 24) return undefined;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** A JPEG's frame header (SOF), reached segment by segment past its metadata. */
async function jpegSize(read: Read, size: number): Promise<PictureSize | undefined> {
  for (let at = 2; at + 9 <= size; ) {
    const segment = await read(at, at + 9);
    if (segment[0] !== 0xff) return undefined;
    const marker = segment[1] ?? 0;
    if (marker === 0xff)
      at += 1; // A fill byte.
    else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8))
      at += 2; // No length.
    else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: u16(segment, 7), height: u16(segment, 5) };
    } else if (marker === 0xda || marker === 0xd9) return undefined;
    else at += 2 + Math.max(2, u16(segment, 2));
  }
  return undefined;
}

/**
 * The size a PNG, JPEG or HEIC file states; undefined for other formats and for a file that does
 * not read (de-identification reports it). `head` holds the file's first bytes: a PNG needs no
 * more, a JPEG a few bytes per metadata segment, a HEIC the whole file.
 */
export async function pictureSize(
  format: FileFormat,
  file: Blob,
  head: Uint8Array,
): Promise<PictureSize | undefined> {
  const read: Read = async (start, end) =>
    end <= head.length
      ? head.subarray(start, end)
      : new Uint8Array(await file.slice(start, end).arrayBuffer());
  try {
    if (format === "png") return pngSize(head);
    if (format === "jpeg") return await jpegSize(read, file.size);
    if (format === "heic") {
      const { width, height } = deidentifyHeic(await read(0, file.size));
      return width && height ? { width, height } : undefined;
    }
  } catch {
    // Not a valid file of its format.
  }
  return undefined;
}
