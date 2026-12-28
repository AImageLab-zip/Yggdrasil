import { StackViewer } from "@yggdrasil/cornerstone";
import { acceptRules } from "@yggdrasil/ingest/accept";
import type { DeidCatalog, ModalityPlugin } from "@yggdrasil/plugin-api";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import deid from "../deid.json" with { type: "json" };
import descriptor from "../descriptor.json" with { type: "json" };
import { ULTRASOUND_INGEST } from "./ingest.ts";
import { ultrasoundSamples } from "./sample.ts";

/**
 * `ygg.ultrasound@1`: ultrasound stills and cine loops (spec §5), from DICOM (Modality US,
 * single and multi-frame) and MP4 or WebM. The cine player is the stack viewer with the video
 * player's bar: a multi-frame instance plays at its Frame Time, and shapes inside a
 * calibrated ultrasound region measure in millimetres.
 */
export const ultrasound: ModalityPlugin = {
  descriptor: descriptor as ModalityDescriptor,
  messageIds: { name: "modality.ultrasound.name", description: "modality.ultrasound.description" },
  deid: deid as DeidCatalog,
  accept: acceptRules(ULTRASOUND_INGEST),
  ingest: () =>
    new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "ygg.ultrasound ingest",
    }),
  viewers: { cine: StackViewer },
  previewSamples: ultrasoundSamples,
};
