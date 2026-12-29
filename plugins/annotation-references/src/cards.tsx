/** Each type's row and "How it works" card in the project set-up (plugin API 1.19.0). */
import type { TypeCard } from "@yggdrasil/plugin-api";
import { defineMessages } from "react-intl";

const m = defineMessages({
  termTitle: {
    id: "annotationType.references.term.title",
    defaultMessage: "A coded term",
  },
  termHow: {
    id: "annotationType.references.term.how",
    defaultMessage:
      "Search a list of coded terms you give, such as SNOMED CT or RadLex, and pick one.",
  },
  termData: {
    id: "annotationType.references.term.data",
    defaultMessage: "You get the term with its code, so your data matches other datasets.",
  },
  attachmentTitle: {
    id: "annotationType.references.attachment.title",
    defaultMessage: "An attached file",
  },
  attachmentHow: {
    id: "annotationType.references.attachment.how",
    defaultMessage: "Attach a file to the item, such as a PDF.",
  },
  attachmentData: {
    id: "annotationType.references.attachment.data",
    defaultMessage: "You get the file with the item, encrypted like the images.",
  },
});

export const cards = {
  term: {
    group: "question",
    title: m.termTitle,
    how: m.termHow,
    data: m.termData,
  },
  attachment: {
    group: "question",
    title: m.attachmentTitle,
    how: m.attachmentHow,
    data: m.attachmentData,
  },
} satisfies Record<string, TypeCard>;
