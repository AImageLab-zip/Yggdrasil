/**
 * Step 2, declarations and encryption (spec §7, §8, §11 step 2): the anonymization declaration and,
 * in an end-to-end encrypted project, the acknowledgement that its data is lost if every admin
 * loses access, recorded in the audit chain. The encryption itself was chosen when the project was
 * created: the page says what it is, and an end-to-end encrypted project's key is made by itself
 * once the declarations are in. An open project's admin may make it a demo project (spec §9), and
 * stop it being one, and choose the tasks whose annotations its visitors see.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox } from "@yggdrasil/ui";
import { RotateCcw, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import { DemoChoice, PublicTasksChoice } from "../projects/demo.tsx";
import { EncryptionNote } from "../projects/ProjectBadges.tsx";
import { Failure, Notice, Section, type WizardState } from "./parts.tsx";
import { declarationsQuery, declare, useProjectKey } from "./setup.ts";

const messages = defineMessages({
  declarationsTitle: { id: "wizard.keys.declarationsTitle", defaultMessage: "Declarations" },
  declarationsText: {
    id: "wizard.keys.declarationsText",
    defaultMessage:
      "Recorded with your account and the time. Nobody checks the anonymization for you: the files are encrypted before they leave the browser.",
  },
  anonymization: {
    id: "wizard.keys.anonymization",
    defaultMessage:
      "I declare that only properly anonymized data will be distributed through this project. Identifying content in the pixels (burned-in text, faces, name tags) is the admins' responsibility.",
  },
  unrecoverable: {
    id: "wizard.keys.unrecoverable",
    defaultMessage:
      "If every admin of this project loses their password and all their devices, nobody can recover the data, not even the operator.",
  },
  record: { id: "wizard.keys.record", defaultMessage: "Record declarations" },
  keysTitle: { id: "wizard.keys.keysTitle", defaultMessage: "Encryption" },
  making: { id: "wizard.keys.making", defaultMessage: "Setting up the encryption…" },
  retry: { id: "wizard.keys.retry", defaultMessage: "Try again" },
  declareFirst: {
    id: "wizard.keys.declareFirst",
    defaultMessage: "It is set up as soon as the declarations are recorded.",
  },
});

const declaredMessage = defineMessage<{ who: string; when: Date }>({
  id: "wizard.keys.declared",
  defaultMessage: "Declarations recorded by {who} on {when, date, medium} at {when, time, short}.",
});

const youMessage = defineMessage({ id: "wizard.keys.you", defaultMessage: "you" });
const anotherAdminMessage = defineMessage({
  id: "wizard.keys.anotherAdmin",
  defaultMessage: "another admin",
});

export function Declarations({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { project } = wizard;
  const declared = useQuery(declarationsQuery(project.id));
  // What an end-to-end encrypted project's admins alone can lose.
  const losable = project.encryption === "e2e";
  const { data: me } = useQuery(meQuery);
  const [anonymization, setAnonymization] = useState(false);
  const [unrecoverable, setUnrecoverable] = useState(false);
  const record = useMutation({ mutationFn: () => declare(queryClient, project) });
  const event = declared.data;
  return (
    <Section
      title={intl.formatMessage(messages.declarationsTitle)}
      guide="wizard-declarations"
      help={<FormattedMessage {...messages.declarationsText} />}
    >
      <Checkbox
        isSelected={!!event || anonymization}
        onChange={setAnonymization}
        isDisabled={!!event}
        data-guide="declare-anonymization"
      >
        <FormattedMessage {...messages.anonymization} />
      </Checkbox>
      {losable && (
        <Checkbox
          isSelected={!!event || unrecoverable}
          onChange={setUnrecoverable}
          isDisabled={!!event}
          data-guide="declare-unrecoverable"
        >
          <FormattedMessage {...messages.unrecoverable} />
        </Checkbox>
      )}
      <Failure error={declared.error ?? record.error} />
      {event ? (
        <Notice tone="ok" guide="declarations-recorded">
          <FormattedMessage
            {...declaredMessage}
            values={{
              who: intl.formatMessage(event.actorId === me?.id ? youMessage : anotherAdminMessage),
              when: new Date(event.occurredAt),
            }}
          />
        </Notice>
      ) : (
        <Button
          variant="primary"
          className="self-start"
          isDisabled={!anonymization || (losable && !unrecoverable) || declared.isPending}
          isPending={record.isPending}
          onPress={() => record.mutate()}
        >
          <ShieldCheck aria-hidden />
          <FormattedMessage {...messages.record} />
        </Button>
      )}
    </Section>
  );
}

/**
 * The project's encryption, which its creation decided (spec §8): what it is, and, until an
 * end-to-end encrypted project has its key, how that stands. Nothing to choose or turn on.
 */
export function ProjectKey({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const { project } = wizard;
  const key = useProjectKey(project, wizard.declared);
  return (
    <Section title={intl.formatMessage(messages.keysTitle)} guide="wizard-project-key">
      <EncryptionNote project={project} />
      {key.done ? (
        <>
          <DemoChoice project={project} />
          <PublicTasksChoice project={project} />
        </>
      ) : key.error ? (
        <div className="flex flex-col items-start gap-2">
          <Failure error={key.error} />
          <Button onPress={key.retry} data-guide="project-key-retry">
            <RotateCcw aria-hidden />
            <FormattedMessage {...messages.retry} />
          </Button>
        </div>
      ) : (
        <p role="status" className="text-sm text-fg-muted" data-guide="project-key-state">
          <FormattedMessage {...(key.making ? messages.making : messages.declareFirst)} />
        </p>
      )}
    </Section>
  );
}

export function KeysStep({ wizard }: { wizard: WizardState }) {
  return (
    <div className="flex flex-col gap-4">
      <Declarations wizard={wizard} />
      <ProjectKey wizard={wizard} />
    </div>
  );
}
