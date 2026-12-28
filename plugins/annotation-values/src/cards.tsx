/** Each type's row and "How it works" card in the project set-up (plugin API 1.19.0). */
import type { TypeCard } from "@yggdrasil/plugin-api";
import { defineMessages } from "react-intl";

const m = defineMessages({
  numberTitle: {
    id: "annotationType.values.number.title",
    defaultMessage: "A number, typed in",
  },
  numberHow: {
    id: "annotationType.values.number.how",
    defaultMessage: "Type a number, with the unit and the range you set.",
  },
  numberData: {
    id: "annotationType.values.number.data",
    defaultMessage: "You get a number for each item, and the agreement between readers.",
  },
  textTitle: {
    id: "annotationType.values.text.title",
    defaultMessage: "Free text",
  },
  textHow: {
    id: "annotationType.values.text.how",
    defaultMessage:
      "Write a comment or a short report. Where this installation has dictation, they can speak it.",
  },
  textData: {
    id: "annotationType.values.text.data",
    defaultMessage: "You get the text of each reader.",
  },
});

export const cards = {
  number: {
    group: "measure",
    title: m.numberTitle,
    how: m.numberHow,
    data: m.numberData,
  },
  text: {
    group: "question",
    title: m.textTitle,
    how: m.textHow,
    data: m.textData,
  },
} satisfies Record<string, TypeCard>;
