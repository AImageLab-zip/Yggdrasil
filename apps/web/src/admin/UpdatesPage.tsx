/**
 * Emails about updates (spec §13): a superadmin writes one, sees it, picks the people and sends it
 * to them. A test to themselves is there, never required. Nothing goes out by itself.
 */
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Cell,
  Checkbox,
  Column,
  Logo,
  Row,
  Table,
  TableBody,
  TableHeader,
  TextArea,
  TextField,
} from "@yggdrasil/ui";
import { FlaskConical, Send } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { StepUpCancelled } from "../auth/StepUp.tsx";
import { meQuery } from "../auth/session.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { toasts } from "../toasts.ts";
import { ConsolePage, Panel } from "./ConsolePage.tsx";
import type { AdminUser } from "./data.ts";
import { formatWhen } from "./format.ts";
import { ActionDialog, Failure, Footer } from "./ProjectActions.tsx";
import { PersonName, UnaskedBadge, UpdatePeople } from "./UpdatePeople.tsx";
import {
  activeAccountsQuery,
  EMAIL_END,
  EMPTY_DRAFT,
  keepDraft,
  messageOf,
  paragraphs,
  readDraft,
  sameText,
  sendUpdateEmail,
  testUpdateEmail,
  type UpdateEmail,
  type UpdateEmailDraft,
  type UpdateEmailText,
  updateEmailPeopleQuery,
  updateEmailsQuery,
} from "./updateEmails.ts";

const messages = defineMessages({
  heading: { id: "admin.updates.heading", defaultMessage: "Emails about updates" },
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
  incomplete: { id: "admin.updates.incomplete", defaultMessage: "Write a subject and a text." },
  nobody: { id: "admin.updates.nobody", defaultMessage: "Pick at least one person." },
  confirmTitle: { id: "admin.updates.confirmTitle", defaultMessage: "Send this email?" },
  confirmOnce: {
    id: "admin.updates.confirmOnce",
    defaultMessage: "Each gets their own email. It cannot be called back.",
  },
  recipients: { id: "admin.updates.recipients", defaultMessage: "Who gets it" },
  whoAsked: { id: "admin.updates.whoAsked", defaultMessage: "To who asked:" },
  whoDidNot: { id: "admin.updates.whoDidNot", defaultMessage: "To who did not ask:" },
  waiting: { id: "admin.updates.waiting", defaultMessage: "On its way" },
  notSent: { id: "admin.updates.notSent", defaultMessage: "Not sent" },
  unknown: {
    id: "admin.updates.unknown",
    defaultMessage: "No accounts to show.",
  },
  close: { id: "admin.updates.close", defaultMessage: "Close" },
  again: { id: "admin.updates.again", defaultMessage: "Use this text again" },
  replaces: { id: "admin.updates.replaces", defaultMessage: "It replaces what you are writing." },
  nothingSent: { id: "admin.updates.nothingSent", defaultMessage: "Nothing sent yet." },
  when: { id: "admin.updates.when", defaultMessage: "When" },
  people: { id: "admin.updates.people", defaultMessage: "People" },
});

const testSent = defineMessage<{ email: string }>({
  id: "admin.updates.testSent",
  defaultMessage: "Test sent to {email}.",
});

const sendTo = defineMessage<{ count: number }>({
  id: "admin.updates.sendTo",
  defaultMessage: "Send to {count, plural, one {# person} other {# people}}",
});

const confirmUnasked = defineMessage<{ count: number }>({
  id: "admin.updates.confirmUnasked",
  defaultMessage:
    "{count, number} of them did not ask for updates. The email tells them they get it because they have an account.",
});

const sending = defineMessage<{ count: number }>({
  id: "admin.updates.sending",
  defaultMessage: "On its way to {count, plural, one {# person} other {# people}}.",
});

const skippedMessage = defineMessage<{ count: number }>({
  id: "admin.updates.skipped",
  defaultMessage:
    "{count, plural, one {# person was left out: they unsubscribed or already got it, or their account is not active.} other {# people were left out: they unsubscribed or already got it, or their accounts are not active.}}",
});

const sentPeople = defineMessage<{ subject: string }>({
  id: "admin.updates.sentPeople",
  defaultMessage: "Who “{subject}” was for",
});

const sentBy = defineMessage<{ email: string }>({
  id: "admin.updates.sentBy",
  defaultMessage: "By {email}",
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
  const accounts = useQuery(activeAccountsQuery).data;
  const [draft, setDraft] = useState(readDraft);
  const change = useCallback((next: (draft: UpdateEmailDraft) => UpdateEmailDraft) => {
    setDraft((now) => {
      const then = next(now);
      keepDraft(then);
      return then;
    });
  }, []);
  const write = (text: Partial<UpdateEmailDraft>) => change((now) => ({ ...now, ...text }));
  const message = messageOf(draft);
  const form = useRef<HTMLDivElement>(null);

  // Who has this very text already, from the emails sent with it.
  const got = useQueries({
    queries: sameText(state.data ?? [], message).map(({ id }) => updateEmailPeopleQuery(id)),
    combine: (results) =>
      results
        .flatMap(({ data }) => data ?? [])
        .filter((person) => person.sentAt || person.waiting)
        .map((person) => person.id)
        .join(" "),
  });
  const gotIds = useMemo(() => new Set(got.split(" ")), [got]);
  // A pick stands only while it can be sent to: they may unsubscribe while this page is open.
  const people = useMemo(() => {
    const wanted = new Set(draft.people);
    return (accounts ?? []).filter(
      ({ id, updates }) => wanted.has(id) && updates !== "stopped" && !gotIds.has(id),
    );
  }, [accounts, draft.people, gotIds]);
  const picked = useMemo(() => new Set(people.map(({ id }) => id)), [people]);
  const pick = useCallback(
    (next: (picked: ReadonlySet<string>) => Iterable<string>) =>
      change((now) => ({ ...now, people: [...new Set(next(new Set(now.people)))] })),
    [change],
  );
  const count = people.length;
  const unasked = people.filter(({ updates }) => updates === "none").length;

  const [confirming, setConfirming] = useState(false);
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: updateEmailsQuery.queryKey }),
      queryClient.invalidateQueries({ queryKey: activeAccountsQuery.queryKey }),
    ]);

  const test = useMutation({ mutationFn: testUpdateEmail });
  const send = useMutation({
    mutationFn: (text: UpdateEmailText) => sendUpdateEmail(text, [...picked]),
    onSuccess: ({ recipients, skipped }) => {
      toasts.add(
        {
          title: intl.formatMessage(sending, { count: recipients }),
          ...(skipped > 0 && {
            description: intl.formatMessage(skippedMessage, { count: skipped }),
          }),
          tone: "ok",
        },
        { timeout: 8000 },
      );
      setConfirming(false);
      change(() => EMPTY_DRAFT);
      test.reset();
    },
    onError: (error) => {
      if (error instanceof StepUpCancelled) send.reset();
    },
    onSettled: refresh,
  });

  // Why it cannot be sent yet, or what the test did.
  const tested = test.isSuccess && JSON.stringify(test.variables) === JSON.stringify(message);
  let next = tested ? intl.formatMessage(testSent, { email }) : "";
  if (!message) next = intl.formatMessage(messages.incomplete);
  else if (accounts && count === 0 && !next) next = intl.formatMessage(messages.nobody);

  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      back={{ to: "/admin/users", label: <FormattedMessage {...messages.back} /> }}
      guide="console-updates"
      className="overflow-auto"
    >
      <Failure error={state.error} />
      <div ref={form} className="grid shrink-0 gap-3 lg:grid-cols-2 lg:items-start">
        <Panel
          title={<FormattedMessage {...messages.write} />}
          labelledBy="update-write"
          bodyClassName="flex flex-col gap-3 p-3"
          guide="console-update-form"
        >
          <TextField
            label={intl.formatMessage(messages.subject)}
            value={draft.subject}
            onChange={(subject) => write({ subject })}
            maxLength={150}
            isRequired
          />
          <TextArea
            label={intl.formatMessage(messages.text)}
            description={intl.formatMessage(messages.textHelp)}
            value={draft.text}
            onChange={(text) => write({ text })}
            maxLength={10_000}
            rows={8}
            autoGrow
            isRequired
          />
          <div className="flex flex-col gap-1">
            <Checkbox
              isSelected={draft.italian}
              onChange={(italian) => write({ italian })}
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
                onChange={(subjectIt) => write({ subjectIt })}
                maxLength={150}
                isRequired
              />
              <TextArea
                label={intl.formatMessage(messages.textIt)}
                value={draft.textIt}
                onChange={(textIt) => write({ textIt })}
                maxLength={10_000}
                rows={8}
                autoGrow
                isRequired
              />
            </>
          )}
        </Panel>
        <Panel
          title={<FormattedMessage {...messages.preview} />}
          labelledBy="update-preview"
          bodyClassName="flex flex-col gap-3 bg-canvas p-3"
          guide="console-update-preview"
        >
          <Preview
            lang="en"
            subject={draft.subject}
            text={draft.text}
            asked={count > unasked || count === 0}
            unasked={unasked > 0}
          />
          {draft.italian && (
            <Preview
              lang="it"
              subject={draft.subjectIt}
              text={draft.textIt}
              asked={count > unasked || count === 0}
              unasked={unasked > 0}
            />
          )}
        </Panel>
      </div>
      <UpdatePeople picked={picked} got={gotIds} onChange={pick} />
      <section className="flex shrink-0 flex-wrap items-center gap-2 rounded-panel border border-line bg-surface p-3">
        <Button
          variant="primary"
          onPress={() => {
            send.reset();
            setConfirming(true);
          }}
          isDisabled={!message || count === 0}
          data-guide="console-update-send"
        >
          <Send aria-hidden className="rtl:-scale-x-100" />
          {intl.formatMessage(sendTo, { count })}
        </Button>
        <Button
          onPress={() => message && test.mutate(message)}
          isPending={test.isPending}
          isDisabled={!message}
          data-guide="console-update-test"
        >
          <FlaskConical aria-hidden />
          <FormattedMessage {...messages.test} />
        </Button>
        <p role="status" className="text-sm text-fg-muted" data-guide="console-update-state">
          {next}
        </p>
        <Failure error={test.error} />
      </section>
      <SentEmails
        replaces={Boolean(draft.subject || draft.text)}
        reuse={(sent) => {
          write({
            subject: sent.subject,
            text: sent.text,
            italian: sent.textIt !== null,
            subjectIt: sent.subjectIt ?? "",
            textIt: sent.textIt ?? "",
          });
          test.reset();
          form.current?.scrollIntoView({ block: "start" });
        }}
      />
      {confirming && message && (
        <ActionDialog
          title={intl.formatMessage(messages.confirmTitle)}
          isOpen
          close={() => setConfirming(false)}
          guide="console-update-confirm"
          className="max-w-lg"
          alert
        >
          <p className="font-medium wrap-anywhere">{message.subject}</p>
          <PeopleList label={intl.formatMessage(messages.recipients)}>
            {people.map((person) => (
              <PeopleListRow key={person.id} person={person}>
                {person.updates === "none" && <UnaskedBadge />}
              </PeopleListRow>
            ))}
          </PeopleList>
          {unasked > 0 && (
            <p className="text-sm" data-guide="console-update-confirm-unasked">
              {intl.formatMessage(confirmUnasked, { count: unasked })}
            </p>
          )}
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.confirmOnce} />
          </p>
          <Failure error={send.error} />
          <Footer close={() => setConfirming(false)}>
            <Button
              variant="primary"
              onPress={() => send.mutate(message)}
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

/** Names and emails in a dialog, scrolling when they are many. */
function PeopleList({ label, children }: { label: string; children: ReactNode }) {
  return (
    // A region, so that a keyboard can scroll it: its rows hold no control.
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller needs focus (WCAG 2.1.1).
      tabIndex={0}
      className="max-h-[min(20rem,40dvh)] overflow-auto border border-line outline-none focus-visible:focus-ring"
      data-guide="console-update-people-sent"
    >
      <ul>{children}</ul>
    </section>
  );
}

function PeopleListRow({
  person,
  children,
}: {
  person: Pick<AdminUser, "email" | "profile">;
  children: ReactNode;
}) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line px-3 py-1.5 text-sm last:border-0">
      <PersonName person={person} />
      {children}
    </li>
  );
}

/** One version as the email shows it (`ygg_api.mail`): the subject as the headline of its black
 * band, then quoted text and links, nothing else. */
function Preview({
  lang,
  subject,
  text,
  asked,
  unasked,
}: {
  lang: "en" | "it";
  subject: string;
  text: string;
  /** Somebody who asked for updates gets it, somebody who did not: each reads their own reason. */
  asked: boolean;
  unasked: boolean;
}) {
  const intl = useIntl();
  return (
    <article
      className="flex min-w-0 flex-col rounded-panel border border-line bg-surface text-sm"
      data-guide={`console-update-preview-${lang}`}
    >
      {/* Black in both themes, as in the email. */}
      <header data-theme="dark" className="flex flex-col gap-5 bg-ink-950 p-4 pb-5 text-fg">
        <p className="flex items-center gap-2 font-semibold">
          <Logo size={20} />
          Yggdrasil
        </p>
        <h3 lang={lang} className="text-xl font-bold text-balance wrap-anywhere">
          {subject.trim() || (
            <span className="font-normal text-fg-muted">
              {intl.formatMessage(messages.noSubject)}
            </span>
          )}
        </h3>
      </header>
      <div lang={lang} className="flex flex-col gap-3 p-4 wrap-anywhere">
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
      <div className="flex flex-col gap-1 px-4 pb-4 text-xs text-fg-muted">
        {asked && (
          <p>
            {unasked && <FormattedMessage {...messages.whoAsked} />}{" "}
            <span lang={lang}>{EMAIL_END[lang].why}</span>
          </p>
        )}
        {unasked && (
          <p>
            {asked && <FormattedMessage {...messages.whoDidNot} />}{" "}
            <span lang={lang}>{EMAIL_END[lang].whyAccount}</span>
          </p>
        )}
        <p lang={lang} className="underline">
          {EMAIL_END[lang].stop}
        </p>
      </div>
    </article>
  );
}

function SentEmails({
  replaces,
  reuse,
}: {
  /** Something is written, which another text would replace. */
  replaces: boolean;
  reuse: (sent: UpdateEmail) => void;
}) {
  const intl = useIntl();
  const [open, setOpen] = useState<UpdateEmail | null>(null);
  const { data } = useQuery(updateEmailsQuery);
  return (
    <Panel
      title={<FormattedMessage {...messages.sent} />}
      labelledBy="update-sent"
      className="shrink-0"
      bodyClassName="px-3 pb-2"
      guide="console-update-sent"
    >
      {data?.length === 0 && (
        <p className="py-3 text-sm text-fg-muted">
          <FormattedMessage {...messages.nothingSent} />
        </p>
      )}
      {data && data.length > 0 && (
        <Table aria-label={intl.formatMessage(messages.sent)}>
          <TableHeader>
            <Column isRowHeader>{intl.formatMessage(messages.subject)}</Column>
            <Column>{intl.formatMessage(messages.when)}</Column>
            <Column className="text-end">{intl.formatMessage(messages.people)}</Column>
          </TableHeader>
          <TableBody items={data}>
            {(row) => (
              <Row id={row.id} data-guide="console-update-sent-row">
                <Cell>
                  <Button
                    variant="ghost"
                    className="-ms-2 h-auto min-h-control max-w-full shrink justify-start py-1 text-start wrap-anywhere whitespace-normal underline underline-offset-2"
                    onPress={() => setOpen(row)}
                    data-guide="console-update-sent-open"
                  >
                    {row.subject}
                  </Button>
                  {/* Under the subject, so that the row fits a phone. */}
                  {row.sentBy && (
                    <p className="text-xs wrap-anywhere text-fg-muted">
                      {intl.formatMessage(sentBy, { email: row.sentBy })}
                    </p>
                  )}
                </Cell>
                <Cell className="sm:whitespace-nowrap">{formatWhen(intl, row.sentAt, "")}</Cell>
                <Cell className="text-end whitespace-nowrap tabular-nums">
                  {intl.formatMessage(deliveredOf, {
                    delivered: row.delivered,
                    recipients: row.recipients,
                  })}
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      )}
      {open && (
        <SentDialog
          email={open}
          close={() => setOpen(null)}
          replaces={replaces}
          reuse={() => {
            setOpen(null);
            reuse(open);
          }}
        />
      )}
    </Panel>
  );
}

/** Who an email was for, and its text to use again for other people. */
function SentDialog({
  email,
  close,
  replaces,
  reuse,
}: {
  email: UpdateEmail;
  close: () => void;
  replaces: boolean;
  reuse: () => void;
}) {
  const intl = useIntl();
  const people = useQuery(updateEmailPeopleQuery(email.id));
  return (
    <ActionDialog
      title={intl.formatMessage(sentPeople, { subject: email.subject })}
      isOpen
      close={close}
      guide="console-update-sent-people"
      className="max-w-lg"
    >
      <Failure error={people.error} />
      {people.data?.length === 0 && (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.unknown} />
        </p>
      )}
      {people.data && people.data.length > 0 && (
        <PeopleList label={intl.formatMessage(messages.people)}>
          {people.data.map((person) => (
            <PeopleListRow key={person.id} person={person}>
              <span className="text-xs whitespace-nowrap text-fg-muted">
                {person.sentAt
                  ? formatWhen(intl, person.sentAt, "")
                  : intl.formatMessage(person.waiting ? messages.waiting : messages.notSent)}
              </span>
            </PeopleListRow>
          ))}
        </PeopleList>
      )}
      {replaces && (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.replaces} />
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onPress={close}>
          <FormattedMessage {...messages.close} />
        </Button>
        <Button onPress={reuse} data-guide="console-update-sent-again">
          <FormattedMessage {...messages.again} />
        </Button>
      </div>
    </ActionDialog>
  );
}
