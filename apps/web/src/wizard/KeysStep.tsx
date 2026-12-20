/**
 * Step 2, declarations and keys (spec §7, §8, §11 step 2): the anonymization declaration and the
 * acknowledgement that data is unrecoverable if every admin loses access, recorded in the audit
 * chain; then the project key pair, created in the crypto worker. Before the key exists, an admin
 * chooses who holds it, for good (spec §8): server-managed keys (an open project, the default since
 * the owner's decision of 28 Nov 2026) or end-to-end encryption. An open project's admin may then
 * make it a demo project (spec §9), and stop it being one, and choose the tasks whose annotations
 * its visitors see.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox } from "@yggdrasil/ui";
import { KeyRound, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Radio, RadioGroup } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { meQuery } from "../auth/session.ts";
import { DemoChoice, PublicTasksChoice } from "../projects/demo.tsx";
import { Failure, Notice, Section, type WizardState } from "./parts.tsx";
import { declarationsQuery, declare, escrowKeyQuery, keyProject } from "./setup.ts";

const messages = defineMessages({
  declarationsTitle: { id: "wizard.keys.declarationsTitle", defaultMessage: "Declarations" },
  declarationsText: {
    id: "wizard.keys.declarationsText",
    defaultMessage:
      "Required before encryption. Recorded with your account and the time. The server cannot verify anonymization: it sees only encrypted data.",
  },
  anonymization: {
    id: "wizard.keys.anonymization",
    defaultMessage:
      "I declare that only properly anonymized data will be distributed through this project. Identifying content in the pixels (burned-in text, faces, name tags) is the admins' responsibility.",
  },
  unrecoverable: {
    id: "wizard.keys.unrecoverable",
    defaultMessage:
      "If every admin of an end-to-end encrypted project loses their password and all their devices, nobody can recover the data, not even the operator.",
  },
  record: { id: "wizard.keys.record", defaultMessage: "Record declarations" },
  keysTitle: { id: "wizard.keys.keysTitle", defaultMessage: "Encryption" },
  keysText: {
    id: "wizard.keys.keysText",
    defaultMessage:
      "Your browser creates the project key. With server-managed keys the server keeps a copy; end to end, it never sees it.",
  },
  create: { id: "wizard.keys.create", defaultMessage: "Turn on encryption" },
  createE2e: { id: "wizard.keys.createE2e", defaultMessage: "Turn on end-to-end encryption" },
  createOpen: { id: "wizard.keys.createOpen", defaultMessage: "Turn on server-managed keys" },
  readers: { id: "wizard.keys.readers", defaultMessage: "Who can read the data?" },
  e2e: { id: "wizard.keys.e2e", defaultMessage: "End-to-end encrypted" },
  e2eText: {
    id: "wizard.keys.e2eText",
    defaultMessage:
      "Only members' devices read the data, never the server. For data from outside groups. Needs two admins, and an admin's browser lets invitees in.",
  },
  open: { id: "wizard.keys.open", defaultMessage: "Server-managed keys" },
  openText: {
    id: "wizard.keys.openText",
    defaultMessage:
      "For your lab's own work. Invitees get in as soon as they sign in, and one admin is enough. The server, and so its operator, can read the data.",
  },
  forGood: {
    id: "wizard.keys.forGood",
    defaultMessage: "This cannot be changed later.",
  },
  isOpen: {
    id: "wizard.keys.isOpen",
    defaultMessage: "Server-managed keys: the server can read the data.",
  },
  declareFirst: {
    id: "wizard.keys.declareFirst",
    defaultMessage: "Record the declarations first.",
  },
});

const declaredMessage = defineMessage<{ who: string; when: Date }>({
  id: "wizard.keys.declared",
  defaultMessage: "Declarations recorded by {who} on {when, date, medium} at {when, time, short}.",
});

const keyedMessage = defineMessage({
  id: "wizard.keys.keyed",
  defaultMessage: "Encryption is on.",
});

const youMessage = defineMessage({ id: "wizard.keys.you", defaultMessage: "you" });
const anotherAdminMessage = defineMessage({
  id: "wizard.keys.anotherAdmin",
  defaultMessage: "another admin",
});

export function Declarations({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const projectId = wizard.project.id;
  const declared = useQuery(declarationsQuery(projectId));
  const { data: me } = useQuery(meQuery);
  const [anonymization, setAnonymization] = useState(false);
  const [unrecoverable, setUnrecoverable] = useState(false);
  const record = useMutation({ mutationFn: () => declare(queryClient, projectId) });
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
      <Checkbox
        isSelected={!!event || unrecoverable}
        onChange={setUnrecoverable}
        isDisabled={!!event}
        data-guide="declare-unrecoverable"
      >
        <FormattedMessage {...messages.unrecoverable} />
      </Checkbox>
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
          isDisabled={!anonymization || !unrecoverable || declared.isPending}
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

/** One of the two ways to protect the data, as a card to choose. */
function ProtectionCard({
  value,
  title,
  text,
}: {
  value: string;
  title: MessageDescriptor;
  text: MessageDescriptor;
}) {
  return (
    <Radio
      value={value}
      className="flex flex-col gap-1 rounded-panel border-2 border-line bg-surface p-3 text-start outline-none data-focus-visible:focus-ring data-hovered:border-line-strong data-selected:border-signal-600 data-selected:bg-signal-50"
    >
      <span className="text-sm font-semibold">
        <FormattedMessage {...title} />
      </span>
      <span className="text-sm text-fg-muted">
        <FormattedMessage {...text} />
      </span>
    </Radio>
  );
}

export function ProjectKey({
  wizard,
  preselect = true,
}: {
  wizard: WizardState;
  /**
   * Whether server-managed keys start chosen (the full editor's default). Guided creation never
   * preselects the permanent choice: the person picks one.
   */
  preselect?: boolean;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { project } = wizard;
  // Server-managed keys are the default where the installation offers them (an escrow key).
  const [choice, setChoice] = useState<"open" | "e2e" | null>(preselect ? "open" : null);
  const escrow = useQuery({ ...escrowKeyQuery(project.id), enabled: project.epoch === 0 });
  const open = choice === "open" && !!escrow.data;
  const create = useMutation({
    mutationFn: () => keyProject(queryClient, project.id, { open }),
  });
  return (
    <Section
      title={intl.formatMessage(
        project.epoch > 0 || !escrow.data ? messages.keysTitle : messages.readers,
      )}
      guide="wizard-project-key"
      help={<FormattedMessage {...messages.keysText} />}
    >
      <Failure error={create.error} />
      {project.epoch > 0 ? (
        <>
          <Notice tone="ok" guide="project-keyed">
            <FormattedMessage {...keyedMessage} />
          </Notice>
          {project.open && (
            <Notice guide="project-open">
              <FormattedMessage {...messages.isOpen} />
            </Notice>
          )}
          <DemoChoice project={project} />
          <PublicTasksChoice project={project} />
        </>
      ) : (
        <div className="flex flex-col items-start gap-2">
          {escrow.data && (
            <RadioGroup
              aria-label={intl.formatMessage(messages.readers)}
              value={choice}
              onChange={(value) => setChoice(value === "e2e" ? "e2e" : "open")}
              isRequired={!preselect}
              className="grid w-full gap-3 lg:grid-cols-2"
              data-guide="project-open-choice"
            >
              <ProtectionCard value="open" title={messages.open} text={messages.openText} />
              <ProtectionCard value="e2e" title={messages.e2e} text={messages.e2eText} />
              <p className="text-xs text-fg-muted lg:col-span-2">
                <FormattedMessage {...messages.forGood} />
              </p>
            </RadioGroup>
          )}
          {!wizard.declared && (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.declareFirst} />
            </p>
          )}
          <Button
            variant="primary"
            isDisabled={!wizard.declared || (!!escrow.data && choice === null)}
            isPending={create.isPending}
            onPress={() => create.mutate()}
            data-guide="project-key-create"
          >
            <KeyRound aria-hidden />
            <FormattedMessage
              {...(!escrow.data || choice === null
                ? messages.create
                : open
                  ? messages.createOpen
                  : messages.createE2e)}
            />
          </Button>
        </div>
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
