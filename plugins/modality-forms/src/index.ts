import type { ModalityPlugin } from "@yggdrasil/plugin-api";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import descriptor from "../descriptor.json" with { type: "json" };

/** `ygg.forms@1`: projects without images, only clinical forms and patient- and study-level tasks (spec §5). */
export const forms: ModalityPlugin = {
  descriptor: descriptor as ModalityDescriptor,
  messageIds: { name: "modality.forms.name", description: "modality.forms.description" },
};
