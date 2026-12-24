/**
 * Reads a decrypted NIfTI or NRRD file off the main thread (`volumeFile.ts`). The plaintext
 * arrives and the voxels leave as transferred buffers, never copied by structured clone.
 */
import {
  outOfMemory,
  readVolumeFile,
  type VolumeData,
  VolumeFileError,
  voxelRange,
} from "./volumeFile.ts";

export interface VolumeRequest {
  readonly bytes: ArrayBuffer;
  readonly format: string;
  /** The 3D volume of a 4D NIfTI file to read (volume-v1.md §7); the first by default. */
  readonly volume?: number;
}

export type VolumeReply =
  | {
      readonly ok: true;
      readonly volume: VolumeData;
      readonly range: [number, number];
      /** The 1st to 99th percentile of the values (`voxelRange`). */
      readonly window: [number, number];
      /** The voxels read as Hounsfield units (`voxelRange`). */
      readonly hounsfield: boolean;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

self.onmessage = async ({ data }: MessageEvent<VolumeRequest>) => {
  let reply: VolumeReply;
  try {
    const volume = await readVolumeFile(new Uint8Array(data.bytes), data.format, {
      volume: data.volume,
    });
    reply = { ok: true, volume, ...voxelRange(volume.scalars) };
  } catch (error) {
    reply = {
      ok: false,
      code:
        error instanceof VolumeFileError ? error.code : outOfMemory(error) ? "memory" : "format",
      message: String(error),
    };
  }
  self.postMessage(reply, { transfer: reply.ok ? [reply.volume.scalars.buffer] : [] });
};
