import { SlideViewer } from "@yggdrasil/cornerstone";
import { acceptRules } from "@yggdrasil/ingest/accept";
import type { DeidCatalog, ModalityPlugin } from "@yggdrasil/plugin-api";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import deid from "../deid.json" with { type: "json" };
import descriptor from "../descriptor.json" with { type: "json" };
import { SLIDE_INGEST } from "./ingest.ts";
import { slideSamples } from "./sample.ts";

/**
 * `ygg.slide@1`: whole-slide images of pathology (spec §5) from tiled pyramidal TIFF files
 * (Aperio SVS, OME-TIFF). The slide viewer reads the tiles it shows by range; shapes are drawn in
 * level-0 pixels (`slide` selectors).
 */
export const slide: ModalityPlugin = {
  descriptor: descriptor as ModalityDescriptor,
  messageIds: { name: "modality.slide.name", description: "modality.slide.description" },
  deid: deid as DeidCatalog,
  accept: acceptRules(SLIDE_INGEST),
  ingest: () =>
    new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "ygg.slide ingest",
    }),
  viewers: { slide: SlideViewer },
  previewSamples: slideSamples,
};
