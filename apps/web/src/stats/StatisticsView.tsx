/**
 * The statistics page's content (spec §6, since 1.68.0). Nothing is computed in this browser:
 *
 * - **Progress**: every task's items done, each reader's work and time, and the last 30 days, as
 *   the server counts them from plaintext metadata (`GET …/annotations/activity`). Instant on any
 *   project, with or without end-to-end encryption. Admins see every reader, anyone else their
 *   own work.
 * - **Reports**: what the content says (labels, agreement between readers, processors against
 *   readers, corrections, a methods paragraph) is the statistics report, a release the export
 *   worker packages (`statistics-report`, `specs/export/native-v1.md` §11.9): it decrypts what the
 *   project grants it, so no browser downloads and decrypts the whole project. "New report"
 *   opens a new release with the report among its formats; the releases list holds the reports.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Manifest } from "@yggdrasil/specs";
import { buttonClasses, cn, Tab, TabList, TabPanel, Tabs } from "@yggdrasil/ui";
import { FileBarChart, ListChecks } from "lucide-react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { BarList } from "../admin/charts.tsx";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import type { Project } from "../projects/data.ts";
import { useEncryption } from "../projects/encryption.ts";
import { memberName, membersQuery } from "../projects/members.ts";
import { Card, ProgressCard, ReadersCard } from "../projects/ProjectHome.tsx";
import { activityQuery, readerProgress } from "../projects/readers.ts";
import { STATS_TABS, type StatsTab } from "./tabs.ts";

const messages = defineMessages({
  tabs: { id: "stats.tabs", defaultMessage: "Statistics" },
  progress: { id: "stats.tab.progress", defaultMessage: "Progress" },
  reports: { id: "stats.tab.reports", defaultMessage: "Reports" },
  loading: { id: "stats.loading", defaultMessage: "Counting…" },
  time: { id: "stats.time", defaultMessage: "Time annotating" },
  timeOwn: { id: "stats.timeOwn", defaultMessage: "Your time annotating" },
  reader: { id: "stats.time.reader", defaultMessage: "Reader" },
  active: { id: "stats.time.active", defaultMessage: "Active time" },
  sessions: { id: "stats.time.sessions", defaultMessage: "Sessions" },
  items: { id: "stats.time.items", defaultMessage: "Items touched" },
  perItem: { id: "stats.time.perItem", defaultMessage: "Per item" },
  noTime: { id: "stats.time.none", defaultMessage: "No annotation sessions yet." },
  you: { id: "stats.time.you", defaultMessage: "You" },
  formerMember: { id: "stats.time.formerMember", defaultMessage: "Former member" },
  days: { id: "stats.days", defaultMessage: "Submitted, last 30 days" },
  daysOwn: { id: "stats.daysOwn", defaultMessage: "Your submissions, last 30 days" },
  daysEmpty: { id: "stats.days.empty", defaultMessage: "Nothing submitted in the last 30 days." },
  ownOnly: {
    id: "stats.ownOnly",
    defaultMessage: "Your own work. The project's admins see every reader's.",
  },
  reportsTitle: { id: "stats.reports.title", defaultMessage: "Statistics reports" },
  reportsText: {
    id: "stats.reports.text",
    defaultMessage:
      "What the annotations say is computed by the export worker, not in this browser: label counts and sizes, agreement between readers (Cohen's and Fleiss' kappa, Krippendorff's alpha, ICC, Dice and IoU), processors and imported datasets against readers, corrections, and a methods paragraph for a paper.",
  },
  reportsTextServer: {
    id: "stats.reports.textServer",
    defaultMessage:
      "What the annotations say is computed when the report is made: label counts and sizes, agreement between readers (Cohen's and Fleiss' kappa, Krippendorff's alpha, ICC, Dice and IoU), processors and imported datasets against readers, corrections, and a methods paragraph for a paper.",
  },
  reportsHow: {
    id: "stats.reports.how",
    defaultMessage:
      "A report is a release with the statistics report among its formats: choose what it covers as for any release. It holds a page to read, the tables as CSV and the figures as JSON.",
  },
  newReport: { id: "stats.reports.new", defaultMessage: "New report" },
  allReports: { id: "stats.reports.list", defaultMessage: "Releases and reports" },
  reportsAdmins: {
    id: "stats.reports.admins",
    defaultMessage: "Reports are made by the project's admins, as releases are.",
  },
});

const queueMessage = defineMessage<{ count: number }>({
  id: "stats.queue",
  defaultMessage:
    "{count, plural, =0 {Nothing is left in your queue.} one {# item is left in your queue.} other {# items are left in your queue.}}",
});

const TAB_PANEL = "flex min-h-0 flex-col gap-4 pt-4 outline-none";

interface ViewProps {
  project: Project;
  manifest: Manifest | undefined;
  tab: StatsTab;
  onTab: (tab: StatsTab) => void;
}

/** Seconds as "3 h 05 min" (or "12 min", "40 s"). */
export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

export function StatisticsView({ project, tab, onTab }: ViewProps) {
  const intl = useIntl();
  return (
    <Tabs
      selectedKey={tab}
      onSelectionChange={(key) => {
        const next = STATS_TABS.find((t) => t === key);
        if (next) onTab(next);
      }}
      className="min-h-0 flex-1"
    >
      <TabList aria-label={intl.formatMessage(messages.tabs)} data-guide="stats-tabs">
        <Tab id="progress" data-guide="stats-tab-progress">
          <ListChecks aria-hidden />
          <FormattedMessage {...messages.progress} />
        </Tab>
        <Tab id="reports" data-guide="stats-tab-reports">
          <FileBarChart aria-hidden />
          <FormattedMessage {...messages.reports} />
        </Tab>
      </TabList>
      <TabPanel id="progress" className={TAB_PANEL}>
        <ProgressPanel project={project} />
      </TabPanel>
      <TabPanel id="reports" className={TAB_PANEL}>
        <ReportsPanel project={project} />
      </TabPanel>
    </Tabs>
  );
}

function ProgressPanel({ project }: { project: Project }) {
  const intl = useIntl();
  const activity = useQuery(activityQuery(project.id));
  if (activity.isError) {
    return (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, activity.error)}
      </p>
    );
  }
  if (!activity.data) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  const { ownOnly, queueLeft, days } = activity.data;
  return (
    <div className="grid gap-4 lg:grid-cols-2" data-guide="stats-progress">
      {ownOnly && (
        <p className="text-sm text-fg-muted lg:col-span-2" data-guide="stats-own-only">
          <FormattedMessage {...messages.ownOnly} />
        </p>
      )}
      {queueLeft !== null && queueLeft !== undefined && (
        <p className="text-sm lg:col-span-2" data-guide="stats-queue">
          <FormattedMessage {...queueMessage} values={{ count: queueLeft }} />
        </p>
      )}
      <ProgressCard project={project} />
      <DaysCard days={days} ownOnly={ownOnly} />
      {!ownOnly && <ReadersCard project={project} className="lg:col-span-2" />}
      <TimeCard project={project} className="lg:col-span-2" />
    </div>
  );
}

function DaysCard({
  days,
  ownOnly,
}: {
  days: readonly { day: string; submitted: number }[];
  ownOnly: boolean;
}) {
  const intl = useIntl();
  const title = intl.formatMessage(ownOnly ? messages.daysOwn : messages.days);
  const empty = days.every((d) => d.submitted === 0);
  return (
    <Card title={title} guide="stats-days">
      {empty ? (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.daysEmpty} />
        </p>
      ) : (
        <BarList
          label={title}
          guide="stats-days-bars"
          items={days.map((d) => ({
            key: d.day,
            // date: own format, a chart axis of whole UTC days.
            label: intl.formatDate(`${d.day}T12:00:00Z`, {
              weekday: "short",
              day: "numeric",
              month: "short",
              timeZone: "UTC",
            }),
            value: d.submitted,
            valueLabel: intl.formatNumber(d.submitted),
          }))}
        />
      )}
    </Card>
  );
}

const TH = "px-3 py-2 text-start font-medium whitespace-nowrap";
const TD = "px-3 py-2 tabular-nums whitespace-nowrap";

function TimeCard({ project, className }: { project: Project; className?: string }) {
  const intl = useIntl();
  const activity = useQuery(activityQuery(project.id));
  const me = useQuery(meQuery);
  const permissions = project.membership?.permissions ?? [];
  const members = useQuery({
    ...membersQuery(project.id),
    enabled: permissions.includes("members.manage") || permissions.includes("usage.read"),
  });
  const byUser = new Map(members.data?.map((member) => [member.userId, member]));
  const people = readerProgress(activity.data?.readers ?? []).filter(
    (r) => r.kind === "user" && r.sessions > 0,
  );
  const title = intl.formatMessage(activity.data?.ownOnly ? messages.timeOwn : messages.time);
  return (
    <Card title={title} className={className} guide="stats-time">
      {people.length === 0 ? (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.noTime} />
        </p>
      ) : (
        <div className="-mx-4 -mb-4 overflow-auto border-t border-line">
          <table className="w-full text-sm" aria-label={title}>
            <thead className="border-b border-line-strong text-xs text-fg-muted">
              <tr>
                <th scope="col" className={TH}>
                  <FormattedMessage {...messages.reader} />
                </th>
                <th scope="col" className={TH}>
                  <FormattedMessage {...messages.active} />
                </th>
                <th scope="col" className={TH}>
                  <FormattedMessage {...messages.sessions} />
                </th>
                <th scope="col" className={TH}>
                  <FormattedMessage {...messages.items} />
                </th>
                <th scope="col" className={TH}>
                  <FormattedMessage {...messages.perItem} />
                </th>
              </tr>
            </thead>
            <tbody>
              {people.map((person) => {
                const member = byUser.get(person.id);
                const name =
                  person.id === me.data?.id
                    ? intl.formatMessage(messages.you)
                    : member
                      ? (memberName(member) ?? member.email)
                      : intl.formatMessage(messages.formerMember);
                return (
                  <tr
                    key={person.id}
                    className="border-b border-line last:border-0"
                    data-guide="stats-time-row"
                  >
                    <th scope="row" className="px-3 py-2 text-start font-medium">
                      {name}
                    </th>
                    <td className={TD}>{duration(person.activeSeconds)}</td>
                    <td className={TD}>{intl.formatNumber(person.sessions)}</td>
                    <td className={TD}>{intl.formatNumber(person.items)}</td>
                    <td className={cn(TD, "text-fg-muted")}>
                      {person.items > 0 ? duration(person.activeSeconds / person.items) : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function ReportsPanel({ project }: { project: Project }) {
  const intl = useIntl();
  const canExport = !!project.membership?.permissions.includes("data.export");
  const served = useEncryption(project) === "server";
  return (
    <Card title={intl.formatMessage(messages.reportsTitle)} guide="stats-reports">
      <p className="max-w-prose text-sm">
        <FormattedMessage {...(served ? messages.reportsTextServer : messages.reportsText)} />
      </p>
      <p className="max-w-prose text-sm text-fg-muted">
        <FormattedMessage {...messages.reportsHow} />
      </p>
      {canExport ? (
        <div className="flex flex-wrap gap-2">
          <Link
            to="/projects/$projectId/releases"
            params={{ projectId: project.id }}
            search={{ report: true }}
            className={buttonClasses("primary")}
            data-guide="stats-new-report"
          >
            <FileBarChart aria-hidden className="size-4" />
            <FormattedMessage {...messages.newReport} />
          </Link>
          <Link
            to="/projects/$projectId/releases"
            params={{ projectId: project.id }}
            className={buttonClasses("secondary")}
          >
            <FormattedMessage {...messages.allReports} />
          </Link>
        </div>
      ) : (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.reportsAdmins} />
        </p>
      )}
    </Card>
  );
}
