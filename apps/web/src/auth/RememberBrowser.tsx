/** "Remember this browser", beside the code that signs in: the emailed one or the app's. */
import { Checkbox } from "@yggdrasil/ui";
import { useId } from "react";
import { defineMessages, FormattedMessage } from "react-intl";

const messages = defineMessages({
  remember: { id: "emailCode.remember", defaultMessage: "Remember this browser" },
  rememberHint: {
    id: "emailCode.rememberHint",
    defaultMessage: "Untick on a shared computer: you are signed out when the browser closes.",
  },
});

export function RememberBrowser({
  isSelected,
  onChange,
}: {
  isSelected: boolean;
  onChange: (remember: boolean) => void;
}) {
  const hint = useId();
  return (
    <div className="flex flex-col gap-1">
      <Checkbox
        isSelected={isSelected}
        onChange={onChange}
        aria-describedby={hint}
        data-guide="remember-browser"
      >
        <FormattedMessage {...messages.remember} />
      </Checkbox>
      <p id={hint} className="ps-6 text-xs text-fg-muted">
        <FormattedMessage {...messages.rememberHint} />
      </p>
    </div>
  );
}
