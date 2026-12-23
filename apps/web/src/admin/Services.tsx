/**
 * The instance's services for the Status page and the Overview (spec §13): database, the free
 * space of its disk, object storage and what the projects use of it, email, the job queue, the hosting server's export
 * worker, whether the API and the job worker hold the server-managed keys, the last backup, the database migrations and the version, as one line each.
 * Migration revisions are behind Details: an operator needs them, nobody else does.
 */
import { useQuery } from "@tanstack/react-query";
import { Badge, cn } from "@yggdrasil/ui";
import { CircleAlert, CircleCheck } from "lucide-react";
import type { ReactNode } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { healthQuery, type InstanceHealth } from "./data.ts";
import { formatBytes } from "./format.ts";

const messages = defineMessages({
  loading: { id: "admin.health.loading", defaultMessage: "Checking the services…" },
  // Reachability is what is checked: storage use and backups are shown, not judged.
  ok: { id: "admin.health.ok", defaultMessage: "Services reachable" },
  warnings: { id: "admin.health.warnings", defaultMessage: "Reachable, with warnings" },
  degraded: { id: "admin.health.degraded", defaultMessage: "Degraded" },
  probeOk: { id: "admin.health.probeOk", defaultMessage: "OK" },
  probeFailed: { id: "admin.health.probeFailed", defaultMessage: "Unavailable" },
  noWorker: { id: "admin.health.noWorker", defaultMessage: "No live worker" },
  migrationsPending: { id: "admin.health.migrationsPending", defaultMessage: "Pending" },
  database: { id: "admin.health.database", defaultMessage: "Database" },
  disk: { id: "admin.health.disk", defaultMessage: "Database disk" },
  diskLow: { id: "admin.health.diskLow", defaultMessage: "Low space" },
  diskCritical: { id: "admin.health.diskCritical", defaultMessage: "Almost full" },
  diskUnknown: {
    id: "admin.health.diskUnknown",
    defaultMessage: "Free space unknown: the server cannot measure it",
  },
  storage: { id: "admin.health.storage", defaultMessage: "Object storage" },
  email: { id: "admin.health.email", defaultMessage: "Email (SMTP)" },
  queue: { id: "admin.health.queue", defaultMessage: "Job queue" },
  migrations: { id: "admin.health.migrations", defaultMessage: "Database migrations" },
  version: { id: "admin.health.version", defaultMessage: "Version" },
  current: { id: "admin.health.current", defaultMessage: "Database at" },
  heads: { id: "admin.health.heads", defaultMessage: "This version expects" },
  upToDate: { id: "admin.health.upToDate", defaultMessage: "Up to date" },
  none: { id: "admin.health.none", defaultMessage: "None" },
  details: { id: "admin.health.details", defaultMessage: "Details" },
  exportWorker: { id: "admin.health.exportWorker", defaultMessage: "Export worker" },
  notSeen: { id: "admin.health.notSeen", defaultMessage: "Not seen" },
  workerOff: { id: "admin.health.workerOff", defaultMessage: "Not run by this server" },
  projectKeys: { id: "admin.health.projectKeys", defaultMessage: "Server-managed keys" },
  keysMissing: { id: "admin.health.keysMissing", defaultMessage: "Missing" },
  keysWorker: {
    id: "admin.health.keysWorker",
    defaultMessage:
      "The job worker does not have the right open_projects_key: automatic processors do not start by themselves.",
  },
  backup: { id: "admin.health.backup", defaultMessage: "Backup" },
  noBackup: { id: "admin.health.noBackup", defaultMessage: "None recorded" },
});

const diskFree = defineMessage<{ free: string; total: string; percent: number }>({
  id: "admin.health.diskFree",
  defaultMessage: "{free} free of {total} ({percent, number, ::percent})",
});

const storageUse = defineMessage<{ used: string; allocated: string }>({
  id: "admin.health.storageUse",
  defaultMessage: "{used} used of {allocated} in quotas",
});

const workerSeen = defineMessage<{ when: string; version: string }>({
  id: "admin.health.workerSeen",
  defaultMessage: "Seen {when} · version {version}",
});

const keysApi = defineMessage<{ projects: number }>({
  id: "admin.health.keysApi",
  defaultMessage:
    "The API does not have the right open_projects_key for {projects, plural, one {# project} other {# projects}}: new members cannot get in.",
});

const lastBackup = defineMessage<{ when: string }>({
  id: "admin.health.lastBackup",
  defaultMessage: "Last {when}",
});

const checkedAt = defineMessage<{ time: string }>({
  id: "admin.health.checkedAt",
  defaultMessage: "Checked {time}",
});

const milliseconds = defineMessage<{ ms: number }>({
  id: "admin.health.ms",
  defaultMessage: "{ms, number, ::.#} ms",
});

const emailLine = defineMessage<{ sent: number; retried: number; failed: number }>({
  id: "admin.health.emailLine",
  defaultMessage:
    "{sent, number} sent · {retried, number} retried · {failed, number} failed, 24\u00a0h",
});

const queueLine = defineMessage<{
  workers: number;
  due: number;
  scheduled: number;
  running: number;
}>({
  id: "admin.health.queueLine",
  defaultMessage:
    "{workers, plural, one {# worker} other {# workers}} · {due, number} due · {scheduled, number} scheduled · {running, number} running",
});

const queueLate = defineMessage<{ seconds: number; failed: number }>({
  id: "admin.health.queueLate",
  defaultMessage: "Oldest due {seconds, number, ::.} s · {failed, number} failed, 24\u00a0h",
});

const queueFailed = defineMessage<{ failed: number }>({
  id: "admin.health.queueFailed",
  defaultMessage: "{failed, number} failed, 24\u00a0h",
});

/** Jobs due for longer than this make the queue a warning, though a worker is live. */
const LATE_SECONDS = 600;

/** Whether reachable services still need a look: late or failed jobs, failed emails. */
export function healthWarnings(health: InstanceHealth): boolean {
  const { queue, email } = health;
  return (queue.oldestDueSeconds ?? 0) > LATE_SECONDS || queue.failed24H > 0 || email.failed24H > 0;
}

/** The share of the database's disk that is free when that is little, else null. */
export function lowDisk({ disk }: InstanceHealth): number | null {
  return disk.status === "low" || disk.status === "critical" ? freeShare(disk) : null;
}

/** Rounded down to whole percents: 14.9% free is below 15%, never "15%". */
function freeShare(disk: InstanceHealth["disk"]): number {
  return Math.floor((100 * (disk.freeBytes ?? 0)) / (disk.totalBytes || 1)) / 100;
}

/** The overall state as a badge: reachable, reachable with warnings, or degraded. */
export function HealthBadge({ health }: { health: InstanceHealth }) {
  const ok = health.status === "ok";
  const warn = ok && (healthWarnings(health) || lowDisk(health) !== null);
  return (
    <Badge tone={ok ? (warn ? "warn" : "ok") : "error"} data-guide="console-health-status">
      {ok && !warn ? <CircleCheck aria-hidden /> : <CircleAlert aria-hidden />}
      <FormattedMessage {...(ok ? (warn ? messages.warnings : messages.ok) : messages.degraded)} />
    </Badge>
  );
}

function Service({
  name,
  ok,
  failure = messages.probeFailed,
  guide,
  children,
}: {
  name: ReactNode;
  ok?: boolean;
  failure?: (typeof messages)[keyof typeof messages];
  guide: string;
  children?: ReactNode;
}) {
  const intl = useIntl();
  return (
    <li
      className="flex flex-col gap-0.5 border-b border-line py-2 last:border-0"
      data-guide={guide}
      data-ok={ok === undefined ? undefined : String(ok)}
    >
      <div className="flex items-center gap-2 text-sm">
        {ok !== undefined && (
          <span aria-hidden className={cn("size-2 shrink-0", ok ? "bg-ok-fg" : "bg-error-fg")} />
        )}
        <span className="me-auto font-medium">{name}</span>
        {ok !== undefined && (
          <span className={cn("text-xs", ok ? "text-fg-muted" : "font-medium text-error-fg")}>
            {intl.formatMessage(ok ? messages.probeOk : failure)}
          </span>
        )}
      </div>
      {children && (
        <div className={cn("text-xs text-fg-muted tabular-nums", ok !== undefined && "ps-4")}>
          {children}
        </div>
      )}
    </li>
  );
}

/** The services as a list; `compact` (the Overview) leaves out the migrations' details. */
export function Services({ compact = false }: { compact?: boolean }) {
  const intl = useIntl();
  const health = useQuery(healthQuery);
  const data = health.data;
  const ms = (value: number | null | undefined) =>
    value === null || value === undefined ? "–" : intl.formatMessage(milliseconds, { ms: value });
  if (health.isPending) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  if (!data) {
    return (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, health.error)}
      </p>
    );
  }
  const { queue } = data;
  return (
    <div className="flex flex-col gap-1">
      <ul className="flex flex-col" data-guide="console-services">
        <Service
          name={<FormattedMessage {...messages.database} />}
          ok={data.database.status === "ok"}
          guide="console-health-database"
        >
          {ms(data.database.latencyMs)}
        </Service>
        <Service
          name={<FormattedMessage {...messages.disk} />}
          ok={data.disk.status === "unknown" ? undefined : data.disk.status === "ok"}
          failure={data.disk.status === "critical" ? messages.diskCritical : messages.diskLow}
          guide="console-health-disk"
        >
          {data.disk.status === "unknown" ? (
            <FormattedMessage {...messages.diskUnknown} />
          ) : (
            intl.formatMessage(diskFree, {
              free: formatBytes(intl, data.disk.freeBytes ?? 0),
              total: formatBytes(intl, data.disk.totalBytes ?? 0),
              percent: freeShare(data.disk),
            })
          )}
        </Service>
        <Service
          name={<FormattedMessage {...messages.storage} />}
          ok={data.storage.status === "ok"}
          guide="console-health-storage"
        >
          {ms(data.storage.latencyMs)}
          {" · "}
          {intl.formatMessage(storageUse, {
            used: formatBytes(intl, data.storageUse.usedBytes),
            allocated: formatBytes(intl, data.storageUse.allocatedBytes),
          })}
        </Service>
        <Service
          name={<FormattedMessage {...messages.email} />}
          ok={data.email.status === "ok"}
          guide="console-health-email"
        >
          {ms(data.email.latencyMs)}
          {" · "}
          {intl.formatMessage(emailLine, {
            sent: data.email.sent24H,
            retried: data.email.retried24H,
            failed: data.email.failed24H,
          })}
        </Service>
        <Service
          name={<FormattedMessage {...messages.queue} />}
          ok={queue.status === "ok"}
          failure={messages.noWorker}
          guide="console-health-queue"
        >
          <span className="block">
            {intl.formatMessage(queueLine, {
              workers: queue.workers,
              due: queue.due,
              scheduled: queue.scheduled,
              running: queue.running,
            })}
          </span>
          <span className="block">
            {queue.oldestDueSeconds === null
              ? intl.formatMessage(queueFailed, { failed: queue.failed24H })
              : intl.formatMessage(queueLate, {
                  seconds: queue.oldestDueSeconds,
                  failed: queue.failed24H,
                })}
          </span>
        </Service>
        <Service
          name={<FormattedMessage {...messages.exportWorker} />}
          ok={data.exportWorker.status === "off" ? undefined : data.exportWorker.status === "ok"}
          failure={messages.notSeen}
          guide="console-health-export-worker"
        >
          {data.exportWorker.status === "off" ? (
            <FormattedMessage {...messages.workerOff} />
          ) : (
            data.exportWorker.seenAt &&
            intl.formatMessage(workerSeen, {
              when: formatDateTime(intl, data.exportWorker.seenAt, "relative"),
              version: data.exportWorker.version ?? "–",
            })
          )}
        </Service>
        <Service
          name={<FormattedMessage {...messages.projectKeys} />}
          ok={data.projectKeys.status === "ok"}
          failure={messages.keysMissing}
          guide="console-health-project-keys"
        >
          {data.projectKeys.api === "missing" && (
            <span className="block">
              {intl.formatMessage(keysApi, { projects: data.projectKeys.projects })}
            </span>
          )}
          {data.projectKeys.worker === "missing" && (
            <span className="block">
              <FormattedMessage {...messages.keysWorker} />
            </span>
          )}
        </Service>
        <Service name={<FormattedMessage {...messages.backup} />} guide="console-health-backup">
          {data.backup.lastAt ? (
            intl.formatMessage(lastBackup, {
              when: formatDateTime(intl, data.backup.lastAt, "relative"),
            })
          ) : (
            <FormattedMessage {...messages.noBackup} />
          )}
        </Service>
        <Service
          name={<FormattedMessage {...messages.migrations} />}
          ok={!data.migrations.pending}
          failure={messages.migrationsPending}
          guide="console-health-migrations"
        >
          {!data.migrations.pending && <FormattedMessage {...messages.upToDate} />}
          {!compact && (
            <details className="text-xs" data-guide="console-health-migrations-details">
              <summary className="w-fit cursor-pointer rounded-control underline underline-offset-2 outline-none focus-visible:focus-ring">
                <FormattedMessage {...messages.details} />
              </summary>
              <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                <dt>
                  <FormattedMessage {...messages.current} />
                </dt>
                <dd className="font-mono break-all">
                  {data.migrations.current.join(", ") || intl.formatMessage(messages.none)}
                </dd>
                <dt>
                  <FormattedMessage {...messages.heads} />
                </dt>
                <dd className="font-mono break-all">{data.migrations.heads.join(", ")}</dd>
              </dl>
            </details>
          )}
        </Service>
        <Service name={<FormattedMessage {...messages.version} />} guide="console-health-version">
          <span className="font-mono">{data.version}</span>
        </Service>
      </ul>
      {!compact && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage
            {...checkedAt}
            values={{ time: formatDateTime(intl, data.checkedAt, "time") }}
          />
        </p>
      )}
    </div>
  );
}
