/**
 * Catalog entries of models that do not exist, for the tests and the assistant's benchmark: no
 * real model, of this installation or any other, is named in the code. Never imported by the app.
 */
import type { ProcessorDescriptor } from "@yggdrasil/specs";
import type { OfferedProcessor } from "./catalog.ts";

let made = 0;
/** A catalog entry of an invented model: by default a mask of volumes, made by itself. */
export function inventedModel(
  over: Partial<ProcessorDescriptor> & { labels?: string[]; labelNames?: Record<string, string> },
  more: Partial<OfferedProcessor> = {},
): OfferedProcessor {
  const { labels, labelNames, ...descriptor } = over;
  return {
    id: `00000000-0000-4000-8000-${String(++made).padStart(12, "0")}`,
    parsed: {
      descriptor: {
        id: `org.example.model-${made}`,
        version: "1.0.0",
        name: "Invented",
        inputs: { level: "series", modalities: ["ygg.volume@1"] },
        outputs: [
          {
            id: "mask",
            type: "ygg.segmentation.labelmap@1",
            ...(labels && { labels, labelNames }),
          },
        ],
        triggers: ["on-upload"],
        access: "per-job",
        ...descriptor,
      } as unknown as ProcessorDescriptor,
      bytes: new Uint8Array(),
      sha256: new Uint8Array(),
    } as OfferedProcessor["parsed"],
    image: null,
    note: null,
    publicKeys: { x25519: "x", ed25519: "e" },
    ...more,
  };
}
