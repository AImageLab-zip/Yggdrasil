import { Button } from "@yggdrasil/ui";
import { EyeOff } from "lucide-react";
import { defineMessages, FormattedMessage } from "react-intl";

const messages = defineMessages({
  unread: {
    id: "anonymize.unread",
    defaultMessage:
      "Parts of this picture are covered, and this app could not read which. The picture is not shown.",
  },
  retry: { id: "anonymize.retry", defaultMessage: "Try again" },
});

/** In the place of a picture whose covered parts are not known. */
export function CoversUnread({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
      data-guide="covers-unread"
    >
      <EyeOff aria-hidden className="size-5 text-fg-muted" />
      <p role="alert" className="max-w-sm text-sm text-fg-muted">
        <FormattedMessage {...messages.unread} />
      </p>
      <Button onPress={onRetry}>
        <FormattedMessage {...messages.retry} />
      </Button>
    </div>
  );
}
