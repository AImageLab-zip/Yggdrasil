/**
 * Emails about updates (spec §13): a superadmin writes one, sees it, has it sent to themselves, and
 * then sends that exact text to the people who asked for updates, once. Nothing goes out by itself.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Cell,
  Checkbox,
  Column,
  Row,
  Table,
  TableBody,
  TableHeader,
  TextArea,
  TextField,
} from "@yggdrasil/ui";
import { Check, FlaskConical, Send } from "lucide-react";
import { useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { StepUpCancelled } from "../auth/StepUp.tsx";
import { meQuery } from "../auth/session.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { toasts } from "../toasts.ts";
import { ConsolePage, Panel } from "./ConsolePage.tsx";
import { formatWhen } from "./format.ts";
import { ActionDialog, Failure, Footer } from "./ProjectActions.tsx";
import {
  EMAIL_END,
  EMPTY_DRAFT,
  keepDraft,
  messageOf,
  paragraphs,
  readDraft,
  sendUpdateEmail,
  testedId,
  testUpdateEmail,
  type UpdateEmailDraft,
  updateEmailsQuery,
} from "./updateEmails.ts";

const messages = defineMessages({
  heading: { id: "admin.updates.heading", defaultMessage: "Emails about updates" },
  help: {
    id: "admin.updates.help",
    defaultMessage: "Only people who asked for them get these emails.",
  },
  back: { id: "admin.updates.back", defaultMessage: "Users" },
  write: { id: "admin.updates.write", defaultMessage: "Write" },
  preview: { id: "admin.updates.preview", defaultMessage: "Preview" },
  sent: { id: "admin.updates.sent", defaultMessage: "Sent" },
  subject: { id: "admin.updates.subject", defaultMessage: "Subject" },
  text: { id: "admin.updates.text", defaultMessage: "Text" },
  textHelp: {
    id: "admin.updates.textHelp",
    defaultMessage: "Plain text. Web addresses become links.",
  },
  italian: { id: "admin.updates.italian", defaultMessage: "Write it in Italian too" },
  italianHelp: {
    id: "admin.updates.italianHelp",
    defaultMessage: "For people who use Yggdrasil in Italian. The others get the English one.",
  },
  subjectIt: { id: "admin.updates.subjectIt", defaultMessage: "Subject in Italian" },
  textIt: { id: "admin.updates.textIt", defaultMessage: "Text in Italian" },
  noSubject: { id: "admin.updates.noSubject", defaultMessage: "No subject yet" },
  noText: { id: "admin.updates.noText", defaultMessage: "No text yet" },
  test: { id: "admin.updates.test", defaultMessage: "Send me a test" },
  testFirst: {
    id: "admin.updates.testFirst",
    defaultMessage: "Send yourself a test of this text first.",
  },
  incomplete: { id: "admin.updates.incomplete", defaultMessage: "Write a subject and a text." },
  nobody: { id: "admin.updates.nobody", defaultMessage: "Nobody asked for updates yet." },
  confirmTitle: { id: "admin.updates.confirmTitle", defaultMessage: "Send this email?" },
  confirmOnce: {
    id: "admin.updates.confirmOnce",
    defaultMessage: "It cannot be called back, and the same text cannot be sent twice.",
  },
  nothingSent: { id: "admin.updates.nothingSent", defaultMessage: "Nothing sent yet." },
  when: { id: "admin.updates.when", defaultMessage: "When" },
  by: { id: "admin.updates.by", defaultMessage: "By" },
  people: { id: "admin.updates.people", defaultMessage: "People" },
});

const recipientsMessage = defineMessage<{ count: number }>({
  id: "admin.updates.recipients",
  defaultMessage:
    "{count, plural, one {# person wants} other {# people want}} emails about updates.",
});

const testSent = defineMessage<{ email: string }>({
  id: "admin.updates.testSent",
  defaultMessage: "Test sent to {email}. Look at it before you send it to people.",
});

const sendTo = defineMessage<{ count: number }>({
  id: "admin.updates.sendTo",
  defaultMessage: "Send to {count, plural, one {# person} other {# people}}",
});

const confirmText = defineMessage<{ subject: string; count: number }>({
  id: "admin.updates.confirmText",
  defaultMessage:
    "“{subject}” goes to {count, plural, one {# person} other {# people}} who asked for updates, one email after the other.",
});

const sending = defineMessage<{ count: number }>({
  id: "admin.updates.sending",
  defaultMessage: "On its way to {count, plural, one {# person} other {# people}}.",
});

const deliveredOf = defineMessage<{ delivered: number; recipients: number }>({
  id: "admin.updates.deliveredOf",
  defaultMessage: "{delivered, number} of {recipients, number}",
});

export function AdminUpdatesPage() {
  usePageGuide(TOURS["console.updates"]);
  const intl = useIntl();
  const queryClient = useQueryClient();
  const email = useQuery(meQuery).data?.email ?? "";
  const state = useQuery(updateEmailsQuery);
  const count = state.data?.recipients ?? 0;
  const [draft, setDraft] = useState(readDraft);
  const change = (next: UpdateEmailDraft) => {
    setDraft(next);
    keepDraft(next);
  };
  const message = messageOf(draft);
  const tested = testedId(draft);
  const [confirming, setConfirming] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: updateEmailsQuery.queryKey });

  const test = useMutation({
    mutationFn: testUpdateEmail,
    onSuccess: (kept, of) => {
      change({ ...draft, test: { id: kept.id, of: JSON.stringify(of), at: kept.testedAt } });
      void refresh();
    },
  });
  const send = useMutation({
    mutationFn: (id: string) => sendUpdateEmail(id, count),
    onSuccess: ({ recipients }) => {
      toasts.add(
        { title: intl.formatMessage(sending, { count: recipients ?? 0 }), tone: "ok" },
        { timeout: 8000 },
      );
      setConfirming(false);
      change(EMPTY_DRAFT);
      test.reset();
    },
    onError: (error) => {
      if (error instanceof StepUpCancelled) send.reset();
    },
    onSettled: refresh,
  });

  // Why it cannot go to people yet, next to the button that then does.
  let next = intl.formatMessage(testSent, { email });
  if (!message) next = intl.formatMessage(messages.incomplete);
  else if (!tested) next = intl.formatMessage(messages.testFirst);
  else if (state.data && count === 0) next = intl.formatMessage(messages.nobody);

  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      help={
        <>
          <FormattedMessage {...messages.help} />{" "}
          {state.data && (
            <span data-guide="console-update-recipients">
              {intl.formatMessage(recipientsMessage, { count })}
            </span>
          )}
        </>
      }
      back={{ to: "/admin/users", label: <FormattedMessage {...messages.back} /> }}
      guide="console-updates"
      className="overflow-auto"
    >
      <Failure error={state.error} />
      <div className="grid shrink-0 gap-3 lg:grid-cols-2 lg:items-start">
        <Panel
          title={<FormattedMessage {...messages.write} />}
          labelledBy="update-write"
          bodyClassName="flex flex-col gap-3 p-3"
          guide="console-update-form"
        >
          <TextField
            label={intl.formatMessage(messages.subject)}
            value={draft.subject}
            onChange={(subject) => change({ ...draft, subject })}
            maxLength={150}
            isRequired
          />
          <TextArea
            label={intl.formatMessage(messages.text)}
            description={intl.formatMessage(messages.textHelp)}
            value={draft.text}
            onChange={(text) => change({ ...draft, text })}
            maxLength={10_000}
            rows={8}
            autoGrow
            isRequired
          />
          <div className="flex flex-col gap-1">
            <Checkbox
              isSelected={draft.italian}
              onChange={(italian) => change({ ...draft, italian })}
              aria-describedby="update-italian-help"
              data-guide="console-update-italian"
            >
              <FormattedMessage {...messages.italian} />
            </Checkbox>
            <p id="update-italian-help" className="ps-6 text-xs text-fg-muted">
              <FormattedMessage {...messages.italianHelp} />
            </p>
          </div>
          {draft.italian && (
            <>
              <TextField
                label={intl.formatMessage(messages.subjectIt)}
                value={draft.subjectIt}
                onChange={(subjectIt) => change({ ...draft, subjectIt })}
                maxLength={150}
                isRequired
              />
              <TextArea
                label={intl.formatMessage(messages.textIt)}
                value={draft.textIt}
                onChange={(textIt) => change({ ...draft, textIt })}
                maxLength={10_000}
                rows={8}
                autoGrow
                isRequired
              />
            </>
          )}
        </Panel>
        <div className="flex min-w-0 flex-col gap-3">
          <Panel
            title={<FormattedMessage {...messages.preview} />}
            labelledBy="update-preview"
            bodyClassName="flex flex-col gap-3 bg-canvas p-3"
            guide="console-update-preview"
          >
            <Preview lang="en" subject={draft.subject} text={draft.text} />
            {draft.italian && <Preview lang="it" subject={draft.subjectIt} text={draft.textIt} />}
          </Panel>
          <section className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-3">
            <div className="flex flex-wrap gap-2">
              <Button
                variant={tested ? "secondary" : "primary"}
                onPress={() => message && test.mutate(message)}
                isPending={test.isPending}
                isDisabled={!message}
                data-guide="console-update-test"
              >
                <FlaskConical aria-hidden />
                <FormattedMessage {...messages.test} />
              </Button>
              <Button
                variant={tested ? "primary" : "secondary"}
                onPress={() => {
                  send.reset();
                  setConfirming(true);
                }}
                isDisabled={!tested || count === 0}
                data-guide="console-update-send"
              >
                <Send aria-hidden className="rtl:-scale-x-100" />
                {intl.formatMessage(sendTo, { count })}
              </Button>
            </div>
            <p
              role="status"
              className="flex items-start gap-1.5 text-sm text-fg-muted"
              data-guide="console-update-state"
            >
              {tested && count > 0 && <Check aria-hidden className="size-4 shrink-0 text-ok-fg" />}
              {next}
            </p>
            <Failure error={test.error} />
          </section>
        </div>
      </div>
      <SentEmails />
      {confirming && tested && message && (
        <ActionDialog
          title={intl.formatMessage(messages.confirmTitle)}
          isOpen
          close={() => setConfirming(false)}
          guide="console-update-confirm"
          alert
        >
          <p className="text-sm">
            {intl.formatMessage(confirmText, { subject: message.subject, count })}
          </p>
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.confirmOnce} />
          </p>
          <Failure error={send.error} />
          <Footer close={() => setConfirming(false)}>
            <Button
              variant="primary"
              onPress={() => send.mutate(tested)}
              isPending={send.isPending}
              isDisabled={count === 0}
              data-guide="console-update-confirm-send"
            >
              {intl.formatMessage(sendTo, { count })}
            </Button>
          </Footer>
        </ActionDialog>
      )}
    </ConsolePage>
  );
}

/** One version as it reads in a mail program: quoted text and links, nothing else. */
function Preview({ lang, subject, text }: { lang: "en" | "it"; subject: string; text: string }) {
  const intl = useIntl();
  return (
    <article
      className="flex min-w-0 flex-col gap-3 rounded-panel border border-line bg-surface p-4 text-sm"
      data-guide={`console-update-preview-${lang}`}
    >
      <h3 lang={lang} className="font-semibold wrap-anywhere">
        {subject.trim() || (
          <span className="font-normal text-fg-muted">
            {intl.formatMessage(messages.noSubject)}
          </span>
        )}
      </h3>
      <div lang={lang} className="flex flex-col gap-3 wrap-anywhere">
        {text.trim() ? (
          paragraphs(text).map((lines, i) => (
            <p key={i} className="whitespace-pre-line">
              {lines.map((line, n) => (
                <span key={n}>
                  {n > 0 && "\n"}
                  {line.map((piece, k) =>
                    piece.link ? (
                      <a
                        key={k}
                        href={piece.text}
                        target="_blank"
                        rel="noreferrer"
                        className="rounded-control text-signal-600 underline outline-none focus-visible:focus-ring"
                      >
                        {piece.text}
                      </a>
                    ) : (
                      piece.text
                    ),
                  )}
                </span>
              ))}
            </p>
          ))
        ) : (
          <p className="text-fg-muted">{intl.formatMessage(messages.noText)}</p>
        )}
      </div>
      <p lang={lang} className="border-t border-line pt-2 text-xs text-fg-muted">
        {EMAIL_END[lang].why} <span className="underline">{EMAIL_END[lang].stop}</span>
      </p>
    </article>
  );
}

function SentEmails() {
  const intl = useIntl();
  const { data } = useQuery(updateEmailsQuery);
  return (
    <Panel
      title={<FormattedMessage {...messages.sent} />}
      labelledBy="update-sent"
      className="shrink-0"
      bodyClassName="px-3 pb-2"
      guide="console-update-sent"
    >
      {data?.sent.length === 0 && (
        <p className="py-3 text-sm text-fg-muted">
          <FormattedMessage {...messages.nothingSent} />
        </p>
      )}
      {data && data.sent.length > 0 && (
        <Table aria-label={intl.formatMessage(messages.sent)}>
          <TableHeader>
            <Column isRowHeader>{intl.formatMessage(messages.subject)}</Column>
            <Column>{intl.formatMessage(messages.when)}</Column>
            <Column>{intl.formatMessage(messages.by)}</Column>
            <Column className="text-end">{intl.formatMessage(messages.people)}</Column>
          </TableHeader>
          <TableBody items={data.sent}>
            {(row) => (
              <Row id={row.id} data-guide="console-update-sent-row">
                <Cell className="wrap-anywhere">{row.subject}</Cell>
                <Cell className="whitespace-nowrap">{formatWhen(intl, row.sentAt, "")}</Cell>
                <Cell className="wrap-anywhere">{row.sentBy ?? ""}</Cell>
                <Cell className="text-end whitespace-nowrap tabular-nums">
                  {intl.formatMessage(deliveredOf, {
                    delivered: row.delivered,
                    recipients: row.recipients ?? 0,
                  })}
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      )}
    </Panel>
  );
}
