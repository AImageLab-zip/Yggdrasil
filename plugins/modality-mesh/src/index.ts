import { MeshViewer } from "@yggdrasil/cornerstone";
import { acceptRules } from "@yggdrasil/ingest/accept";
import type { DeidCatalog, ModalityPlugin } from "@yggdrasil/plugin-api";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import deid from "../deid.json" with { type: "json" };
import descriptor from "../descriptor.json" with { type: "json" };
import { MESH_INGEST } from "./ingest.ts";
import { meshSamples } from "./sample.ts";

/**
 * `ygg.mesh@1`: surface meshes (spec §5) from STL, PLY and OBJ files. The mesh viewer
 * draws them in 3D; landmarks are points on the surface and regions sets of its vertices (`mesh`
 * selectors).
 */
export const mesh: ModalityPlugin = {
  descriptor: descriptor as ModalityDescriptor,
  messageIds: { name: "modality.mesh.name", description: "modality.mesh.description" },
  deid: deid as DeidCatalog,
  accept: acceptRules(MESH_INGEST),
  ingest: () =>
    new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "ygg.mesh ingest",
    }),
  viewers: { mesh: MeshViewer },
  previewSamples: meshSamples,
};
