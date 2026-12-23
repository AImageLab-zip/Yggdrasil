/**
 * The Console of a superadmin whose second sign-in step was turned on with nothing but the mailbox
 * behind it, once their time is over (spec §9): how to show it is theirs, in its place.
 */
import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@yggdrasil/ui";
import { defineMessages, FormattedMessage } from "react-intl";
import { ProveSecondStep } from "../auth/ProveSecondStep.tsx";
import { meQuery } from "../auth/session.ts";

const messages = defineMessages({
  title: { id: "consoleWaits.title", defaultMessage: "Confirm it's you to open the Console" },
});

export function ConsoleWaits() {
  const { data: me } = useQuery(meQuery);
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4" data-guide="console-waits">
      <PageHeader title={<FormattedMessage {...messages.title} />} />
      {me && <ProveSecondStep me={me} heading="h2" />}
    </div>
  );
}
