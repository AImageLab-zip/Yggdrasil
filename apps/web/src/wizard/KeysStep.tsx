/**
 * Encryption (spec §8): what it is, which a superadmin chose when the project was created; there
 * is nothing to choose or turn on (`KeyMaker.tsx` makes the key). A server-encrypted project's
 * admin may make it a demo project (spec §9), and stop it being one, and choose the tasks whose
 * annotations its visitors see.
 */
import { defineMessages, useIntl } from "react-intl";
import { DemoChoice, PublicTasksChoice } from "../projects/demo.tsx";
import { EncryptionNote } from "../projects/ProjectBadges.tsx";
import { Section, type WizardState } from "./parts.tsx";

const messages = defineMessages({
  keysTitle: { id: "wizard.keys.keysTitle", defaultMessage: "Encryption" },
});

export function KeysStep({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const { project } = wizard;
  return (
    <Section title={intl.formatMessage(messages.keysTitle)} guide="wizard-project-key">
      <EncryptionNote project={project} />
      {project.open && (
        <>
          <DemoChoice project={project} />
          <PublicTasksChoice project={project} />
        </>
      )}
    </Section>
  );
}
