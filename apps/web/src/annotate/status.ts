/** How an annotation's status reads and looks, wherever the panel shows it. */
import type { BadgeTone } from "@yggdrasil/ui";
import { defineMessages } from "react-intl";
import type { AnnotationStatus } from "./api.ts";

export const statusMessages = defineMessages<AnnotationStatus>({
  draft: { id: "annotate.status.draft", defaultMessage: "Draft" },
  submitted: { id: "annotate.status.submitted", defaultMessage: "Submitted" },
  proposal: { id: "annotate.status.proposal", defaultMessage: "Proposal" },
});

export const statusTones: Record<AnnotationStatus, BadgeTone> = {
  draft: "neutral",
  submitted: "info",
  proposal: "model",
};
