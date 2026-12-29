import { defineMessages, type IntlShape } from "react-intl";

const words = defineMessages({
  nearlyFull: { id: "admin.quota.nearlyFull", defaultMessage: "Nearly full" },
  full: { id: "admin.quota.full", defaultMessage: "Full" },
});

/**
 * The words a quota meter (`Meter` of `@yggdrasil/ui`) shows and announces beside its value from
 * 80 % of the quota (`warnLabel`) and at the quota (`errorLabel`).
 */
export function quotaWords(intl: IntlShape): { warnLabel: string; errorLabel: string } {
  return {
    warnLabel: intl.formatMessage(words.nearlyFull),
    errorLabel: intl.formatMessage(words.full),
  };
}
