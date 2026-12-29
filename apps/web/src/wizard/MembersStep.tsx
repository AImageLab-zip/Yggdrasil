/**
 * Step 7, members (spec §8, §11 step 7): the members page's invite flow and table. An end-to-end
 * encrypted project needs at least two admins holding its key and becomes active once they do; a
 * server-encrypted one is active from its creation.
 */
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { InviteDialog } from "../people/dialogs.tsx";
import { MembersPanel } from "../people/panels.tsx";
import { useEncryption, waitsForPeople } from "../projects/encryption.ts";
import { HelpTip, type WizardState } from "./parts.tsx";

const messages = defineMessages({
  topic: { id: "wizard.members.topic", defaultMessage: "Admins" },
  why: {
    id: "wizard.members.why",
    defaultMessage:
      "A project needs at least two admins. If every admin loses all their devices, nobody can recover the data, not even the operator. A second admin can also let back in members who started over.",
  },
  whyOpen: {
    id: "wizard.members.whyOpen",
    defaultMessage:
      "One admin is enough: the server lets people in, and back in, by itself. A second admin can manage the project when you cannot.",
  },
});

export function MembersStep({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const { project } = wizard;
  const waits = waitsForPeople(useEncryption(project));
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <HelpTip topic={intl.formatMessage(messages.topic)}>
          <FormattedMessage {...(waits ? messages.why : messages.whyOpen)} />
        </HelpTip>
        <InviteDialog project={project} />
      </div>
      <MembersPanel project={project} />
    </div>
  );
}
