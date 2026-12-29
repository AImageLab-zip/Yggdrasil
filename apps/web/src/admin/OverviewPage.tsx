/**
 * The console's start page: the figures that matter at a glance, the requests waiting for a
 * decision (decided right here), what needs attention, the services and who is online, and the
 * next maintenance window.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  buttonClasses,
  Cell,
  Column,
  Row,
  Stat,
  Table,
  TableBody,
  TableHeader,
} from "@yggdrasil/ui";
import { ArrowRight, CalendarClock, CircleAlert, CircleCheck } from "lucide-react";
import type { ReactNode } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api, unwrap } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { ConsolePage, Panel, STICKY_HEADER } from "./ConsolePage.tsx";
import { DemoStrip } from "./DemoAccounts.tsx";
import {
  type AdminProject,
  activityQuery,
  adminMaintenanceQuery,
  adminRequestsQuery,
  healthQuery,
  isOpen,
  type ProjectSort,
  projectCountQuery,
} from "./data.ts";
import { formatBytes, formatWhen } from "./format.ts";
import { OpenWindowLine } from "./Maintenance.tsx";
import { NewProjectButton, RequestActions } from "./RequestPage.tsx";
import { RequestData } from "./RequestsPage.tsx";
import { RequestStatusBadge } from "./requestStatus.tsx";
import { HealthBadge, healthWarnings, lowDisk, Services } from "./Services.tsx";

const messages = defineMessages({
  heading: { id: "admin.overview.heading", defaultMessage: "Overview" },
  projects: { id: "admin.overview.projects", defaultMessage: "Projects" },
  online: { id: "admin.overview.online", defaultMessage: "Online now" },
  jobs: { id: "admin.overview.jobs", defaultMessage: "Failed jobs, 24\u00a0h" },
  email: { id: "admin.overview.email", defaultMessage: "Emails sent, 24\u00a0h" },
  requests: { id: "admin.overview.requests", defaultMessage: "Project requests" },
  allRequests: { id: "admin.overview.allRequests", defaultMessage: "All requests" },
  noRequests: {
    id: "admin.overview.noRequests",
    defaultMessage: "No requests waiting.",
  },
  project: { id: "admin.overview.project", defaultMessage: "Project" },
  requester: { id: "admin.overview.requester", defaultMessage: "Requested by" },
  data: { id: "admin.overview.data", defaultMessage: "Data" },
  readers: { id: "admin.overview.readers", defaultMessage: "Readers" },
  received: { id: "admin.overview.received", defaultMessage: "Received" },
  actions: { id: "admin.overview.actions", defaultMessage: "Actions" },
  services: { id: "admin.overview.services", defaultMessage: "Services" },
  openStatus: { id: "admin.overview.openStatus", defaultMessage: "Status page" },
  whoIsOnline: { id: "admin.overview.whoIsOnline", defaultMessage: "Online now" },
  nobody: { id: "admin.overview.nobody", defaultMessage: "Nobody in the last 15 minutes." },
  maintenance: { id: "admin.overview.maintenance", defaultMessage: "Maintenance" },
  nothingScheduled: {
    id: "admin.overview.nothingScheduled",
    defaultMessage: "Nothing scheduled.",
  },
  schedule: { id: "admin.overview.schedule", defaultMessage: "Schedule" },
  manage: { id: "admin.overview.manage", defaultMessage: "Manage" },
  storage: { id: "admin.overview.storage", defaultMessage: "Storage used" },
  attention: { id: "admin.overview.attention", defaultMessage: "Needs attention" },
  allClear: { id: "admin.overview.allClear", defaultMessage: "Nothing needs attention." },
  servicesDegraded: {
    id: "admin.overview.servicesDegraded",
    defaultMessage: "A service is unavailable",
  },
  servicesWarn: {
    id: "admin.overview.servicesWarn",
    defaultMessage: "Late or failed jobs, or failed emails",
  },
  workerNotSeen: {
    id: "admin.overview.workerNotSeen",
    defaultMessage: "The export worker is not running",
  },
  legalTexts: { id: "admin.overview.legalTexts", defaultMessage: "Privacy notice and terms" },
  keysMissing: {
    id: "admin.overview.keysMissing",
    defaultMessage: "Server-managed keys are missing",
  },
});

const storageLine = defineMessage<{ allocated: string }>({
  id: "admin.overview.storageLine",
  defaultMessage: "of {allocated} in quotas",
});

const legalTextsMissing = defineMessage<{ settings: string; held: string }>({
  id: "admin.overview.legalTextsMissing",
  defaultMessage:
    "Not published yet. Set {settings}.{held, select, true { Public sign-up stays closed until then.} other {}}",
});

const nearQuota = defineMessage<{ percent: number }>({
  id: "admin.overview.nearQuota",
  defaultMessage: "Storage at {percent, number, ::percent} of its quota",
});

const diskLow = defineMessage<{ percent: number }>({
  id: "admin.overview.diskLow",
  defaultMessage: "Database disk filling up: {percent, number, ::percent} free",
});

const projectsLine = defineMessage<{ active: number; setup: number }>({
  id: "admin.overview.projectsLine",
  defaultMessage: "{active, number} active · {setup, number} being set up",
});

const onlineLine = defineMessage<{ uploads: number; sessions: number }>({
  id: "admin.overview.onlineLine",
  defaultMessage:
    "{sessions, number} annotating · {uploads, plural, one {# upload} other {# uploads}}",
});

const jobsLine = defineMessage<{ running: number; due: number }>({
  id: "admin.overview.jobsLine",
  defaultMessage: "{running, number} running · {due, number} waiting",
});

const emailLine = defineMessage<{ failed: number }>({
  id: "admin.overview.emailLine",
  defaultMessage: "{failed, plural, =0 {none failed} one {# failed} other {# failed}}",
});

const lastWindow = defineMessage<{ when: string }>({
  id: "admin.overview.lastWindow",
  defaultMessage: "Nothing scheduled. Last: {when}.",
});

const moreOnline = defineMessage<{ count: number }>({
  id: "admin.overview.moreOnline",
  defaultMessage: "and {count, number} more",
});

function Kpi({
  label,
  value,
  line,
  tone,
  guide,
  to,
}: {
  label: ReactNode;
  value: ReactNode;
  line?: ReactNode;
  tone?: "warn";
  guide: string;
  /** The page the figure comes from: the tile opens it. */
  to?: "/admin/projects" | "/admin/status";
}) {
  return (
    <Stat
      label={label}
      value={value}
      detail={line}
      tone={tone}
      data-guide={guide}
      link={
        to
          ? ({ className, children }) => (
              <Link to={to} className={className} data-guide={guide}>
                {children}
              </Link>
            )
          : undefined
      }
    />
  );
}

function Figures() {
  const intl = useIntl();
  const total = useQuery(projectCountQuery([]));
  const active = useQuery(projectCountQuery(["active"]));
  const setup = useQuery(projectCountQuery(["shell", "keyed"]));
  const activity = useQuery(activityQuery);
  const health = useQuery(healthQuery);
  const n = (value: number | undefined) => (value === undefined ? "–" : intl.formatNumber(value));
  const failed = health.data?.queue.failed24H;
  return (
    <div
      className="grid shrink-0 grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5"
      data-guide="console-overview-figures"
    >
      <Kpi
        label={<FormattedMessage {...messages.projects} />}
        value={n(total.data)}
        line={
          active.data !== undefined &&
          setup.data !== undefined &&
          intl.formatMessage(projectsLine, { active: active.data, setup: setup.data })
        }
        guide="console-overview-projects"
        to="/admin/projects"
      />
      <Kpi
        label={<FormattedMessage {...messages.online} />}
        value={n(activity.data?.online.length)}
        line={
          activity.data &&
          intl.formatMessage(onlineLine, {
            sessions: activity.data.inProgress.annotationSessions,
            uploads: activity.data.inProgress.uploads,
          })
        }
        guide="console-overview-online"
        to="/admin/status"
      />
      <Kpi
        label={<FormattedMessage {...messages.jobs} />}
        value={n(failed)}
        tone={failed ? "warn" : undefined}
        line={
          health.data &&
          intl.formatMessage(jobsLine, {
            running: health.data.queue.running,
            due: health.data.queue.due,
          })
        }
        guide="console-overview-jobs"
        to="/admin/status"
      />
      <Kpi
        label={<FormattedMessage {...messages.email} />}
        value={n(health.data?.email.sent24H)}
        tone={health.data?.email.failed24H ? "warn" : undefined}
        line={health.data && intl.formatMessage(emailLine, { failed: health.data.email.failed24H })}
        guide="console-overview-email"
      />
      <Kpi
        label={<FormattedMessage {...messages.storage} />}
        value={health.data ? formatBytes(intl, health.data.storageUse.usedBytes) : "–"}
        line={
          health.data &&
          intl.formatMessage(storageLine, {
            allocated: formatBytes(intl, health.data.storageUse.allocatedBytes),
          })
        }
        guide="console-overview-storage"
        to="/admin/projects"
      />
    </div>
  );
}

/** Of a project, the share of its storage quota above which it needs attention. */
const NEAR_QUOTA = 0.9;
/** Projects looked at per kind of trouble. */
const ATTENTION_PAGE = 10;
const LIVE = ["active", "read-only"] as const;

/** The projects first by `sort` (the server sorts every project), among the live ones. */
function worstProjects(sort: ProjectSort, order: "asc" | "desc") {
  return {
    queryKey: ["admin", "projects", "table", "attention", sort, order],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/admin/projects", {
          params: { query: { sort, order, limit: ATTENTION_PAGE, status: [...LIVE] } },
        }),
      ).items,
  };
}

interface Trouble {
  readonly key: string;
  readonly text: string;
  readonly project?: Pick<AdminProject, "id" | "title">;
  /** What it is about, when that is neither a project nor a service. */
  readonly label?: string;
}

/** What needs a superadmin, worst first: services, then projects near trouble. */
export function troubles(
  intl: ReturnType<typeof useIntl>,
  health: Parameters<typeof healthWarnings>[0] | undefined,
  storage: readonly AdminProject[],
): Trouble[] {
  const out: Trouble[] = [];
  if (health) {
    const down =
      [health.database, health.storage, health.email].some((probe) => probe.status !== "ok") ||
      health.queue.status !== "ok" ||
      health.migrations.pending;
    if (down) out.push({ key: "services", text: intl.formatMessage(messages.servicesDegraded) });
    const free = lowDisk(health);
    if (free !== null) {
      out.push({ key: "disk", text: intl.formatMessage(diskLow, { percent: free }) });
    }
    if (health.exportWorker.status === "not-seen") {
      out.push({ key: "worker", text: intl.formatMessage(messages.workerNotSeen) });
    }
    if (health.projectKeys.status === "missing") {
      out.push({ key: "keys", text: intl.formatMessage(messages.keysMissing) });
    }
    if (!down && healthWarnings(health)) {
      out.push({ key: "warnings", text: intl.formatMessage(messages.servicesWarn) });
    }
    const { missing, signUpHeld } = health.legalTexts;
    if (missing.length > 0) {
      out.push({
        key: "legal",
        label: intl.formatMessage(messages.legalTexts),
        text: intl.formatMessage(legalTextsMissing, {
          settings: intl.formatList(missing),
          held: String(signUpHeld),
        }),
      });
    }
  }
  for (const project of storage) {
    const quota = project.quotas.storageBytes;
    const share = quota > 0 ? project.usage.storageBytes / quota : 0;
    if (share < NEAR_QUOTA) continue;
    out.push({
      key: `storage-${project.id}`,
      text: intl.formatMessage(nearQuota, { percent: share }),
      project,
    });
  }
  return out;
}

function Attention() {
  const intl = useIntl();
  const health = useQuery(healthQuery);
  const storage = useQuery(worstProjects("storage", "desc"));
  const loaded = health.data && storage.data;
  const items = troubles(intl, health.data, storage.data ?? []);
  return (
    <Panel
      title={<FormattedMessage {...messages.attention} />}
      labelledBy="overview-attention"
      className="lg:col-span-3"
      bodyClassName="max-h-48 overflow-auto px-3 pb-2"
      guide="console-overview-attention"
    >
      {loaded && items.length === 0 && (
        <p className="flex items-center gap-2 py-2 text-sm text-fg-muted">
          <CircleCheck aria-hidden className="size-4 shrink-0 text-ok-fg" />
          <FormattedMessage {...messages.allClear} />
        </p>
      )}
      <ul className="flex flex-col text-sm">
        {items.map((item) => (
          <li
            key={item.key}
            className="flex items-center gap-2 border-b border-line py-1.5 last:border-0"
          >
            <CircleAlert aria-hidden className="size-4 shrink-0 text-warn-fg" />
            {item.project ? (
              <Link
                to="/admin/projects/$projectId"
                params={{ projectId: item.project.id }}
                className="font-medium underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
              >
                {item.project.title}
              </Link>
            ) : item.label ? (
              <span className="shrink-0 font-medium">{item.label}</span>
            ) : (
              <Link
                to="/admin/status"
                className="font-medium underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
              >
                <FormattedMessage {...messages.services} />
              </Link>
            )}
            <span className="min-w-0 wrap-anywhere text-fg-muted">{item.text}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Requests() {
  const intl = useIntl();
  const requests = useQuery(adminRequestsQuery);
  const open = (requests.data ?? []).filter(isOpen);
  return (
    <Panel
      title={<FormattedMessage {...messages.requests} />}
      labelledBy="overview-requests"
      actions={
        <Link
          to="/admin/requests"
          className={`${buttonClasses("ghost")} focus-visible:focus-ring`}
          data-guide="console-overview-all-requests"
        >
          <FormattedMessage {...messages.allRequests} />
          <ArrowRight aria-hidden className="rtl:-scale-x-100" />
        </Link>
      }
      className="lg:col-span-3"
      bodyClassName="px-3 pb-2"
      guide="console-overview-requests"
    >
      {requests.isError && (
        <p role="alert" className="py-3 text-sm text-error-fg">
          {errorMessage(intl, requests.error)}
        </p>
      )}
      {requests.data && open.length === 0 && (
        <p className="flex items-center gap-2 py-3 text-sm text-fg-muted">
          <CircleCheck aria-hidden className="size-4 shrink-0 text-ok-fg" />
          <FormattedMessage {...messages.noRequests} />
        </p>
      )}
      {open.length > 0 && (
        <Table aria-label={intl.formatMessage(messages.requests)}>
          <TableHeader className={STICKY_HEADER}>
            <Column isRowHeader>{intl.formatMessage(messages.project)}</Column>
            <Column className="max-xl:hidden">{intl.formatMessage(messages.requester)}</Column>
            <Column className="max-2xl:hidden">{intl.formatMessage(messages.data)}</Column>
            <Column className="text-end max-2xl:hidden">
              {intl.formatMessage(messages.readers)}
            </Column>
            <Column className="max-md:hidden">{intl.formatMessage(messages.received)}</Column>
            <Column className="sticky end-0 bg-surface">
              <span className="sr-only">{intl.formatMessage(messages.actions)}</span>
            </Column>
          </TableHeader>
          <TableBody items={open}>
            {(request) => (
              <Row id={request.id} data-guide="console-overview-request">
                <Cell>
                  <div className="flex max-w-80 min-w-36 flex-col items-start gap-0.5">
                    <Link
                      to="/admin/requests/$requestId"
                      params={{ requestId: request.id }}
                      className="rounded-control font-medium break-words underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
                      title={request.projectTitle}
                    >
                      {request.projectTitle}
                    </Link>
                    <span className="text-xs break-all text-fg-muted">{request.institution}</span>
                    <RequestStatusBadge status={request.status} />
                  </div>
                </Cell>
                <Cell className="max-xl:hidden">
                  <span className="max-w-48 break-words">{request.requesterName}</span>
                </Cell>
                <Cell className="max-2xl:hidden">
                  <RequestData request={request} />
                </Cell>
                <Cell className="text-end tabular-nums max-2xl:hidden">
                  {intl.formatNumber(request.annotators)}
                </Cell>
                <Cell className="whitespace-nowrap max-md:hidden">
                  {formatDateTime(intl, request.createdAt, "date")}
                </Cell>
                <Cell className="sticky end-0 bg-surface text-end">
                  <RequestActions request={request} compact />
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      )}
    </Panel>
  );
}

function StatusCard() {
  const intl = useIntl();
  const activity = useQuery(activityQuery);
  const online = activity.data?.online ?? [];
  const shown = online.slice(0, 6);
  return (
    <Panel
      title={<FormattedMessage {...messages.services} />}
      labelledBy="overview-services"
      actions={
        <Link
          to="/admin/status"
          className={`${buttonClasses("ghost")} focus-visible:focus-ring`}
          data-guide="console-overview-status"
        >
          <FormattedMessage {...messages.openStatus} />
          <ArrowRight aria-hidden className="rtl:-scale-x-100" />
        </Link>
      }
      className="lg:col-start-4 lg:row-span-4 lg:row-start-1"
      bodyClassName="flex flex-col gap-3 px-3 pb-3"
    >
      <Services compact />
      <section aria-labelledby="overview-online" className="flex flex-col gap-1">
        <h3 id="overview-online" className="text-sm font-semibold">
          <FormattedMessage {...messages.whoIsOnline} />
        </h3>
        {activity.data && online.length === 0 && (
          <p className="text-xs text-fg-muted">
            <FormattedMessage {...messages.nobody} />
          </p>
        )}
        <ul className="flex flex-col text-sm" data-guide="console-overview-online-list">
          {shown.map((user) => (
            <li
              key={user.userId}
              className="flex items-center gap-2 border-b border-line py-1.5 last:border-0"
            >
              <span aria-hidden className="size-2 shrink-0 bg-ok-fg" />
              <Link
                to="/admin/users/$userId"
                params={{ userId: user.userId }}
                className="min-w-0 wrap-anywhere rounded-control underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
              >
                {user.displayName ?? user.email}
              </Link>
            </li>
          ))}
        </ul>
        {online.length > shown.length && (
          <p className="text-xs text-fg-muted">
            {intl.formatMessage(moreOnline, { count: online.length - shown.length })}
          </p>
        )}
      </section>
    </Panel>
  );
}

function MaintenanceStrip() {
  const intl = useIntl();
  const maintenance = useQuery(adminMaintenanceQuery);
  const data = maintenance.data;
  const last = data?.windows.find((window) => window.state !== "scheduled");
  return (
    <section
      aria-labelledby="overview-maintenance"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-panel border border-line bg-surface px-4 py-3 lg:col-span-3"
      data-guide="console-overview-maintenance"
    >
      <h2 id="overview-maintenance" className="text-sm font-semibold">
        <FormattedMessage {...messages.maintenance} />
      </h2>
      <div className="min-w-0 flex-1 text-sm">
        {data?.open ? (
          <OpenWindowLine window={data.open} />
        ) : (
          data && (
            <span className="text-fg-muted">
              {last
                ? intl.formatMessage(lastWindow, { when: formatWhen(intl, last.startsAt, "") })
                : intl.formatMessage(messages.nothingScheduled)}
            </span>
          )
        )}
      </div>
      <Link
        to="/admin/status"
        className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
      >
        <CalendarClock aria-hidden />
        <FormattedMessage {...(data?.open ? messages.manage : messages.schedule)} />
      </Link>
    </section>
  );
}

export function AdminOverviewPage() {
  usePageGuide(TOURS["console.overview"], "console");
  const health = useQuery(healthQuery);
  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      badges={health.data && <HealthBadge health={health.data} />}
      actions={<NewProjectButton />}
      guide="console-overview"
      className="overflow-auto lg:overflow-hidden"
    >
      <Figures />
      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-4 lg:grid-rows-[minmax(0,1fr)_auto_auto_auto]">
        <Requests />
        <StatusCard />
        <Attention />
        <DemoStrip />
        <MaintenanceStrip />
      </div>
    </ConsolePage>
  );
}
