import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import {
  Badge,
  Button,
  Cell,
  Column,
  Meter,
  Popover,
  PopoverTrigger,
  Row,
  Tab,
  TabList,
  Table,
  TableBody,
  TableHeader,
  TabPanel,
  Tabs,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
} from "@yggdrasil/ui";
import { Activity, Cpu, History, Info, TriangleAlert, Users } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import { ApiError } from "../api/client.ts";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { modalityName } from "../pluginText.ts";
import { AccessBadge } from "../processors/ProcessorBadges.tsx";
import { DemoBadge } from "../projects/demo.tsx";
import { ConsoleEncryptionBadge, RoleName, StatusBadge } from "../projects/ProjectBadges.tsx";
import { toasts } from "../toasts.ts";
import { AuditTable, ExportButton, shortId } from "./AuditTable.tsx";
import { ConsolePage } from "./ConsolePage.tsx";
import { BarList, DailyColumns, fillDays, lastDays, StatTile } from "./charts.tsx";
import {
  type AdminProject,
  type AdminProjectDetail,
  adminProjectQuery,
  confirmMember,
  projectAuditQuery,
} from "./data.ts";
import { formatBytes, formatWhen } from "./format.ts";
import { AppointAdmin, ProjectActions } from "./ProjectActions.tsx";
import { membershipStates } from "./UserPage.tsx";

const route = getRouteApi("/app/admin/projects/$projectId");

const TABS = ["usage", "members", "processors", "audit"] as const;

const jobStatusMessages = defineMessages({
  queued: { id: "admin.project.job.queued", defaultMessage: "Queued" },
  claimed: { id: "admin.project.job.claimed", defaultMessage: "Claimed" },
  running: { id: "admin.project.job.running", defaultMessage: "Running" },
  uploading: { id: "admin.project.job.uploading", defaultMessage: "Uploading" },
  succeeded: { id: "admin.project.job.succeeded", defaultMessage: "Succeeded" },
  failed: { id: "admin.project.job.failed", defaultMessage: "Failed" },
  expired: { id: "admin.project.job.expired", defaultMessage: "Expired" },
  cancelled: { id: "admin.project.job.cancelled", defaultMessage: "Cancelled" },
});

const operatorsSee = defineMessage({
  id: "admin.project.operatorsSee",
  defaultMessage: "This page shows usage and membership only, never images or annotations.",
});

/** The app's plugins, loaded apart from the console (only Storage by modality names them). */
const pluginsQuery = {
  queryKey: ["plugins", "registry"],
  queryFn: async () => (await import("../plugins.ts")).registry,
  staleTime: Number.POSITIVE_INFINITY,
};

/** A modality plugin's name from its reference (`ygg.volume@1`); attachments have none. */
function pluginName(
  intl: IntlShape,
  registry: { modality(ref: string): Parameters<typeof modalityName>[1] | undefined } | undefined,
  ref: string,
): string {
  if (!ref) return intl.formatMessage(messages.attachments);
  const plugin = registry?.modality(ref);
  return plugin ? modalityName(intl, plugin) : ref;
}

const messages = defineMessages({
  back: { id: "admin.project.back", defaultMessage: "Projects" },
  loading: { id: "admin.project.loading", defaultMessage: "Loading the project…" },
  notFound: {
    id: "admin.project.notFound",
    defaultMessage: "Project not found.",
  },
  sections: { id: "admin.project.sections", defaultMessage: "Project sections" },
  usage: { id: "admin.project.usage", defaultMessage: "Usage" },
  members: { id: "admin.project.members", defaultMessage: "Members" },
  processors: { id: "admin.project.processors", defaultMessage: "Processors and jobs" },
  audit: { id: "admin.project.audit", defaultMessage: "Audit log" },
  period: { id: "admin.project.period", defaultMessage: "Period" },
  days30: { id: "admin.project.days30", defaultMessage: "30 days" },
  days90: { id: "admin.project.days90", defaultMessage: "90 days" },
  days365: { id: "admin.project.days365", defaultMessage: "1 year" },
  patients: { id: "admin.project.patients", defaultMessage: "Patients" },
  studies: { id: "admin.project.studies", defaultMessage: "Studies" },
  series: { id: "admin.project.series", defaultMessage: "Series" },
  annotations: { id: "admin.project.annotations", defaultMessage: "Annotations" },
  quotas: { id: "admin.project.quotas", defaultMessage: "Quotas" },
  storage: { id: "admin.project.storage", defaultMessage: "Storage" },
  processorsQuota: { id: "admin.project.processorsQuota", defaultMessage: "Processors" },
  activeUsers: { id: "admin.project.activeUsers", defaultMessage: "Active users" },
  activity: { id: "admin.project.activity", defaultMessage: "Activity" },
  uploads: { id: "admin.project.uploads", defaultMessage: "Uploads per day" },
  newAnnotations: { id: "admin.project.newAnnotations", defaultMessage: "New annotations per day" },
  storageByModality: {
    id: "admin.project.storageByModality",
    defaultMessage: "Storage by modality",
  },
  noStorage: { id: "admin.project.noStorage", defaultMessage: "Nothing stored yet." },
  tasks: { id: "admin.project.tasks", defaultMessage: "Task completion" },
  noTasks: { id: "admin.project.noTasks", defaultMessage: "No published tasks." },
  derived: { id: "admin.project.derived", defaultMessage: "derived" },
  attachments: { id: "admin.project.attachments", defaultMessage: "Attachments" },
  source: { id: "admin.project.source", defaultMessage: "source" },
  thumbnail: { id: "admin.project.thumbnail", defaultMessage: "thumbnails" },
  example: { id: "admin.project.example", defaultMessage: "example images" },
  banner: { id: "admin.project.banner", defaultMessage: "banner" },
  email: { id: "admin.project.email", defaultMessage: "Email" },
  person: { id: "admin.project.person", defaultMessage: "Person" },
  searchMembers: { id: "admin.project.searchMembers", defaultMessage: "Search by name or email" },
  noMemberMatch: { id: "admin.project.noMemberMatch", defaultMessage: "Nobody matches." },
  role: { id: "admin.project.role", defaultMessage: "Role" },
  state: { id: "admin.project.state", defaultMessage: "State" },
  joined: { id: "admin.project.joined", defaultMessage: "Joined" },
  lastSignIn: { id: "admin.project.lastSignIn", defaultMessage: "Last sign-in" },
  lastSeen: { id: "admin.project.lastSeen", defaultMessage: "Last seen" },
  never: { id: "admin.project.never", defaultMessage: "Never" },
  noMembers: { id: "admin.project.noMembers", defaultMessage: "No members." },
  processor: { id: "admin.project.processor", defaultMessage: "Processor" },
  entry: { id: "admin.project.entry", defaultMessage: "Entry" },
  access: { id: "admin.project.access", defaultMessage: "Access" },
  status: { id: "admin.project.status", defaultMessage: "Status" },
  jobs: { id: "admin.project.jobs", defaultMessage: "Jobs" },
  lastJob: { id: "admin.project.lastJob", defaultMessage: "Last job" },
  noProcessors: { id: "admin.project.noProcessors", defaultMessage: "No processors." },
  recentJobs: { id: "admin.project.recentJobs", defaultMessage: "Recent jobs" },
  job: { id: "admin.project.job", defaultMessage: "Job" },
  created: { id: "admin.project.created", defaultMessage: "Created" },
  updated: { id: "admin.project.updated", defaultMessage: "Updated" },
  expiries: { id: "admin.project.expiries", defaultMessage: "Retries" },
  expiriesHelp: {
    id: "admin.project.expiriesHelp",
    defaultMessage: "Times the processor's lease ran out and the job went back to the queue.",
  },
  noJobs: { id: "admin.project.noJobs", defaultMessage: "No jobs." },
  chain: { id: "admin.project.chain", defaultMessage: "Audit chain" },
  site: { id: "admin.project.site", defaultMessage: "Site" },
  allSites: { id: "admin.project.allSites", defaultMessage: "All sites" },
  details: { id: "admin.project.details", defaultMessage: "Details" },
  keyVersion: { id: "admin.project.keyVersion", defaultMessage: "Project key version" },
  projectId: { id: "admin.project.projectId", defaultMessage: "Project ID" },
});

const facts = defineMessage<{ slug: string; created: string; version: string }>({
  id: "admin.project.summary",
  defaultMessage: "{slug} · created {created} · settings {version}",
});

const ofQuota = defineMessage<{ used: string; quota: string }>({
  id: "admin.project.ofQuota",
  defaultMessage: "{used} of {quota}",
});

const seenIn = defineMessage<{ days: number }>({
  id: "admin.project.seenIn",
  defaultMessage: "Signed in, last {days, number} days",
});

const contributedIn = defineMessage<{ days: number }>({
  id: "admin.project.contributedIn",
  defaultMessage: "Active, last {days, number} days",
});

const completion = defineMessage<{ completed: number; targets: number }>({
  id: "admin.project.completion",
  defaultMessage: "{completed, number} of {targets, number} targets",
});

const completedOnly = defineMessage<{ completed: number }>({
  id: "admin.project.completedOnly",
  defaultMessage: "{completed, number} completed",
});

const taskFacts = defineMessage<{ level: string; readers: number }>({
  id: "admin.project.taskFacts",
  defaultMessage: "{level} level, {readers, plural, one {# reader} other {# readers}}",
});

const taskById = defineMessage<{ id: string }>({
  id: "admin.project.taskById",
  defaultMessage: "{id} (name encrypted)",
});

const jobSummary = defineMessage<{ succeeded: number; failed: number; open: number }>({
  id: "admin.project.jobSummary",
  defaultMessage: "{succeeded, number} succeeded, {failed, number} failed, {open, number} open",
});

const versionLabel = defineMessage<{ version: number }>({
  id: "admin.project.version",
  defaultMessage: "v{version, number}",
});

const unpublished = defineMessage({
  id: "admin.project.unpublished",
  defaultMessage: "not published",
});

const PERIODS = [30, 90, 365] as const;
const PERIOD_LABELS = { 30: messages.days30, 90: messages.days90, 365: messages.days365 };

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function Usage({
  project,
  days,
  setDays,
}: {
  project: AdminProjectDetail;
  days: number;
  setDays: (days: number) => void;
}) {
  const intl = useIntl();
  const { usage, quotas } = project;
  const names = new Map(project.taskNames.map((task) => [task.id, task.name]));
  const dates = useMemo(() => lastDays(days), [days]);
  const uploads = fillDays(dates, project.activity, (day) => day.uploads);
  const annotations = fillDays(dates, project.activity, (day) => day.annotations);
  const of = (used: string, quota: string) => intl.formatMessage(ofQuota, { used, quota });
  const storageText = of(
    formatBytes(intl, usage.storageBytes),
    formatBytes(intl, quotas.storageBytes),
  );
  const membersText = of(
    intl.formatNumber(usage.members + usage.pendingMembers),
    intl.formatNumber(quotas.members),
  );
  const processorsText = of(
    intl.formatNumber(usage.processors),
    intl.formatNumber(quotas.processors),
  );
  const plugins = useQuery(pluginsQuery);
  const storage = project.storageByModality.map((share) => ({
    key: `${share.modality}/${share.role}`,
    label: (
      <span>
        {pluginName(intl, plugins.data, share.plugin)}{" "}
        <span className="text-fg-muted">· {intl.formatMessage(messages[share.role])}</span>
      </span>
    ),
    value: share.bytes,
    valueLabel: formatBytes(intl, share.bytes),
  }));

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-guide="console-counts">
        <StatTile
          label={intl.formatMessage(messages.patients)}
          value={intl.formatNumber(usage.patients)}
        />
        <StatTile
          label={intl.formatMessage(messages.studies)}
          value={intl.formatNumber(usage.studies)}
        />
        <StatTile
          label={intl.formatMessage(messages.series)}
          value={intl.formatNumber(usage.series)}
        />
        <StatTile
          label={intl.formatMessage(messages.annotations)}
          value={intl.formatNumber(usage.annotations)}
        />
      </div>
      <Section title={intl.formatMessage(messages.quotas)}>
        <div className="grid gap-3 sm:grid-cols-3" data-guide="console-quotas-usage">
          <Meter
            label={intl.formatMessage(messages.storage)}
            value={usage.storageBytes}
            maxValue={Math.max(quotas.storageBytes, 1)}
            valueLabel={storageText}
            showValue
          />
          <Meter
            label={intl.formatMessage(messages.members)}
            value={usage.members + usage.pendingMembers}
            maxValue={Math.max(quotas.members, 1)}
            valueLabel={membersText}
            showValue
          />
          <Meter
            label={intl.formatMessage(messages.processorsQuota)}
            value={usage.processors}
            maxValue={Math.max(quotas.processors, 1)}
            valueLabel={processorsText}
            showValue
          />
        </div>
      </Section>
      <Section title={intl.formatMessage(messages.activeUsers)}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-guide="console-active-users">
          {project.activeUsers.flatMap((window) => [
            <StatTile
              key={`seen-${window.days}`}
              label={intl.formatMessage(seenIn, { days: window.days })}
              value={intl.formatNumber(window.seen)}
            />,
            <StatTile
              key={`contributed-${window.days}`}
              label={intl.formatMessage(contributedIn, { days: window.days })}
              value={intl.formatNumber(window.contributed)}
            />,
          ])}
        </div>
      </Section>
      <Section title={intl.formatMessage(messages.activity)}>
        <ToggleButtonGroup
          label={intl.formatMessage(messages.period)}
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={[String(days)]}
          onSelectionChange={(keys) => {
            const [key] = [...keys];
            if (key !== undefined) setDays(Number(key));
          }}
          data-guide="console-period"
        >
          {PERIODS.map((period) => (
            <ToggleButton key={period} id={String(period)}>
              {intl.formatMessage(PERIOD_LABELS[period])}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <div className="grid gap-6 lg:grid-cols-2">
          <DailyColumns
            title={intl.formatMessage(messages.uploads)}
            series={uploads}
            guide="console-chart-uploads"
          />
          <DailyColumns
            title={intl.formatMessage(messages.newAnnotations)}
            series={annotations}
            guide="console-chart-annotations"
          />
        </div>
      </Section>
      <Section title={intl.formatMessage(messages.storageByModality)}>
        {storage.length ? (
          <BarList
            label={intl.formatMessage(messages.storageByModality)}
            items={storage}
            guide="console-storage-by-modality"
          />
        ) : (
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.noStorage} />
          </p>
        )}
      </Section>
      <Section title={intl.formatMessage(messages.tasks)}>
        {project.tasks.tasks.length ? (
          <ul className="grid gap-3 sm:grid-cols-2" data-guide="console-tasks">
            {project.tasks.tasks.map((task) => {
              const name = names.get(task.task);
              // Names are plaintext unless the project encrypts its manifest's texts; then the
              // console, holding no keys, shows the ID and says so.
              const label = name ?? intl.formatMessage(taskById, { id: task.task });
              const text =
                task.targets === null
                  ? intl.formatMessage(completedOnly, { completed: task.completed })
                  : intl.formatMessage(completion, {
                      completed: task.completed,
                      targets: task.targets,
                    });
              return (
                <li key={task.task} className="flex flex-col gap-1">
                  {task.targets === null ? (
                    <div className="flex justify-between gap-2 text-xs">
                      <span className={`font-medium ${name ? "" : "font-mono"}`}>{label}</span>
                      <span className="font-mono text-fg-muted">{text}</span>
                    </div>
                  ) : (
                    <Meter
                      label={label}
                      value={task.completed}
                      maxValue={Math.max(task.targets, 1)}
                      valueLabel={text}
                      showValue
                      warnAt={2}
                      errorAt={2}
                    />
                  )}
                  <span className="text-xs text-fg-muted">
                    {intl.formatMessage(taskFacts, { level: task.level, readers: task.readers })}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.noTasks} />
          </p>
        )}
      </Section>
    </div>
  );
}

/** Members whose name or email holds `text` (case-insensitive). */
export function matchMembers<T extends { email: string; displayName?: string | null }>(
  members: readonly T[],
  text: string,
): T[] {
  const q = text.trim().toLocaleLowerCase();
  if (!q) return [...members];
  return members.filter((member) =>
    `${member.displayName ?? ""} ${member.email}`.toLocaleLowerCase().includes(q),
  );
}

const backMessages = defineMessages({
  button: { id: "admin.project.letBackIn", defaultMessage: "Let back in" },
  text: {
    id: "admin.project.startedOver",
    defaultMessage: "Started over. Make sure it was them, by phone or in person.",
  },
  own: {
    id: "admin.project.startedOverOwn",
    defaultMessage: "You started over: another superadmin has to let you back in.",
  },
  done: { id: "admin.project.letBackInDone", defaultMessage: "Back in. They are emailed." },
});

const stepMessage = defineMessage<{ date: string }>({
  id: "admin.project.secondStepUnproven",
  defaultMessage: "Second sign-in step on since {date}, to be confirmed",
});

/**
 * An admin of a server-encrypted project who started over, whom the superadmin lets back in with
 * one press (`policy.needs_confirmation` in the API, which also says when their second sign-in step
 * makes this needless). It says nothing about a second step they, or somebody with their mailbox,
 * turned on: that one is confirmed on their own page.
 */
function LetBackIn({
  projectId,
  member,
}: {
  projectId: string;
  member: AdminProjectDetail["members"][number];
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const confirm = useMutation({
    mutationFn: () => confirmMember(queryClient, projectId, member),
    onSuccess: () =>
      toasts.add({ title: intl.formatMessage(backMessages.done), tone: "ok" }, { timeout: 5000 }),
  });
  const own = me?.id === member.userId;
  return (
    <div
      className="flex max-w-56 min-w-44 flex-col items-start gap-1"
      data-guide="console-started-over"
    >
      <p className="text-xs whitespace-normal text-fg-muted">
        <FormattedMessage {...(own ? backMessages.own : backMessages.text)} />
      </p>
      {!own && (
        <Button
          onPress={() => confirm.mutate()}
          isPending={confirm.isPending}
          data-guide="console-let-back-in"
        >
          <FormattedMessage {...backMessages.button} />
        </Button>
      )}
      {confirm.error && (
        <p role="alert" className="text-xs whitespace-normal text-error-fg">
          {errorMessage(intl, confirm.error)}
        </p>
      )}
    </div>
  );
}

function Members({ project }: { project: AdminProjectDetail }) {
  const intl = useIntl();
  const sites = new Map(project.sites.map((site) => [site.id, site.name]));
  const never = intl.formatMessage(messages.never);
  const [text, setText] = useState("");
  // Removed members stay in the API and the audit; the table lists the current ones.
  const current = project.members.filter((member) => member.state !== "removed");
  const shown = matchMembers(current, text);
  return (
    <div className="flex flex-col gap-3">
      <AppointAdmin project={project} />
      {current.length > 5 && (
        <TextField
          label={intl.formatMessage(messages.searchMembers)}
          value={text}
          onChange={setText}
          type="search"
          className="w-72 max-w-full"
          data-guide="console-member-search"
        />
      )}
      <div className="overflow-x-auto">
        <Table aria-label={intl.formatMessage(messages.members)} data-guide="console-members">
          <TableHeader>
            <Column isRowHeader>{intl.formatMessage(messages.person)}</Column>
            <Column>{intl.formatMessage(messages.role)}</Column>
            <Column>{intl.formatMessage(messages.state)}</Column>
            <Column>{intl.formatMessage(messages.site)}</Column>
            <Column>{intl.formatMessage(messages.joined)}</Column>
            <Column>{intl.formatMessage(messages.lastSignIn)}</Column>
            <Column>{intl.formatMessage(messages.lastSeen)}</Column>
          </TableHeader>
          <TableBody
            items={shown.map((member) => ({ ...member, id: member.userId }))}
            renderEmptyState={() =>
              intl.formatMessage(text.trim() ? messages.noMemberMatch : messages.noMembers)
            }
          >
            {(member) => (
              <Row id={member.userId}>
                <Cell>
                  {/* The name over the email, one link to the account. */}
                  <Link
                    to="/admin/users/$userId"
                    params={{ userId: member.userId }}
                    className="flex min-w-48 flex-col rounded-control underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
                  >
                    {member.displayName && (
                      <span className="font-medium">{member.displayName}</span>
                    )}
                    <span
                      className={
                        member.displayName ? "text-xs break-all text-fg-muted" : "font-medium"
                      }
                    >
                      {member.email}
                    </span>
                  </Link>
                </Cell>
                <Cell>
                  <RoleName role={member.role} />
                </Cell>
                <Cell>
                  {member.needsConfirmation ? (
                    <LetBackIn projectId={project.id} member={member} />
                  ) : (
                    <Badge tone={member.state === "awaiting_key" ? "warn" : "neutral"}>
                      <FormattedMessage {...membershipStates[member.state]} />
                    </Badge>
                  )}
                  {member.secondStepUnproven && (
                    <Link
                      to="/admin/users/$userId"
                      params={{ userId: member.userId }}
                      className="mt-1 block max-w-56 min-w-44 rounded-control text-xs whitespace-normal text-warn-fg underline underline-offset-2 outline-none focus-visible:focus-ring"
                      data-guide="console-step-unproven"
                    >
                      <FormattedMessage
                        {...stepMessage}
                        values={{ date: formatDateTime(intl, member.secondStepUnproven, "date") }}
                      />
                    </Link>
                  )}
                </Cell>
                <Cell>
                  {member.siteId
                    ? (sites.get(member.siteId) ?? (
                        <span className="font-mono text-xs" title={member.siteId}>
                          {shortId(member.siteId)}
                        </span>
                      ))
                    : intl.formatMessage(messages.allSites)}
                </Cell>
                <Cell className="whitespace-nowrap">
                  {formatWhen(intl, member.joinedAt, never)}
                </Cell>
                <Cell className="whitespace-nowrap">
                  {formatWhen(intl, member.lastSignInAt, never)}
                </Cell>
                <Cell className="whitespace-nowrap">
                  {formatWhen(intl, member.lastSeenAt, never)}
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function Processors({ project }: { project: AdminProjectDetail }) {
  const intl = useIntl();
  const never = intl.formatMessage(messages.never);
  const names = new Map(project.processors.map((p) => [p.id, p.name ?? shortId(p.id)]));
  return (
    <div className="flex flex-col gap-6">
      <div className="overflow-x-auto">
        <Table aria-label={intl.formatMessage(messages.processors)} data-guide="console-processors">
          <TableHeader>
            <Column isRowHeader>{intl.formatMessage(messages.processor)}</Column>
            <Column>{intl.formatMessage(messages.entry)}</Column>
            <Column>{intl.formatMessage(messages.access)}</Column>
            <Column>{intl.formatMessage(messages.jobs)}</Column>
            <Column>{intl.formatMessage(messages.lastJob)}</Column>
          </TableHeader>
          <TableBody
            // Revoked registrations stay in the API and the audit; the table lists the live ones.
            items={project.processors.filter((processor) => processor.status === "active")}
            renderEmptyState={() => intl.formatMessage(messages.noProcessors)}
          >
            {(processor) => {
              const jobs = processor.jobs;
              const open =
                (jobs.queued ?? 0) +
                (jobs.claimed ?? 0) +
                (jobs.running ?? 0) +
                (jobs.uploading ?? 0);
              return (
                <Row id={processor.id}>
                  <Cell>
                    <div className="flex flex-col">
                      <span>{processor.name ?? shortId(processor.id)}</span>
                      {processor.version && (
                        <span className="font-mono text-xs text-fg-muted">{processor.version}</span>
                      )}
                    </div>
                  </Cell>
                  <Cell className="font-mono text-xs">{processor.entryId}</Cell>
                  <Cell>
                    <AccessBadge access={processor.access} />
                  </Cell>
                  <Cell className="text-xs">
                    {intl.formatMessage(jobSummary, {
                      succeeded: jobs.succeeded ?? 0,
                      failed: (jobs.failed ?? 0) + (jobs.expired ?? 0),
                      open,
                    })}
                  </Cell>
                  <Cell className="whitespace-nowrap">
                    {formatWhen(intl, processor.lastJobAt, never)}
                  </Cell>
                </Row>
              );
            }}
          </TableBody>
        </Table>
      </div>
      <Section title={intl.formatMessage(messages.recentJobs)}>
        <div className="overflow-x-auto">
          <Table aria-label={intl.formatMessage(messages.recentJobs)} data-guide="console-jobs">
            <TableHeader>
              <Column isRowHeader>{intl.formatMessage(messages.job)}</Column>
              <Column>{intl.formatMessage(messages.processor)}</Column>
              <Column>{intl.formatMessage(messages.status)}</Column>
              <Column>{intl.formatMessage(messages.created)}</Column>
              <Column>{intl.formatMessage(messages.updated)}</Column>
              <Column className="text-end">
                <span title={intl.formatMessage(messages.expiriesHelp)}>
                  {intl.formatMessage(messages.expiries)}
                </span>
              </Column>
            </TableHeader>
            <TableBody
              items={project.recentJobs}
              renderEmptyState={() => intl.formatMessage(messages.noJobs)}
            >
              {(job) => (
                <Row id={job.id}>
                  <Cell>
                    <span className="font-mono text-xs" title={job.id}>
                      {shortId(job.id)}
                    </span>
                  </Cell>
                  <Cell>{names.get(job.processorId) ?? shortId(job.processorId)}</Cell>
                  <Cell>
                    <Badge
                      tone={
                        job.status === "succeeded"
                          ? "ok"
                          : job.status === "failed" || job.status === "expired"
                            ? "error"
                            : "neutral"
                      }
                    >
                      {intl.formatMessage(jobStatusMessages[job.status])}
                    </Badge>
                  </Cell>
                  <Cell className="whitespace-nowrap">
                    {formatWhen(intl, job.createdAt, never)}
                  </Cell>
                  <Cell className="whitespace-nowrap">
                    {formatWhen(intl, job.updatedAt, never)}
                  </Cell>
                  <Cell className="text-end font-mono tabular-nums">{job.expiries}</Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      </Section>
    </div>
  );
}

function Audit({ project }: { project: AdminProjectDetail }) {
  const intl = useIntl();
  const chain = useInfiniteQuery(projectAuditQuery(project.id));
  const names = useMemo(() => {
    const map = new Map<string, string>([[project.id, project.slug]]);
    for (const member of project.members) {
      map.set(member.userId, member.displayName ?? member.email);
    }
    for (const p of project.processors) map.set(p.id, p.name ?? shortId(p.id));
    for (const site of project.sites) map.set(site.id, site.name);
    return map;
  }, [project]);
  if (chain.isError) {
    return (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, chain.error)}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <ExportButton projectId={project.id} />
      <AuditTable
        label={intl.formatMessage(messages.chain)}
        events={chain.data?.pages.flat() ?? []}
        names={names}
        hasMore={chain.hasNextPage}
        loadMore={() => void chain.fetchNextPage()}
        loadingMore={chain.isFetchingNextPage}
        guide="console-project-audit"
      />
    </div>
  );
}

const notKeyed = defineMessage({
  id: "admin.projects.notSetUp",
  defaultMessage: "Key holders: no key yet",
});

const recoveryMessage = defineMessage<{ count: number }>({
  id: "admin.projects.recoveryState",
  defaultMessage: "Key holders: {count, plural, =0 {no admin} one {# admin} other {# admins}}",
});

const adminsMessage = defineMessage<{ count: number }>({
  id: "admin.projects.admins",
  defaultMessage: "{count, plural, =0 {No admin} one {# admin} other {# admins}}",
});

/**
 * An end-to-end encrypted project is kept by the admins who hold its key: fewer than two leaves
 * no spare. A server-encrypted one needs an admin only to manage it, and a superadmin can add one.
 */
function RecoveryCell({ project }: { project: AdminProject }) {
  const count = project.recovery.adminsWithKey;
  if (project.open) {
    return (
      <Badge tone={count === 0 ? "warn" : "neutral"} data-guide="recovery-state">
        {count === 0 && <TriangleAlert aria-hidden />}
        <FormattedMessage {...adminsMessage} values={{ count }} />
      </Badge>
    );
  }
  if (project.epoch === 0) {
    return (
      <Badge data-guide="recovery-state">
        <FormattedMessage {...notKeyed} />
      </Badge>
    );
  }
  return (
    <Badge tone={count < 2 ? "warn" : "neutral"} data-guide="recovery-state">
      {count < 2 && <TriangleAlert aria-hidden />}
      <FormattedMessage {...recoveryMessage} values={{ count }} />
    </Badge>
  );
}

/** One project's usage, members, processors and audit chain, with the actions on it. */
export function AdminProjectPage() {
  usePageGuide(TOURS["console.project"]);
  const intl = useIntl();
  const { projectId } = route.useParams();
  // The tab is in the address: reload and Back keep it, and a tab can be linked.
  const { tab: wanted } = route.useSearch();
  const tab = TABS.find((name) => name === wanted) ?? "usage";
  const navigate = useNavigate({ from: "/admin/projects/$projectId" });
  const [days, setDays] = useState<number>(90);
  const detail = useQuery({
    ...adminProjectQuery(projectId, days),
    placeholderData: keepPreviousData,
  });

  const back = { to: "/admin/projects" as const, label: <FormattedMessage {...messages.back} /> };
  if (detail.error instanceof ApiError && detail.error.status === 404) {
    return (
      <ConsolePage title={<FormattedMessage {...messages.back} />} back={back}>
        <p role="alert" className="text-sm" data-guide="console-project-not-found">
          <FormattedMessage {...messages.notFound} />
        </p>
      </ConsolePage>
    );
  }
  if (detail.isError) {
    return (
      <ConsolePage title={<FormattedMessage {...messages.back} />} back={back}>
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, detail.error)}
        </p>
      </ConsolePage>
    );
  }
  const project = detail.data;
  if (!project) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  return (
    <ConsolePage
      title={project.title}
      badges={
        <>
          <StatusBadge status={project.status} />
          <ConsoleEncryptionBadge project={project} />
          <DemoBadge project={project} />
          <RecoveryCell project={project} />
        </>
      }
      help={intl.formatMessage(facts, {
        slug: project.slug,
        created: formatDateTime(intl, project.createdAt, "date"),
        version:
          project.manifestVersion === null
            ? intl.formatMessage(unpublished)
            : intl.formatMessage(versionLabel, { version: project.manifestVersion }),
      })}
      back={back}
      actions={
        <>
          <PopoverTrigger>
            <Button variant="ghost" data-guide="console-project-details">
              <Info aria-hidden />
              <FormattedMessage {...messages.details} />
            </Button>
            <Popover aria-label={intl.formatMessage(messages.details)} placement="bottom end">
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                <dt className="text-fg-muted">
                  <FormattedMessage {...messages.keyVersion} />
                </dt>
                <dd className="tabular-nums">{intl.formatNumber(project.epoch)}</dd>
                <dt className="text-fg-muted">
                  <FormattedMessage {...messages.projectId} />
                </dt>
                <dd className="font-mono break-all">{project.id}</dd>
              </dl>
            </Popover>
          </PopoverTrigger>
          <ProjectActions project={project} />
        </>
      }
      guide="console-project"
    >
      <p className="-mt-1 text-xs text-fg-muted" data-guide="console-project-boundary">
        <FormattedMessage {...operatorsSee} />
      </p>
      <Tabs
        selectedKey={tab}
        onSelectionChange={(key) =>
          void navigate({
            search: { tab: key === "usage" ? undefined : String(key) },
            replace: true,
          })
        }
        className="flex min-h-0 flex-1 flex-col rounded-panel border border-line bg-surface px-3 pt-1"
      >
        <TabList aria-label={intl.formatMessage(messages.sections)}>
          <Tab id="usage" data-guide="console-tab-usage">
            <Activity aria-hidden />
            <FormattedMessage {...messages.usage} />
          </Tab>
          <Tab id="members" data-guide="console-tab-members">
            <Users aria-hidden />
            <FormattedMessage {...messages.members} />
          </Tab>
          <Tab id="processors" data-guide="console-tab-processors">
            <Cpu aria-hidden />
            <FormattedMessage {...messages.processors} />
          </Tab>
          <Tab id="audit" data-guide="console-tab-audit">
            <History aria-hidden />
            <FormattedMessage {...messages.audit} />
          </Tab>
        </TabList>
        <TabPanel id="usage" className="min-h-0 flex-1 overflow-auto py-3">
          <div className={`flex flex-col gap-4 ${detail.isPlaceholderData ? "opacity-60" : ""}`}>
            <Usage project={project} days={days} setDays={setDays} />
          </div>
        </TabPanel>
        <TabPanel id="members" className="min-h-0 flex-1 overflow-auto pb-2">
          <Members project={project} />
        </TabPanel>
        <TabPanel id="processors" className="min-h-0 flex-1 overflow-auto py-3">
          <Processors project={project} />
        </TabPanel>
        <TabPanel id="audit" className="min-h-0 flex-1 overflow-auto py-3">
          <Audit project={project} />
        </TabPanel>
      </Tabs>
    </ConsolePage>
  );
}
