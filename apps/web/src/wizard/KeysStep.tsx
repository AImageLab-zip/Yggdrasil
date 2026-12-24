/**
 * Step 2, encryption (spec §8, §11 step 2). It was chosen when the project was created: the page
 * says what it is. An end-to-end encrypted project's admin first declares that its data is lost if
 * every admin loses access, recorded in the audit chain; its key is then made by itself. A
 * server-encrypted project asks nothing. An open project's admin may make it a demo project
 * (spec §9), and stop it being one, and choose the tasks whose annotations its visitors see.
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
import { declare, useDeclaration, useProjectKey } from "./setup.ts";

const messages = defineMessages({
  declarationTitle: { id: "wizard.keys.declarationTitle", defaultMessage: "Declaration" },
  declarationText: {
    id: "wizard.keys.declarationText",
    defaultMessage: "Recorded with your account and the time.",
  },
  unrecoverable: {
    id: "wizard.keys.unrecoverable",
    defaultMessage:
      "If every admin of this project loses their password and all their devices, nobody can recover the data, not even the operator.",
  },
  record: { id: "wizard.keys.record", defaultMessage: "Record the declaration" },
  keysTitle: { id: "wizard.keys.keysTitle", defaultMessage: "Encryption" },
  making: { id: "wizard.keys.making", defaultMessage: "Setting up the encryption…" },
  retry: { id: "wizard.keys.retry", defaultMessage: "Try again" },
  declareFirst: {
    id: "wizard.keys.declareFirst",
    defaultMessage: "It is set up as soon as the declaration is recorded.",
  },
});

const declaredMessage = defineMessage<{ who: string; when: Date }>({
  id: "wizard.keys.declared",
  defaultMessage: "Declaration recorded by {who} on {when, date, medium} at {when, time, short}.",
});

const youMessage = defineMessage({ id: "wizard.keys.you", defaultMessage: "you" });
const anotherAdminMessage = defineMessage({
  id: "wizard.keys.anotherAdmin",
  defaultMessage: "another admin",
});

/** What the admin of an end-to-end encrypted project declares before it has a key; else nothing. */
export function Declaration({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { project } = wizard;
  const { event, isPending, error } = useDeclaration(project);
  const { data: me } = useQuery(meQuery);
  const [unrecoverable, setUnrecoverable] = useState(false);
  const record = useMutation({ mutationFn: () => declare(queryClient, project) });
  if (project.encryption !== "e2e") return null;
  return (
    <Section
      title={intl.formatMessage(messages.declarationTitle)}
      guide="wizard-declaration"
      help={<FormattedMessage {...messages.declarationText} />}
    >
      <Checkbox
        isSelected={!!event || unrecoverable}
        onChange={setUnrecoverable}
        isDisabled={!!event}
        data-guide="declare-unrecoverable"
      >
        <FormattedMessage {...messages.unrecoverable} />
      </Checkbox>
      <Failure error={error ?? record.error} />
      {event ? (
        <Notice tone="ok" guide="declaration-recorded">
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
          isDisabled={!unrecoverable || isPending}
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
      <Declaration wizard={wizard} />
      <ProjectKey wizard={wizard} />
    </div>
  );
}
