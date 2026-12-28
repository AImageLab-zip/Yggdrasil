/** The five levels a confidence question starts with (manifest `confidenceOf`). */
import { defineMessages } from "react-intl";

/** What each says, from least sure. */
export const confidenceLevels = defineMessages({
  1: { id: "wizard.tasks.confidence.level1", defaultMessage: "Very unsure" },
  2: { id: "wizard.tasks.confidence.level2", defaultMessage: "Unsure" },
  3: { id: "wizard.tasks.confidence.level3", defaultMessage: "Neither sure nor unsure" },
  4: { id: "wizard.tasks.confidence.level4", defaultMessage: "Sure" },
  5: { id: "wizard.tasks.confidence.level5", defaultMessage: "Very sure" },
});
