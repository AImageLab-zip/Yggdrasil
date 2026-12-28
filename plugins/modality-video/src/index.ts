import { StackViewer } from "@yggdrasil/cornerstone";
import { acceptRules } from "@yggdrasil/ingest/accept";
import type { DeidCatalog, ModalityPlugin } from "@yggdrasil/plugin-api";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import deid from "../deid.json" with { type: "json" };
import descriptor from "../descriptor.json" with { type: "json" };
import { VIDEO_INGEST } from "./ingest.ts";
import { videoSamples } from "./sample.ts";

/**
 * `ygg.video@1`: endoscopy, laparoscopy and surgical videos from MP4 and WebM (spec §5).
 * The player is the stack viewer showing the video's frames, decoded with WebCodecs.
 */
export const video: ModalityPlugin = {
  descriptor: descriptor as ModalityDescriptor,
  messageIds: { name: "modality.video.name", description: "modality.video.description" },
  deid: deid as DeidCatalog,
  accept: acceptRules(VIDEO_INGEST),
  ingest: () =>
    new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "ygg.video ingest",
    }),
  viewers: { player: StackViewer },
  previewSamples: videoSamples,
};
