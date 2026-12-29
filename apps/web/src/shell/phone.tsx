/**
 * What a phone may do (below Tailwind's `sm`): each route says it in `staticData.phone`, inherited
 * by its children. `full` pages work as on a desktop (Home, the workspace for viewing, Account,
 * emails about updates);
 * `read` pages show without their editing controls (the project overview, Releases); every other
 * page shows `WiderScreen` instead of a squeezed editor.
 */
import { useMatches } from "@tanstack/react-router";
import { PageState } from "@yggdrasil/ui";
import { useMediaQuery } from "@yggdrasil/viewer-shell";
import { MonitorSmartphone } from "lucide-react";
import { defineMessages, FormattedMessage } from "react-intl";

export type PhoneScope = "full" | "read";

/** Below Tailwind's `sm` (40rem). */
export const SMALL_QUERY = "(max-width: 39.99rem)";

const messages = defineMessages({
  wider: { id: "shell.phone.wider", defaultMessage: "Open on a wider screen" },
});

/** Whether the window is a phone's. */
export function usePhone(): boolean {
  return useMediaQuery(SMALL_QUERY);
}

/**
 * The phone scope of the page on screen: the nearest route that declares one, `undefined` when
 * none does, and `"full"` outside the app's pages (the not-found state).
 */
export function usePhoneScope(): PhoneScope | undefined {
  return useMatches({
    select: (matches) => {
      if (!matches.some((match) => match.staticData.title)) return "full";
      return matches.findLast((match) => match.staticData.phone)?.staticData.phone;
    },
  });
}

/** On a phone, on a read-only page: its editing controls are hidden. */
export function usePhoneReadOnly(): boolean {
  const phone = usePhone();
  const scope = usePhoneScope();
  return phone && scope === "read";
}

/** What a page outside the phone's scope shows on a phone. */
export function WiderScreen() {
  return (
    <PageState
      icon={MonitorSmartphone}
      title={<FormattedMessage {...messages.wider} />}
      data-guide="wider-screen"
    />
  );
}
