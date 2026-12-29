import { SignalViewer } from "@yggdrasil/cornerstone";
import { acceptRules } from "@yggdrasil/ingest/accept";
import type { DeidCatalog, ModalityPlugin } from "@yggdrasil/plugin-api";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import deid from "../deid.json" with { type: "json" };
import descriptor from "../descriptor.json" with { type: "json" };
import { SIGNAL_INGEST } from "./ingest.ts";
import { signalSamples } from "./sample.ts";

/**
 * `ygg.signal@1`: physiological signals (spec §5) from DICOM waveforms, EDF and BDF files
 * and WFDB records. The waveform viewer draws their channels on a canvas; annotations are
 * intervals and point events in seconds (`ygg.signal.interval@1`, `ygg.signal.event@1`).
 */
export const signal: ModalityPlugin = {
  descriptor: descriptor as ModalityDescriptor,
  messageIds: { name: "modality.signal.name", description: "modality.signal.description" },
  deid: deid as DeidCatalog,
  accept: acceptRules(SIGNAL_INGEST),
  ingest: () =>
    new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "ygg.signal ingest",
    }),
  viewers: { waveform: SignalViewer },
  previewSamples: signalSamples,
};
