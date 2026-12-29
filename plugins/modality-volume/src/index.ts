import { StackViewer, VolumeViewer } from "@yggdrasil/cornerstone";
import { acceptRules } from "@yggdrasil/ingest/accept";
import type { DeidCatalog, HangingProtocol, ModalityPlugin } from "@yggdrasil/plugin-api";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import deid from "../deid.json" with { type: "json" };
import descriptor from "../descriptor.json" with { type: "json" };
import { VOLUME_INGEST } from "./ingest.ts";
import { volumeSamples } from "./sample.ts";

/** One plane per cell, the four sequences of a brain MRI study, navigation linked (spec §5). */
const BRAIN_MRI: HangingProtocol = {
  rows: 2,
  columns: 2,
  linked: true,
  cells: ["t1", "t1c", "t2", "flair"].map((sequence) => ({ sequence, layout: "plane" })),
};

/** `ygg.volume@1`: CT, MRI, CBCT and PET/CT volumes from DICOM, NIfTI and NRRD (spec §5). */
export const volume: ModalityPlugin = {
  descriptor: descriptor as ModalityDescriptor,
  messageIds: { name: "modality.volume.name", description: "modality.volume.description" },
  deid: deid as DeidCatalog,
  accept: acceptRules(VOLUME_INGEST),
  ingest: () =>
    new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "ygg.volume ingest",
    }),
  viewers: {
    mpr: VolumeViewer,
    stack: StackViewer,
    plane: VolumeViewer,
    "mpr-3d": VolumeViewer,
    "3d": VolumeViewer,
  },
  // The stack viewer shows DICOM slices; a NIfTI or NRRD file is one volume it cannot page through.
  layoutsFor: (assets) =>
    (descriptor.layouts ?? []).filter(
      (layout) => layout !== "stack" || assets.every(({ meta }) => meta.format === "dicom"),
    ),
  previewSamples: volumeSamples,
  hangingProtocols: {
    single: { rows: 1, columns: 1, cells: [{}] },
    "t1-t1c-t2-flair": BRAIN_MRI,
  },
};
