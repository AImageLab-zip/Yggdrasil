/**
 * Reads a decrypted labelmap, or writes a large one, off the main thread (`labelmapFile.ts`, review finding L4): one
 * hostile mask fails this worker, not the workspace. The plaintext arrives and the voxels leave as
 * transferred buffers, never copied by structured clone.
 */
import {
  LabelmapFileError,
  type LabelmapReply,
  type LabelmapRequest,
  readLabelmap,
  writeLabelmap,
} from "./labelmapFile.ts";

self.onmessage = async ({ data }: MessageEvent<LabelmapRequest>) => {
  let reply: LabelmapReply;
  try {
    reply =
      "write" in data
        ? { ok: true, file: await writeLabelmap(data.write) }
        : { ok: true, labelmap: await readLabelmap(new Uint8Array(data.bytes), data.target) };
  } catch (error) {
    reply = {
      ok: false,
      code: error instanceof LabelmapFileError ? error.code : "format",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  const sent = !reply.ok ? [] : [("file" in reply ? reply.file : reply.labelmap.voxels).buffer];
  self.postMessage(reply, { transfer: sent });
};
