import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Cell,
  Checkbox,
  Column,
  Row,
  Select,
  SelectItem,
  Table,
  TableBody,
  TableHeader,
  TextField,
} from "@yggdrasil/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { ConsolePage, Panel, STICKY_HEADER, Toolbar } from "./ConsolePage.tsx";
import {
  adminRequestsQuery,
  consoleSettingsQuery,
  filterRequests,
  isOpen,
  markRequestsSeen,
  type ProjectRequest,
  type RequestFilter,
  type RequestStatus,
  setRequestDigest,
  setRequestNotices,
} from "./data.ts";
import { RequestActions, rowActionKey } from "./RequestPage.tsx";
import { RequestStatusBadge, requestStatusMessages, supportMessages } from "./requestStatus.tsx";

const messages = defineMessages({
  heading: { id: "admin.requests.heading", defaultMessage: "Project requests" },
  loading: { id: "admin.requests.loading", defaultMessage: "Loading requests…" },
  filter: { id: "admin.requests.filter", defaultMessage: "Filter by title, name or email" },
  show: { id: "admin.requests.show", defaultMessage: "Show" },
  open: { id: "admin.requests.open", defaultMessage: "Open" },
  all: { id: "admin.requests.all", defaultMessage: "All" },
  tableLabel: { id: "admin.requests.tableLabel", defaultMessage: "Project requests" },
  project: { id: "admin.requests.project", defaultMessage: "Project" },
  requester: { id: "admin.requests.requester", defaultMessage: "Requester" },
  support: { id: "admin.requests.support", defaultMessage: "Support" },
  received: { id: "admin.requests.received", defaultMessage: "Received" },
  none: { id: "admin.requests.none", defaultMessage: "No requests match." },
  data: { id: "admin.requests.data", defaultMessage: "Data" },
  annotators: { id: "admin.requests.annotators", defaultMessage: "Readers" },
  actions: { id: "admin.requests.actions", defaultMessage: "Actions" },
  formsOnly: { id: "admin.requests.formsOnly", defaultMessage: "Clinical forms only" },
  notices: {
    id: "admin.requests.notices",
    defaultMessage: "Email me new requests",
  },
  digest: {
    id: "admin.requests.digest",
    defaultMessage: "As one daily email",
  },
});

const countShown = defineMessage<{ shown: number; total: number }>({
  id: "admin.requests.countShown",
  defaultMessage: "{shown, number} of {total, plural, one {# request} other {# requests}}",
});

const STATUSES: readonly RequestStatus[] = ["pending", "details-requested", "approved", "declined"];

/** This superadmin's emails about new requests: applied as soon as it changes. */
function NoticesToggle() {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const settings = useQuery(consoleSettingsQuery);
  const change = useMutation({ mutationFn: (on: boolean) => setRequestNotices(queryClient, on) });
  const digest = useMutation({ mutationFn: (on: boolean) => setRequestDigest(queryClient, on) });
  if (!settings.data) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <Checkbox
        isSelected={change.isPending ? change.variables : settings.data.requestNotices}
        onChange={(on) => change.mutate(on)}
        isDisabled={change.isPending}
        data-guide="console-request-notices"
      >
        <FormattedMessage {...messages.notices} />
      </Checkbox>
      {settings.data.requestNotices && (
        <Checkbox
          isSelected={digest.isPending ? digest.variables : settings.data.requestDigest}
          onChange={(on) => digest.mutate(on)}
          isDisabled={digest.isPending}
          data-guide="console-request-digest"
        >
          <FormattedMessage {...messages.digest} />
        </Checkbox>
      )}
      {(change.error ?? digest.error) && (
        <p role="alert" className="text-xs text-error-fg">
          {errorMessage(intl, change.error ?? digest.error)}
        </p>
      )}
    </div>
  );
}

/** The modalities a request names, or that it needs clinical forms only. */
export function RequestData({ request }: { request: ProjectRequest }) {
  const intl = useIntl();
  return request.modalities.length > 0
    ? intl.formatList(request.modalities, { type: "unit" })
    : intl.formatMessage(messages.formsOnly);
}

/** The requests inbox (spec §13): open requests by default, any status on demand. */
export function AdminRequestsPage() {
  usePageGuide(TOURS["console.requests"]);
  const intl = useIntl();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const requests = useQuery(adminRequestsQuery);
  // What the inbox has shown is no longer unread for this superadmin: once per visit, not on
  // every refetch.
  const marked = useRef(false);
  const shown = requests.isSuccess;
  useEffect(() => {
    if (!shown || marked.current) return;
    marked.current = true;
    void markRequestsSeen(queryClient).catch(() => undefined);
  }, [shown, queryClient]);
  const [filter, setFilter] = useState<RequestFilter>("open");
  const [text, setText] = useState("");
  const rows = useMemo(
    () => filterRequests(requests.data ?? [], filter, text),
    [requests.data, filter, text],
  );

  return (
    <ConsolePage title={<FormattedMessage {...messages.heading} />} actions={<NoticesToggle />}>
      <Toolbar>
        <TextField
          label={intl.formatMessage(messages.filter)}
          value={text}
          onChange={setText}
          type="search"
          className="w-64"
          data-guide="console-request-filter"
        />
        <Select
          label={intl.formatMessage(messages.show)}
          value={filter}
          onChange={(key) => setFilter((key ?? "open") as RequestFilter)}
          className="w-44"
          data-guide="console-request-status-filter"
        >
          <SelectItem id="open">{intl.formatMessage(messages.open)}</SelectItem>
          {STATUSES.map((status) => (
            <SelectItem key={status} id={status}>
              {intl.formatMessage(requestStatusMessages[status])}
            </SelectItem>
          ))}
          <SelectItem id="all">{intl.formatMessage(messages.all)}</SelectItem>
        </Select>
        {requests.data && (
          <p className="ms-auto pb-2 text-xs text-fg-muted" aria-live="polite">
            <FormattedMessage
              {...countShown}
              values={{ shown: rows.length, total: requests.data.length }}
            />
          </p>
        )}
      </Toolbar>
      {requests.isPending && (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      )}
      {requests.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, requests.error)}
        </p>
      )}
      {requests.data && (
        <Panel className="flex-1" bodyClassName="px-3 pb-2">
          {/* Keys of the grid's rows, captured before its type-to-select (rowActionKey). */}
          <div onKeyDownCapture={rowActionKey}>
            <Table
              aria-label={intl.formatMessage(messages.tableLabel)}
              data-guide="console-requests"
              // Enter (or a click) on a row opens the request, where every action is a Tab stop.
              onRowAction={(key) =>
                void navigate({
                  to: "/admin/requests/$requestId",
                  params: { requestId: String(key) },
                })
              }
            >
              <TableHeader className={STICKY_HEADER}>
                <Column isRowHeader>{intl.formatMessage(messages.project)}</Column>
                <Column>{intl.formatMessage(messages.requester)}</Column>
                <Column className="max-xl:hidden">{intl.formatMessage(messages.data)}</Column>
                <Column className="text-end max-lg:hidden">
                  {intl.formatMessage(messages.annotators)}
                </Column>
                <Column className="max-md:hidden">{intl.formatMessage(messages.received)}</Column>
                <Column className="sticky end-0 bg-surface">
                  <span className="sr-only">{intl.formatMessage(messages.actions)}</span>
                </Column>
              </TableHeader>
              <TableBody items={rows} renderEmptyState={() => intl.formatMessage(messages.none)}>
                {(request) => (
                  <Row id={request.id} data-guide="console-request-row">
                    <Cell>
                      <div className="flex max-w-96 min-w-44 flex-col items-start gap-0.5">
                        <Link
                          to="/admin/requests/$requestId"
                          params={{ requestId: request.id }}
                          className="rounded-control font-medium break-words underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
                          title={request.projectTitle}
                        >
                          {request.projectTitle}
                        </Link>
                        <span className="text-xs break-all text-fg-muted">
                          {request.institution}
                        </span>
                        <RequestStatusBadge status={request.status} />
                      </div>
                    </Cell>
                    <Cell>
                      <div className="flex max-w-64 min-w-0 flex-col">
                        <span className="wrap-anywhere">{request.requesterName}</span>
                        <span className="wrap-anywhere text-xs text-fg-muted" title={request.email}>
                          {request.email}
                        </span>
                      </div>
                    </Cell>
                    <Cell className="max-xl:hidden">
                      <div className="flex max-w-64 flex-col">
                        <span className="break-words">
                          <RequestData request={request} />
                        </span>
                        <span className="text-xs text-fg-muted">
                          {intl.formatMessage(messages.support)}
                          {": "}
                          {intl.formatMessage(supportMessages[request.support])}
                        </span>
                      </div>
                    </Cell>
                    <Cell className="text-end tabular-nums max-lg:hidden">
                      {intl.formatNumber(request.annotators)}
                    </Cell>
                    <Cell className="whitespace-nowrap max-md:hidden">
                      {formatDateTime(intl, request.createdAt)}
                    </Cell>
                    <Cell className="sticky end-0 bg-surface text-end">
                      {isOpen(request) && <RequestActions request={request} compact />}
                    </Cell>
                  </Row>
                )}
              </TableBody>
            </Table>
          </div>
        </Panel>
      )}
    </ConsolePage>
  );
}
