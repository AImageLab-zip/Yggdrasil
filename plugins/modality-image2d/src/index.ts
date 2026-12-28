import { SideBySideViewer, StackViewer, sideBySideSuits } from "@yggdrasil/cornerstone";
import { acceptRules } from "@yggdrasil/ingest/accept";
import type { DeidCatalog, ModalityPlugin } from "@yggdrasil/plugin-api";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import deid from "../deid.json" with { type: "json" };
import descriptor from "../descriptor.json" with { type: "json" };
import { IMAGE2D_INGEST } from "./ingest.ts";
import { imageSamples } from "./sample.ts";

/** `ygg.image2d@1`: projection radiographs and clinical photos from DICOM, PNG, JPEG and HEIC (spec §5). */
export const image2d: ModalityPlugin = {
  descriptor: descriptor as ModalityDescriptor,
  messageIds: { name: "modality.image2d.name", description: "modality.image2d.description" },
  deid: deid as DeidCatalog,
  accept: acceptRules(IMAGE2D_INGEST),
  ingest: () =>
    new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "ygg.image2d ingest",
    }),
  viewers: { single: StackViewer, "side-by-side": SideBySideViewer },
  // Two to four pictures (a two-view mammogram) can also be shown side by side.
  layoutsFor: (assets) => (sideBySideSuits(assets) ? ["single", "side-by-side"] : ["single"]),
  previewSamples: imageSamples,
};
