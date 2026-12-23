/**
 * Step 7, members (spec §8, §11 step 7): the members page's invite flow and table. An end-to-end
 * encrypted project needs at least two admins holding its key and becomes active once they do; a
 * server-encrypted one is active from its creation. Split tasks
 * show how their items would be shared among the annotators.
 */
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { InviteDialog } from "../people/dialogs.tsx";
import { MembersPanel } from "../people/panels.tsx";
import { useEncryption, waitsForPeople } from "../projects/encryption.ts";
import { HelpTip, Notice, type WizardState } from "./parts.tsx";
import { SplitPreview } from "./SplitPreview.tsx";

const messages = defineMessages({
  line: {
    id: "wizard.members.line",
    defaultMessage: "Invite now or after publishing.",
  },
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
  active: {
    id: "wizard.members.active",
    defaultMessage: "Two admins have access: the project is active.",
  },
});

export function MembersStep({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const { project } = wizard;
  const waits = waitsForPeople(useEncryption(project));
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 text-sm text-fg-muted">
          <FormattedMessage {...messages.line} />
        </p>
        <HelpTip topic={intl.formatMessage(messages.topic)}>
          <FormattedMessage {...(waits ? messages.why : messages.whyOpen)} />
        </HelpTip>
        <div className="flex-1" />
        <InviteDialog project={project} />
      </div>
      {waits && project.status === "active" ? (
        <Notice tone="ok" guide="wizard-active">
          <FormattedMessage {...messages.active} />
        </Notice>
      ) : null}
      <MembersPanel project={project} />
      <SplitPreview wizard={wizard} />
    </div>
  );
}
