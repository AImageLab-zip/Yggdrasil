/** Each type's row and "How it works" card in the project set-up (plugin API 1.19.0). */
import type { TypeCard } from "@yggdrasil/plugin-api";
import { defineMessages } from "react-intl";

const m = defineMessages({
  singleTitle: {
    id: "annotationType.classification.single.title",
    defaultMessage: "One answer from a list",
  },
  singleHow: {
    id: "annotationType.classification.single.how",
    defaultMessage: "Pick one of the answers you write, with a click or a number key.",
  },
  singleData: {
    id: "annotationType.classification.single.data",
    defaultMessage: "You get one category for each item, and the agreement between readers.",
  },
  multiTitle: {
    id: "annotationType.classification.multi.title",
    defaultMessage: "Several answers from a list",
  },
  multiHow: {
    id: "annotationType.classification.multi.how",
    defaultMessage: "Tick every answer that applies, such as the findings present in an X-ray.",
  },
  multiData: {
    id: "annotationType.classification.multi.data",
    defaultMessage: "You get yes or no for each answer of the list.",
  },
  booleanTitle: {
    id: "annotationType.classification.boolean.title",
    defaultMessage: "Yes or no",
  },
  booleanHow: {
    id: "annotationType.classification.boolean.how",
    defaultMessage: "Answer one question, such as “Is the image good enough to read?”.",
  },
  booleanData: {
    id: "annotationType.classification.boolean.data",
    defaultMessage:
      "You get yes or no for each item. Another question can appear only after a yes.",
  },
  ordinalTitle: {
    id: "annotationType.classification.ordinal.title",
    defaultMessage: "Grade on a scale",
  },
  ordinalHow: {
    id: "annotationType.classification.ordinal.how",
    defaultMessage:
      "Pick one level of an ordered scale, such as BI-RADS or image quality from 1 to 5.",
  },
  ordinalData: {
    id: "annotationType.classification.ordinal.data",
    defaultMessage: "You get a level for each item; two readers one level apart count as close.",
  },
});

export const cards = {
  single: {
    group: "question",
    title: m.singleTitle,
    how: m.singleHow,
    data: m.singleData,
  },
  multi: {
    group: "question",
    title: m.multiTitle,
    how: m.multiHow,
    data: m.multiData,
  },
  boolean: {
    group: "question",
    title: m.booleanTitle,
    how: m.booleanHow,
    data: m.booleanData,
  },
  ordinal: {
    group: "question",
    title: m.ordinalTitle,
    how: m.ordinalHow,
    data: m.ordinalData,
  },
} satisfies Record<string, TypeCard>;
