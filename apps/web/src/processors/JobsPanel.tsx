/**
 * A project's jobs (spec §10): status, progress and log lines, the latter decrypted in the crypto
 * worker (processors seal them to the epoch key). Open jobs are polled; their creator, or an admin,
 * can cancel them. A failed job shows here, beside the job, and nowhere else (owner, 3 Dec 2026).
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import {
  Badge,
  type BadgeTone,
  Button,
  DateField,
  EmptyState,
  ProgressBar,
  Select,
  SelectItem,
} from "@yggdrasil/ui";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  defineMessage,
  defineMessages,
  FormattedDate,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import type { ProjectIndex } from "../data/projectIndex.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { errorMessage } from "../errors.ts";
import { DateTime } from "../i18n/DateTime.tsx";
import type { Project } from "../projects/data.ts";
import { toasts } from "../toasts.ts";
import {
  cancelJob,
  type Job,
  type JobFilters,
  type JobStatus,
  jobLogQuery,
  jobParametersQuery,
  jobQuery,
  jobStatementQuery,
  jobsQuery,
  OPEN_JOBS,
  processorsQuery,
} from "./api.ts";
import { contactText } from "./Contact.tsx";
import { useRegisteredNames } from "./names.tsx";
import { isSilent } from "./pipeline.ts";
import { RerunButton } from "./RunDialog.tsx";
import type { JobsSearch } from "./search.ts";
import { targetParts } from "./targets.ts";

const route = getRouteApi("/app/keys/projects/$projectId/processors");

type Target = Job["targets"][number];

const messages = defineMessages({
  title: { id: "processors.jobs.title", defaultMessage: "Jobs" },
  none: { id: "processors.jobs.none", defaultMessage: "No jobs yet." },
  noneNext: {
    id: "processors.jobs.noneNext",
    defaultMessage: "Run one from the workspace, or upload data.",
  },
  loading: { id: "processors.jobs.loading", defaultMessage: "Loading the jobs…" },
  details: { id: "processors.jobs.details", defaultMessage: "Details" },
  cancel: { id: "processors.jobs.cancel", defaultMessage: "Cancel the job" },
  cancelled: { id: "processors.jobs.cancelled", defaultMessage: "Job cancelled" },
  progress: { id: "processors.jobs.progress", defaultMessage: "Progress" },
  log: { id: "processors.jobs.log", defaultMessage: "Log" },
  noLog: { id: "processors.jobs.noLog", defaultMessage: "No log lines yet." },
  failure: { id: "processors.jobs.failure", defaultMessage: "Technical details" },
  failurePlain: {
    id: "processors.jobs.failurePlain",
    defaultMessage: "The processor stopped with an error.",
  },
  failureNext: {
    id: "processors.jobs.failureNext",
    defaultMessage:
      "Check the parameters and run it again. If it fails again, send the technical details to whoever runs the processor.",
  },
  unreadable: {
    id: "processors.jobs.unreadable",
    defaultMessage: "Cannot decrypt.",
  },
  decrypting: { id: "processors.jobs.decrypting", defaultMessage: "Decrypting the log…" },
  unknownProcessor: { id: "processors.jobs.unknownProcessor", defaultMessage: "Unknown processor" },
  parameters: { id: "processors.jobs.parameters", defaultMessage: "Parameters" },
  noParameters: { id: "processors.jobs.noParameters", defaultMessage: "None." },
  filterStatus: { id: "processors.jobs.filterStatus", defaultMessage: "Status" },
  anyStatus: { id: "processors.jobs.anyStatus", defaultMessage: "Any status" },
  openStatus: { id: "processors.jobs.openStatus", defaultMessage: "Open (not ended)" },
  filterProcessor: { id: "processors.jobs.filterProcessor", defaultMessage: "Processor" },
  anyProcessor: { id: "processors.jobs.anyProcessor", defaultMessage: "Any processor" },
  filterFrom: { id: "processors.jobs.filterFrom", defaultMessage: "Created from" },
  filterTo: { id: "processors.jobs.filterTo", defaultMessage: "Created until" },
  clearFilters: { id: "processors.jobs.clearFilters", defaultMessage: "Clear the filters" },
  noneMatch: { id: "processors.jobs.noneMatch", defaultMessage: "No matches" },
  noneMatchNext: {
    id: "processors.jobs.noneMatchNext",
    defaultMessage: "Clear filters to see more.",
  },
  older: { id: "processors.jobs.older", defaultMessage: "Show older jobs" },
  processorColumn: { id: "processors.jobs.processorColumn", defaultMessage: "Processor" },
  targetsColumn: { id: "processors.jobs.targetsColumn", defaultMessage: "On" },
  createdColumn: { id: "processors.jobs.createdColumn", defaultMessage: "Created" },
  statusColumn: { id: "processors.jobs.statusColumn", defaultMessage: "Status" },
  actionsColumn: { id: "processors.jobs.actionsColumn", defaultMessage: "Actions" },
});

/** Jobs that ended without results: Run again. */
const AGAIN: ReadonlySet<JobStatus> = new Set(["failed", "expired", "cancelled"]);

const processorChoiceMessage = defineMessage<{ name: string; entry: string; status: string }>({
  id: "processors.jobs.processorChoice",
  defaultMessage: "{name} ({entry}{status, select, active {} other {, {status}}})",
});
const unknownTargetMessage = defineMessage<{ kind: string }>({
  id: "processors.jobs.unknownTarget",
  defaultMessage:
    "{kind, select, patient {Patient} study {Study} other {Series}} not in your worklist",
});
const studyOrdinalMessage = defineMessage<{ ordinal: number }>({
  id: "processors.jobs.studyOrdinal",
  defaultMessage: "Study {ordinal}",
});
const moreTargetsMessage = defineMessage<{ count: number }>({
  id: "processors.jobs.moreTargets",
  defaultMessage: "and {count} more",
});

const parametersUnbound = defineMessage({
  id: "processors.jobs.parametersUnbound",
  defaultMessage: "Legacy parameters, not bound to this job.",
});

const statementUnverified = defineMessage<{ reason: string }>({
  id: "processors.jobs.statementUnverified",
  defaultMessage: "No signed request matches ({reason}): targets may differ.",
});

const parametersMismatch = defineMessage<{ count: number }>({
  id: "processors.jobs.parametersMismatch",
  defaultMessage:
    "{count, plural, one {# result has} other {# results have}} different parameters: untraceable.",
});

const statusMessages = defineMessages({
  queued: { id: "processors.job.queued", defaultMessage: "Queued" },
  claimed: { id: "processors.job.claimed", defaultMessage: "Claimed" },
  running: { id: "processors.job.running", defaultMessage: "Running" },
  uploading: { id: "processors.job.uploading", defaultMessage: "Uploading" },
  succeeded: { id: "processors.job.succeeded", defaultMessage: "Succeeded" },
  failed: { id: "processors.job.failed", defaultMessage: "Failed" },
  expired: { id: "processors.job.expired", defaultMessage: "Expired" },
  cancelled: { id: "processors.job.cancelled", defaultMessage: "Cancelled" },
}) satisfies Record<JobStatus, MessageDescriptor>;

const statusTones: Record<JobStatus, BadgeTone> = {
  queued: "info",
  claimed: "info",
  running: "info",
  uploading: "info",
  succeeded: "ok",
  failed: "error",
  expired: "warn",
  cancelled: "neutral",
};

const inputsMessage = defineMessage<{ inputs: number; granted: number }>({
  id: "processors.jobs.inputs",
  defaultMessage: "{inputs, plural, one {# input} other {# inputs}}, {granted} granted",
});
const outputsMessage = defineMessage<{ count: number }>({
  id: "processors.jobs.outputs",
  defaultMessage: "{count, plural, =0 {No outputs} one {# output} other {# outputs}}",
});
const lineMessage = defineMessage<{ level: string; message: string }>({
  id: "processors.jobs.line",
  defaultMessage: "{level}: {message}",
});

export function JobStatusBadge({ status }: { status: JobStatus }) {
  return (
    <Badge tone={statusTones[status]} data-guide="job-status" data-status={status}>
      <FormattedMessage {...statusMessages[status]} />
    </Badge>
  );
}

const silentMessage = defineMessage<{ contact: string }>({
  id: "processors.jobs.silent",
  defaultMessage: "Waiting: its processor is not picking up jobs ({contact}).",
});

function JobDetails({ project, job, userId }: { project: Project; job: Job; userId: string }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const detail = useQuery(jobQuery(project.id, job.id));
  // Until the detail arrives (the queries wait for it), the list's row stands in for it.
  const shown = detail.data ?? {
    ...job,
    inputs: [],
    error: null,
    parameters: null,
    statedParametersHashes: [],
    statement: null,
  };
  const log = useQuery({
    ...jobLogQuery(project.id, shown),
    enabled: detail.data !== undefined,
  });
  const parameters = useQuery({
    ...jobParametersQuery(project.id, shown),
    enabled: detail.data !== undefined,
  });
  const statement = useQuery({
    ...jobStatementQuery(project.id, shown),
    enabled: detail.data !== undefined,
  });
  const cancel = useMutation({
    mutationFn: () => cancelJob(queryClient, project.id, job.id),
    onSuccess: () =>
      toasts.add({ title: intl.formatMessage(messages.cancelled), tone: "ok" }, { timeout: 4000 }),
  });
  const permissions = project.membership?.permissions ?? [];
  const mine = job.createdBy === userId;
  const canCancel =
    OPEN_JOBS.has(job.status) &&
    ((mine && permissions.includes("jobs.run")) || permissions.includes("processors.manage"));
  const data = detail.data;
  const granted = data?.inputs.filter((input) => input.granted).length ?? 0;
  const processors = useQuery({ ...processorsQuery(project.id), enabled: job.status === "queued" });
  const runner = processors.data?.find((p) => p.id === job.processor);
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-3" data-guide="job-details">
      {job.status === "queued" && runner && runner.status === "active" && isSilent(runner) && (
        <p className="text-sm text-warn-fg" data-guide="job-silent">
          {intl.formatMessage(silentMessage, { contact: contactText(intl, runner) })}
        </p>
      )}
      {data && (
        <p className="text-sm text-fg-muted">
          {granted < data.inputs.length && (
            <>
              {intl.formatMessage(inputsMessage, { inputs: data.inputs.length, granted })}
              {" · "}
            </>
          )}
          {intl.formatMessage(outputsMessage, { count: data.outputs.length })}
        </p>
      )}
      {statement.data && !statement.data.verified && (
        <p role="alert" className="text-sm text-error-fg" data-guide="job-statement-unverified">
          {intl.formatMessage(statementUnverified, { reason: statement.data.reason ?? "?" })}
        </p>
      )}
      {data && (parameters.data || parameters.isError) && (
        <div className="flex flex-col gap-1" data-guide="job-parameters">
          <h4 className="text-xs font-semibold">
            <FormattedMessage {...messages.parameters} />
          </h4>
          {parameters.isError ? (
            <p role="alert" className="text-sm text-error-fg">
              {errorMessage(intl, parameters.error)}
            </p>
          ) : parameters.data?.text ? (
            <pre className="max-h-32 overflow-auto rounded-control bg-subtle p-2 font-mono text-xs whitespace-pre-wrap break-words">
              {parameters.data.text}
            </pre>
          ) : (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.noParameters} />
            </p>
          )}
          {parameters.data && !parameters.data.bound && (
            <p className="text-sm text-warn-fg" data-guide="job-parameters-unbound">
              {intl.formatMessage(parametersUnbound)}
            </p>
          )}
          {parameters.data && parameters.data.mismatched > 0 && (
            <p role="alert" className="text-sm text-error-fg" data-guide="job-parameters-mismatch">
              {intl.formatMessage(parametersMismatch, { count: parameters.data.mismatched })}
            </p>
          )}
        </div>
      )}
      {log.data?.progress !== undefined && (
        <ProgressBar
          label={intl.formatMessage(messages.progress)}
          value={log.data.progress * 100}
          showValue
          data-guide="job-progress"
        />
      )}
      <div className="flex flex-col gap-1">
        <h4 className="text-xs font-semibold">
          <FormattedMessage {...messages.log} />
        </h4>
        {log.isPending && detail.data ? (
          <p role="status" className="text-sm text-fg-muted">
            <FormattedMessage {...messages.decrypting} />
          </p>
        ) : log.isError ? (
          <p role="alert" className="text-sm text-error-fg">
            {errorMessage(intl, log.error)}
          </p>
        ) : log.data && log.data.lines.length > 0 ? (
          <ol
            className="flex max-h-64 flex-col gap-0.5 overflow-auto rounded-control bg-subtle p-2 font-mono text-xs"
            data-guide="job-log"
          >
            {log.data.lines.map(({ seq, time, opened }) => (
              <li key={seq} className="flex gap-2" data-guide="job-log-line">
                <span className="shrink-0 text-fg-muted">
                  {/* date: own format (log lines to the second) */}
                  <FormattedDate value={time} timeStyle="medium" />
                </span>
                <span className="min-w-0 break-words">
                  {"entry" in opened
                    ? intl.formatMessage(lineMessage, {
                        level: opened.entry.level,
                        message: opened.entry.message,
                      })
                    : intl.formatMessage(messages.unreadable)}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.noLog} />
          </p>
        )}
      </div>
      {log.data?.error && (
        <div className="flex flex-col items-start gap-1 text-sm" data-guide="job-error">
          <p role="alert" className="text-error-fg">
            <FormattedMessage {...messages.failurePlain} />
          </p>
          <p className="text-xs text-fg-muted">
            <FormattedMessage {...messages.failureNext} />
          </p>
          <details className="max-w-full text-xs text-fg-muted" data-guide="job-error-details">
            <summary className="rounded-control outline-none hover:text-fg focus-visible:focus-ring">
              <FormattedMessage {...messages.failure} />
            </summary>
            <p className="mt-1 font-mono whitespace-pre-wrap wrap-anywhere" translate="no">
              {"entry" in log.data.error
                ? log.data.error.entry.message
                : intl.formatMessage(messages.unreadable)}
            </p>
          </details>
        </div>
      )}
      {canCancel && (
        <Button
          className="self-start"
          onPress={() => cancel.mutate()}
          isPending={cancel.isPending}
          data-guide="job-cancel"
        >
          <FormattedMessage {...messages.cancel} />
        </Button>
      )}
      {cancel.error && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, cancel.error)}
        </p>
      )}
    </div>
  );
}

/** The targets shown on a row; the rest are counted. */
const SHOWN_TARGETS = 2;

function TargetName({
  index,
  target,
  projectId,
}: {
  index: ProjectIndex | undefined;
  target: Target;
  /** Names it as a link to the item in the workspace. */
  projectId?: string | undefined;
}) {
  const intl = useIntl();
  const parts = index && targetParts(index, target);
  if (!parts) {
    return (
      <span className="text-fg-muted" data-guide="job-target" data-target={target.id}>
        {intl.formatMessage(unknownTargetMessage, { kind: target.kind })}
      </span>
    );
  }
  const study =
    parts.study === undefined
      ? undefined
      : typeof parts.study === "string"
        ? parts.study
        : intl.formatMessage(studyOrdinalMessage, { ordinal: parts.study.ordinal });
  const name = (
    <>
      <span className="font-medium" data-guide="job-target-patient">
        {parts.patient}
      </span>
      {[study, parts.series]
        .filter((part) => part !== undefined)
        .map((part) => (
          <span key={part} className="text-fg-muted">
            {" › "}
            {part}
          </span>
        ))}
    </>
  );
  if (projectId === undefined) {
    return (
      <span className="min-w-0 wrap-anywhere" data-guide="job-target" data-target={target.id}>
        {name}
      </span>
    );
  }
  return (
    <Link
      to="/projects/$projectId/workspace"
      params={{ projectId }}
      search={{ item: target.id }}
      className="min-w-0 wrap-anywhere rounded-control underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
      data-guide="job-target"
      data-target={target.id}
    >
      {name}
    </Link>
  );
}

export function JobTargets({
  job,
  index,
  projectId,
}: {
  job: Job;
  index: ProjectIndex | undefined;
  /** Targets link to the workspace. */
  projectId?: string | undefined;
}) {
  const intl = useIntl();
  const shown = job.targets.slice(0, SHOWN_TARGETS);
  const more = job.targets.length - shown.length;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm" data-guide="job-targets">
      {shown.map((target) => (
        <TargetName key={target.id} index={index} target={target} projectId={projectId} />
      ))}
      {more > 0 && (
        <span className="text-fg-muted">
          {intl.formatMessage(moreTargetsMessage, { count: more })}
        </span>
      )}
    </span>
  );
}

/** The status filter's choices: every state, the open ones, or one state. */
type StatusChoice = "all" | "open" | JobStatus;

const STATUS_CHOICES: readonly StatusChoice[] = [
  "all",
  "open",
  "queued",
  "claimed",
  "running",
  "uploading",
  "succeeded",
  "failed",
  "expired",
  "cancelled",
];

function statusFilter(choice: StatusChoice): readonly JobStatus[] | undefined {
  if (choice === "all") return undefined;
  return choice === "open" ? [...OPEN_JOBS] : [choice];
}

/** The instant a local calendar day (`YYYY-MM-DD`) starts, or `days` later. */
function dayStart(day: string, days = 0): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return undefined;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function JobsPanel({ project, userId }: { project: Project; userId: string }) {
  const intl = useIntl();
  const nameOf = useRegisteredNames(project.id);
  // The filters live in the URL, so a filtered list can be reloaded or linked.
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const status: StatusChoice = STATUS_CHOICES.includes(search.status as StatusChoice)
    ? (search.status as StatusChoice)
    : "all";
  const processor = search.processor ?? "all";
  const from = search.from ?? "";
  const to = search.to ?? "";
  const setSearch = (next: JobsSearch) =>
    void navigate({
      search: (previous) => {
        const merged: Record<string, string | undefined> = { ...previous, ...next };
        return Object.fromEntries(
          Object.entries(merged).filter(([, value]) => value !== undefined && value !== "all"),
        );
      },
      replace: true,
    });
  const setStatus = (value: StatusChoice) => setSearch({ status: value });
  const setProcessor = (value: string) => setSearch({ processor: value });
  const setFrom = (value: string) => setSearch({ from: value || undefined });
  const setTo = (value: string) => setSearch({ to: value || undefined });
  const filters: JobFilters = {
    ...(statusFilter(status) && { status: statusFilter(status) }),
    ...(processor !== "all" && { processor }),
    ...(dayStart(from) && { createdFrom: dayStart(from) }),
    ...(dayStart(to, 1) && { createdTo: dayStart(to, 1) }),
  };
  const filtered = Object.keys(filters).length > 0;
  const jobs = useInfiniteQuery(jobsQuery(project.id, filters));
  const processors = useQuery(processorsQuery(project.id));
  // Pseudonyms and series names come from the decrypted index, never from the server.
  const index = useQuery(projectIndexQuery(project.id));
  // The open job is in the URL too: a reload or a shared link opens it again.
  const open = search.job ?? null;
  const setOpen = (job: string | null) => setSearch({ job: job ?? undefined });
  const byId = new Map((processors.data ?? []).map((p) => [p.id, p]));
  const items = jobs.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section className="flex flex-col gap-3" data-guide="jobs-panel">
      <h2 className="text-lg font-semibold">
        <FormattedMessage {...messages.title} />
      </h2>
      <div className="flex flex-wrap items-end gap-3" data-guide="jobs-filters">
        <Select
          label={intl.formatMessage(messages.filterStatus)}
          value={status}
          onChange={(key) => key !== null && setStatus(String(key) as StatusChoice)}
          className="min-w-36"
          data-guide="jobs-filter-status"
        >
          {STATUS_CHOICES.map((choice) => (
            <SelectItem key={choice} id={choice}>
              {intl.formatMessage(
                choice === "all"
                  ? messages.anyStatus
                  : choice === "open"
                    ? messages.openStatus
                    : statusMessages[choice],
              )}
            </SelectItem>
          ))}
        </Select>
        <Select
          label={intl.formatMessage(messages.filterProcessor)}
          value={processor}
          onChange={(key) => key !== null && setProcessor(String(key))}
          className="min-w-44"
          data-guide="jobs-filter-processor"
        >
          {[
            <SelectItem key="all" id="all">
              {intl.formatMessage(messages.anyProcessor)}
            </SelectItem>,
            ...(processors.data ?? []).map((p) => (
              <SelectItem key={p.id} id={p.id}>
                {intl.formatMessage(processorChoiceMessage, {
                  name: nameOf(p),
                  entry: p.processor,
                  status: p.status,
                })}
              </SelectItem>
            )),
          ]}
        </Select>
        <DateField
          label={intl.formatMessage(messages.filterFrom)}
          value={from}
          onChange={setFrom}
          data-guide="jobs-filter-from"
        />
        <DateField
          label={intl.formatMessage(messages.filterTo)}
          value={to}
          onChange={setTo}
          data-guide="jobs-filter-to"
        />
        {filtered && (
          <Button
            variant="ghost"
            onPress={() => {
              setStatus("all");
              setProcessor("all");
              setFrom("");
              setTo("");
            }}
            data-guide="jobs-filter-clear"
          >
            <FormattedMessage {...messages.clearFilters} />
          </Button>
        )}
      </div>
      {jobs.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, jobs.error)}
        </p>
      )}
      {jobs.isPending ? (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      ) : items.length === 0 ? (
        filtered ? (
          <EmptyState
            size="compact"
            title={<FormattedMessage {...messages.noneMatch} />}
            description={<FormattedMessage {...messages.noneMatchNext} />}
            data-guide="jobs-empty"
          />
        ) : (
          <EmptyState
            size="compact"
            title={<FormattedMessage {...messages.none} />}
            description={
              project.membership?.permissions.includes("jobs.run") ? (
                <FormattedMessage {...messages.noneNext} />
              ) : undefined
            }
            data-guide="jobs-empty"
          />
        )
      ) : (
        // A dense table; a job's details open in a row of their own under it, and each job is
        // a tbody, so the row and its details stay one group.
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-guide="jobs-list">
            <thead className="border-b border-line-strong text-xs text-fg-muted">
              <tr>
                <th scope="col" className="px-3 py-2 text-start font-medium">
                  <FormattedMessage {...messages.processorColumn} />
                </th>
                <th scope="col" className="px-3 py-2 text-start font-medium">
                  <FormattedMessage {...messages.targetsColumn} />
                </th>
                <th scope="col" className="px-3 py-2 text-start font-medium max-md:hidden">
                  <FormattedMessage {...messages.createdColumn} />
                </th>
                <th scope="col" className="px-3 py-2 text-start font-medium">
                  <FormattedMessage {...messages.statusColumn} />
                </th>
                <th scope="col" className="px-3 py-2">
                  <span className="sr-only">
                    <FormattedMessage {...messages.actionsColumn} />
                  </span>
                </th>
              </tr>
            </thead>
            {items.map((job) => {
              const expanded = open === job.id;
              return (
                <tbody
                  key={job.id}
                  className="border-b border-line last:border-0"
                  data-guide="job-row"
                  data-job={job.id}
                >
                  <tr className="hover:bg-subtle">
                    <td className="px-1 py-1">
                      <Button
                        variant="ghost"
                        onPress={() => setOpen(expanded ? null : job.id)}
                        aria-expanded={expanded}
                        data-guide="job-toggle"
                      >
                        {expanded ? (
                          <ChevronDown aria-hidden />
                        ) : (
                          <ChevronRight aria-hidden className="rtl:-scale-x-100" />
                        )}
                        <span className="font-medium">
                          {nameOf(
                            byId.get(job.processor),
                            intl.formatMessage(messages.unknownProcessor),
                          )}
                        </span>
                      </Button>
                    </td>
                    <td className="max-w-96 px-3 py-1">
                      <JobTargets job={job} index={index.data} projectId={project.id} />
                    </td>
                    <td className="px-3 py-1 whitespace-nowrap text-fg-muted max-md:hidden">
                      <DateTime value={job.created} />
                    </td>
                    <td className="px-3 py-1">
                      <JobStatusBadge status={job.status} />
                    </td>
                    <td className="px-1 py-1 text-end">
                      {AGAIN.has(job.status) && (
                        <RerunButton project={project} job={job} index={index.data} />
                      )}
                    </td>
                  </tr>
                  {expanded && (
                    <tr>
                      <td colSpan={5} className="px-3 pb-3">
                        <JobDetails project={project} job={job} userId={userId} />
                      </td>
                    </tr>
                  )}
                </tbody>
              );
            })}
          </table>
        </div>
      )}
      {jobs.hasNextPage && (
        <Button
          className="self-start"
          onPress={() => void jobs.fetchNextPage()}
          isPending={jobs.isFetchingNextPage}
          data-guide="jobs-older"
        >
          <FormattedMessage {...messages.older} />
        </Button>
      )}
    </section>
  );
}
