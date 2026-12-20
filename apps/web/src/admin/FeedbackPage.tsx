import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import {
  Badge,
  Button,
  buttonClasses,
  Cell,
  Checkbox,
  Column,
  IconButton,
  Row,
  Select,
  SelectItem,
  Table,
  TableBody,
  TableHeader,
  TextField,
} from "@yggdrasil/ui";
import { ExternalLink, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { build } from "../build.ts";
import { errorMessage } from "../errors.ts";
import { type FeedbackItem, type IssueLabels, issueUrl } from "../feedback/context.ts";
import {
  type FeedbackFilter,
  type FeedbackStatus,
  feedbackInboxQuery,
  updateFeedback,
} from "../feedback/data.ts";
import { feedbackKindMessages } from "../feedback/FeedbackDialog.tsx";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { ConsolePage, Toolbar } from "./ConsolePage.tsx";
import { consoleSettingsQuery, setFeedbackNotices } from "./data.ts";
import { Pager, usePageSize } from "./Pager.tsx";

const route = getRouteApi("/app/admin/feedback");

/** Whether `url` is on the host of `source` (the repository issues are opened in). */
function sameHost(url: string, source: string): boolean {
  try {
    return new URL(url).host === new URL(source).host;
  } catch {
    return false;
  }
}

const messages = defineMessages({
  heading: { id: "admin.feedback.heading", defaultMessage: "Feedback" },
  intro: {
    id: "admin.feedback.intro",
    defaultMessage: "What people send from the Feedback entry, newest first.",
  },
  show: { id: "admin.feedback.show", defaultMessage: "Show" },
  notices: { id: "admin.feedback.notices", defaultMessage: "Email me new feedback" },
  open: { id: "admin.feedback.open", defaultMessage: "Open" },
  closed: { id: "admin.feedback.closed", defaultMessage: "Closed" },
  all: { id: "admin.feedback.all", defaultMessage: "All" },
  loading: { id: "admin.feedback.loading", defaultMessage: "Loading feedback…" },
  tableLabel: { id: "admin.feedback.tableLabel", defaultMessage: "Feedback" },
  paging: { id: "admin.feedback.paging", defaultMessage: "Feedback pages" },
  when: { id: "admin.feedback.when", defaultMessage: "When" },
  who: { id: "admin.feedback.who", defaultMessage: "Who" },
  kind: { id: "admin.feedback.kind", defaultMessage: "Kind" },
  page: { id: "admin.feedback.page", defaultMessage: "Page" },
  text: { id: "admin.feedback.text", defaultMessage: "Text" },
  status: { id: "admin.feedback.status", defaultMessage: "Status" },
  none: { id: "admin.feedback.none", defaultMessage: "No feedback here." },
  pick: { id: "admin.feedback.pick", defaultMessage: "Select feedback to read it." },
  closePanel: { id: "admin.feedback.closePanel", defaultMessage: "Close panel" },
  deletedAccount: { id: "admin.feedback.deletedAccount", defaultMessage: "Account deleted" },
  context: { id: "admin.feedback.context", defaultMessage: "Context" },
  route: { id: "admin.feedback.route", defaultMessage: "Route" },
  pageTitle: { id: "admin.feedback.pageTitle", defaultMessage: "Title" },
  project: { id: "admin.feedback.project", defaultMessage: "Project" },
  version: { id: "admin.feedback.version", defaultMessage: "Version" },
  locale: { id: "admin.feedback.locale", defaultMessage: "Language" },
  browser: { id: "admin.feedback.browser", defaultMessage: "Browser" },
  viewport: { id: "admin.feedback.viewport", defaultMessage: "Window" },
  sentBy: { id: "admin.feedback.sentBy", defaultMessage: "Sent by" },
  sentAt: { id: "admin.feedback.sentAt", defaultMessage: "Sent at" },
  closeItem: { id: "admin.feedback.closeItem", defaultMessage: "Close" },
  reopen: { id: "admin.feedback.reopen", defaultMessage: "Reopen" },
  github: { id: "admin.feedback.github", defaultMessage: "GitHub" },
  openIssue: { id: "admin.feedback.openIssue", defaultMessage: "Open as GitHub issue" },
  withEmail: {
    id: "admin.feedback.withEmail",
    defaultMessage: "Include their email",
  },
  withSender: {
    id: "admin.feedback.withSender",
    defaultMessage: "Include who sent it and the project (issues are public)",
  },
  issueField: { id: "admin.feedback.issueField", defaultMessage: "Issue address" },
  link: { id: "admin.feedback.link", defaultMessage: "Link issue" },
  unlink: { id: "admin.feedback.unlink", defaultMessage: "Unlink" },
  issueHeading: { id: "admin.feedback.issueHeading", defaultMessage: "Context" },
  expected: { id: "admin.feedback.expected", defaultMessage: "Expected" },
});

const countShown = defineMessage<{ total: number }>({
  id: "admin.feedback.count",
  defaultMessage: "{total, plural, one {# item} other {# items}}",
});

const statusMessages: Record<FeedbackStatus, MessageDescriptor> = {
  open: messages.open,
  closed: messages.closed,
};

function StatusBadge({ status }: { status: FeedbackStatus }) {
  return (
    <Badge tone={status === "open" ? "info" : "neutral"}>
      <FormattedMessage {...statusMessages[status]} />
    </Badge>
  );
}

function senderName(item: FeedbackItem): string {
  return item.context.user?.name || item.context.user?.email || "";
}

/** One "name: value" line of the panel. */
function Fact({ label, children }: { label: MessageDescriptor; children: ReactNode }) {
  return (
    <>
      <dt className="text-fg-muted">
        <FormattedMessage {...label} />
      </dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

/** The selected feedback: full text, context, Close/Reopen and the GitHub issue. */
function FeedbackPanel({
  item,
  onClose,
  onChanged,
}: {
  item: FeedbackItem;
  onClose: () => void;
  onChanged: (item: FeedbackItem) => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [withSender, setWithSender] = useState(false);
  const [withEmail, setWithEmail] = useState(false);
  const [issue, setIssue] = useState(item.githubIssueUrl ?? "");
  useEffect(() => setIssue(item.githubIssueUrl ?? ""), [item.githubIssueUrl]);
  const change = useMutation({
    mutationFn: (body: { status?: FeedbackStatus; githubIssueUrl?: string }) =>
      updateFeedback(queryClient, item.id, body),
    onSuccess: onChanged,
  });
  const { context } = item;
  const f = (descriptor: MessageDescriptor) => intl.formatMessage(descriptor);
  const labels: IssueLabels = {
    kind: f(feedbackKindMessages[item.kind]),
    heading: f(messages.issueHeading),
    page: f(messages.page),
    route: f(messages.route),
    title: f(messages.pageTitle),
    project: f(messages.project),
    version: f(messages.version),
    locale: f(messages.locale),
    browser: f(messages.browser),
    viewport: f(messages.viewport),
    sentBy: f(messages.sentBy),
    sentAt: f(messages.sentAt),
    expected: f(messages.expected),
  };
  const trimmed = issue.trim();
  // An issue of the source repository only: a link nobody can mistake for another site.
  const validIssue = /^https:\/\/\S+$/.test(trimmed) && sameHost(trimmed, build.sourceUrl);

  return (
    <aside
      className="flex min-h-0 w-full flex-col gap-3 overflow-y-auto rounded-panel border border-line bg-surface p-4 lg:w-[22rem] lg:shrink-0 xl:w-[26rem]"
      aria-labelledby="feedback-panel-title"
      data-guide="console-feedback-panel"
    >
      <header className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex items-center gap-2">
            <Badge tone="signal">
              <FormattedMessage {...feedbackKindMessages[item.kind]} />
            </Badge>
            <StatusBadge status={item.status} />
          </div>
          <h3 id="feedback-panel-title" className="wrap-break-word text-base font-semibold">
            {senderName(item) || intl.formatMessage(messages.deletedAccount)}
          </h3>
          <span className="text-xs text-fg-muted">{formatDateTime(intl, item.createdAt)}</span>
        </div>
        <IconButton label={f(messages.closePanel)} icon={X} variant="ghost" onPress={onClose} />
      </header>
      <p className="text-sm break-words whitespace-pre-wrap" data-guide="console-feedback-text">
        {item.text}
      </p>
      {item.expected && (
        <div className="flex flex-col gap-1" data-guide="console-feedback-expected">
          <h4 className="text-xs font-semibold tracking-wide text-fg-muted uppercase">
            <FormattedMessage {...messages.expected} />
          </h4>
          <p className="text-sm break-words whitespace-pre-wrap">{item.expected}</p>
        </div>
      )}
      <section className="flex flex-col gap-1.5 border-t border-line pt-3">
        <h4 className="text-xs font-semibold tracking-wide text-fg-muted uppercase">
          <FormattedMessage {...messages.context} />
        </h4>
        <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
          {/* Older feedback also carried the concrete page; the app now sends the route only. */}
          {context.path && (
            <Fact label={messages.page}>
              <span className="font-mono text-xs">{context.path}</span>
            </Fact>
          )}
          {context.route && (
            <Fact label={messages.route}>
              <span className="font-mono text-xs">{context.route}</span>
            </Fact>
          )}
          {context.title && <Fact label={messages.pageTitle}>{context.title}</Fact>}
          {context.project && (
            <Fact label={messages.project}>
              {context.project.title}{" "}
              <span className="font-mono text-xs text-fg-muted">{context.project.slug}</span>
            </Fact>
          )}
          <Fact label={messages.version}>
            {context.version}
            {/^[0-9a-f]{40}$/.test(context.commit) && (
              <span className="ms-1 font-mono text-xs text-fg-muted">
                {context.commit.slice(0, 12)}
              </span>
            )}
          </Fact>
          {context.locale && <Fact label={messages.locale}>{context.locale}</Fact>}
          {context.browser && (
            <Fact label={messages.browser}>
              <span className="text-xs">{context.browser}</span>
            </Fact>
          )}
          {context.viewport && (
            <Fact label={messages.viewport}>
              {context.viewport.width}×{context.viewport.height}
            </Fact>
          )}
          {context.user && (
            <Fact label={messages.sentBy}>
              {context.user.name && <span className="me-1">{context.user.name}</span>}
              <span className="font-mono text-xs text-fg-muted">{context.user.email}</span>
            </Fact>
          )}
        </dl>
      </section>
      <section
        className="flex flex-col gap-2 border-t border-line pt-3"
        data-guide="console-feedback-github"
      >
        <h4 className="text-xs font-semibold tracking-wide text-fg-muted uppercase">
          <FormattedMessage {...messages.github} />
        </h4>
        {item.githubIssueUrl ? (
          <div className="flex items-center gap-2 text-sm">
            <a
              href={item.githubIssueUrl}
              target="_blank"
              rel="noreferrer"
              className="min-w-0 flex-1 wrap-break-word text-signal-600 underline"
            >
              {item.githubIssueUrl}
            </a>
            <Button
              variant="ghost"
              onPress={() => change.mutate({ githubIssueUrl: "" })}
              isDisabled={change.isPending}
            >
              <FormattedMessage {...messages.unlink} />
            </Button>
          </div>
        ) : (
          <>
            <a
              href={issueUrl(build.sourceUrl, item, labels, { withSender, withEmail })}
              target="_blank"
              rel="noreferrer"
              className={buttonClasses("secondary")}
              data-guide="console-feedback-open-issue"
            >
              <ExternalLink aria-hidden className="size-4" />
              <FormattedMessage {...messages.openIssue} />
            </a>
            <Checkbox isSelected={withSender} onChange={setWithSender}>
              <FormattedMessage {...messages.withSender} />
            </Checkbox>
            {withSender && (
              <Checkbox isSelected={withEmail} onChange={setWithEmail} className="ms-6">
                <FormattedMessage {...messages.withEmail} />
              </Checkbox>
            )}
            <form
              className="flex items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (validIssue) change.mutate({ githubIssueUrl: trimmed });
              }}
            >
              <TextField
                label={f(messages.issueField)}
                value={issue}
                onChange={setIssue}
                type="url"
                placeholder={`${build.sourceUrl}/issues/…`}
                className="min-w-0 flex-1"
                data-guide="console-feedback-issue"
              />
              <Button type="submit" isDisabled={!validIssue || change.isPending}>
                <FormattedMessage {...messages.link} />
              </Button>
            </form>
          </>
        )}
      </section>
      {change.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, change.error)}
        </p>
      )}
      {/* The decision stays in view however long the text. */}
      <div className="sticky -bottom-4 -mx-4 mt-auto flex justify-end border-t border-line bg-surface px-4 py-3">
        <Button
          variant={item.status === "open" ? "primary" : "secondary"}
          onPress={() => change.mutate({ status: item.status === "open" ? "closed" : "open" })}
          isDisabled={change.isPending}
          data-guide="console-feedback-status"
        >
          <FormattedMessage {...(item.status === "open" ? messages.closeItem : messages.reopen)} />
        </Button>
      </div>
    </aside>
  );
}

/** This superadmin's emails about new feedback: applied as soon as it changes. */
function NoticesToggle() {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const settings = useQuery(consoleSettingsQuery);
  const change = useMutation({ mutationFn: (on: boolean) => setFeedbackNotices(queryClient, on) });
  if (!settings.data) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <Checkbox
        isSelected={change.isPending ? change.variables : settings.data.feedbackNotices}
        onChange={(on) => change.mutate(on)}
        isDisabled={change.isPending}
        data-guide="console-feedback-notices"
      >
        <FormattedMessage {...messages.notices} />
      </Checkbox>
      {change.error && (
        <p role="alert" className="text-xs text-error-fg">
          {errorMessage(intl, change.error)}
        </p>
      )}
    </div>
  );
}

/** The feedback inbox (spec §13): open items by default, a side panel for the selected one. */
export function AdminFeedbackPage() {
  usePageGuide(TOURS["console.feedback"]);
  const intl = useIntl();
  // The filter and the selected item live in the address: a reload or a link keeps them.
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/admin/feedback" });
  const filter: FeedbackFilter = search.show ?? "open";
  const selected = search.item ?? null;
  const setFilter = (show: FeedbackFilter) =>
    void navigate({
      search: (prev) => ({ ...prev, show: show === "open" ? undefined : show }),
      replace: true,
    });
  const setSelected = (item: string | null) =>
    void navigate({ search: (prev) => ({ ...prev, item: item ?? undefined }), replace: true });
  const [page, setPage] = useState(0);
  const [size, setSize] = usePageSize("feedback");
  const inbox = useQuery(feedbackInboxQuery(filter, page, size));
  const items = inbox.data?.items ?? [];
  // The panel keeps the item it shows after a status change moves it out of the filter.
  const [shown, setShown] = useState<FeedbackItem | null>(null);
  const current = items.find((item) => item.id === selected) ?? null;
  useEffect(() => {
    if (current) setShown(current);
    else if (!selected) setShown(null);
  }, [current, selected]);
  const total = inbox.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / size));

  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      help={<FormattedMessage {...messages.intro} />}
      actions={<NoticesToggle />}
    >
      <Toolbar>
        <Select
          label={intl.formatMessage(messages.show)}
          value={filter}
          onChange={(key) => {
            setFilter((key ?? "open") as FeedbackFilter);
            setPage(0);
          }}
          className="w-36"
          data-guide="console-feedback-filter"
        >
          <SelectItem id="open">{intl.formatMessage(messages.open)}</SelectItem>
          <SelectItem id="closed">{intl.formatMessage(messages.closed)}</SelectItem>
          <SelectItem id="all">{intl.formatMessage(messages.all)}</SelectItem>
        </Select>
        {inbox.data && (
          <p className="ms-auto pb-2 text-xs text-fg-muted" aria-live="polite">
            <FormattedMessage {...countShown} values={{ total }} />
          </p>
        )}
      </Toolbar>
      {inbox.isPending && (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      )}
      {inbox.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, inbox.error)}
        </p>
      )}
      {inbox.data && (
        <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <div className="min-h-0 flex-1 overflow-auto rounded-panel border border-line">
              <Table
                aria-label={intl.formatMessage(messages.tableLabel)}
                selectionMode="single"
                selectionBehavior="replace"
                selectedKeys={selected ? [selected] : []}
                onSelectionChange={(keys) => {
                  const [key] = keys === "all" ? [] : [...keys];
                  setSelected(key === undefined ? null : String(key));
                }}
                data-guide="console-feedback"
              >
                <TableHeader>
                  <Column>{intl.formatMessage(messages.when)}</Column>
                  <Column isRowHeader>{intl.formatMessage(messages.who)}</Column>
                  <Column>{intl.formatMessage(messages.kind)}</Column>
                  <Column className="hidden min-[90rem]:table-cell">
                    {intl.formatMessage(messages.page)}
                  </Column>
                  <Column className="w-full">{intl.formatMessage(messages.text)}</Column>
                  <Column>{intl.formatMessage(messages.status)}</Column>
                </TableHeader>
                <TableBody items={items} renderEmptyState={() => intl.formatMessage(messages.none)}>
                  {(item) => (
                    <Row id={item.id} data-guide="console-feedback-row">
                      <Cell className="whitespace-nowrap">
                        {formatDateTime(intl, item.createdAt)}
                      </Cell>
                      <Cell>
                        <span className="block max-w-40 wrap-break-word">
                          {senderName(item) || intl.formatMessage(messages.deletedAccount)}
                        </span>
                      </Cell>
                      <Cell className="whitespace-nowrap">
                        {intl.formatMessage(feedbackKindMessages[item.kind])}
                      </Cell>
                      <Cell className="hidden min-[90rem]:table-cell">
                        <span
                          className="block max-w-48 wrap-break-word"
                          title={item.context.path || item.context.route}
                        >
                          {item.context.project?.title ?? (
                            <span className="font-mono text-xs">
                              {item.context.route || item.context.path}
                            </span>
                          )}
                        </span>
                      </Cell>
                      <Cell>
                        <span className="min-w-48 break-words">{item.text}</span>
                      </Cell>
                      <Cell>
                        <StatusBadge status={item.status} />
                      </Cell>
                    </Row>
                  )}
                </TableBody>
              </Table>
            </div>
            <Pager
              label={intl.formatMessage(messages.paging)}
              page={page}
              pages={pages}
              hasNext={page + 1 < pages}
              onPage={setPage}
              size={size}
              onSize={(next) => {
                setSize(next);
                setPage(0);
              }}
              guide="console-feedback-pager"
            />
          </div>
          {shown ? (
            <FeedbackPanel
              key={shown.id}
              item={current && current.updatedAt >= shown.updatedAt ? current : shown}
              onClose={() => setSelected(null)}
              onChanged={setShown}
            />
          ) : (
            <p className="hidden text-sm text-fg-muted lg:block lg:w-[22rem] lg:shrink-0 xl:w-[26rem] lg:rounded-panel lg:border lg:border-dashed lg:border-line lg:p-4">
              <FormattedMessage {...messages.pick} />
            </p>
          )}
        </div>
      )}
    </ConsolePage>
  );
}
