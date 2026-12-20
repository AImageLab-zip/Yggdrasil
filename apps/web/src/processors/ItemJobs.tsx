/**
 * The workspace's processor light (spec §10), beside the sync cloud: whether a processor job is
 * queued or running on the item on screen (its patient, study, series or the image shown), kept
 * current without leaving the page. Pressing it lists those jobs with their state and a way to
 * the job's page. A job that succeeds while the item is open says so for a while, and its
 * proposals are fetched at once, so they appear in the task panel. A failure raises no light: it
 * shows only in the processors page's jobs list (owner, 3 Dec 2026).
 *
 * Interactive sessions (smart tools) are not jobs the reader waits for: they are left out.
 */
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Popover, PopoverTrigger } from "@yggdrasil/ui";
import { ToolAction } from "@yggdrasil/viewer-shell";
import { CircleCheck, Cpu, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { KEYED } from "../crypto/keys.ts";
import type { Located } from "../workspace/worklist.ts";
import { type Job, jobQuery, jobsQuery, OPEN_JOBS, processorsQuery } from "./api.ts";
import { ago } from "./Contact.tsx";
import { JobStatusBadge } from "./JobsPanel.tsx";
import { useRegisteredNames } from "./names.tsx";

const messages = defineMessages({
  title: { id: "processors.itemJobs.title", defaultMessage: "Processors on this item" },
  succeeded: {
    id: "processors.itemJobs.succeeded",
    defaultMessage: "Processor finished: its proposals are in the task panel.",
  },
  unknown: { id: "processors.itemJobs.unknown", defaultMessage: "Unknown processor" },
  view: { id: "processors.itemJobs.view", defaultMessage: "View job" },
});

const runningMessage = defineMessage<{ count: number; name: string }>({
  id: "processors.itemJobs.running",
  defaultMessage:
    "{count, plural, one {{name} is working on this item} other {# processor jobs on this item}}",
});

const sinceMessage = defineMessage<{ when: string }>({
  id: "processors.itemJobs.since",
  defaultMessage: "Created {when}",
});

/** Open jobs are checked this often while one is open, and this often otherwise. */
const OPEN_POLL_MS = 3000;
const IDLE_POLL_MS = 15_000;
/** How long a job that succeeded stays shown. */
const DONE_MS = 10_000;

type Light = "running" | "succeeded";

const icons: Record<Light, LucideIcon> = {
  running: Cpu,
  succeeded: CircleCheck,
};

const tones: Record<Light, string> = {
  running: "text-signal-600 motion-safe:animate-pulse",
  succeeded: "text-ok-fg",
};

/** Whether a job works on the item: one of its targets is the item or the image shown. */
function onItem(job: Job, ids: ReadonlySet<string>): boolean {
  return !job.session && job.targets.some((target) => ids.has(target.id));
}

export function ItemJobs({
  projectId,
  located,
  assetId,
}: {
  projectId: string;
  located: Located;
  /** The image or video on screen, when one is. */
  assetId?: string | undefined;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const nameOf = useRegisteredNames(projectId);
  const processors = useQuery(processorsQuery(projectId));
  const name = (id: string | undefined) =>
    nameOf(
      processors.data?.find((processor) => processor.id === id),
      intl.formatMessage(messages.unknown),
    );
  const { patient, study, series } = located;
  const ids = useMemo(
    () =>
      new Set(
        [patient?.id, study?.id, series?.id, assetId].filter(
          (id): id is string => id !== undefined,
        ),
      ),
    [patient?.id, study?.id, series?.id, assetId],
  );
  const open = useInfiniteQuery({
    ...jobsQuery(projectId, { status: [...OPEN_JOBS] }, 1000),
    enabled: patient !== undefined,
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) => page.items.some((job) => onItem(job, ids)))
        ? OPEN_POLL_MS
        : IDLE_POLL_MS,
  });
  const jobs = useMemo(
    () => (open.data?.pages ?? []).flatMap((page) => page.items).filter((job) => onItem(job, ids)),
    [open.data, ids],
  );
  // Jobs seen open on this item that have since succeeded, and when that was seen.
  const [ended, setEnded] = useState<readonly { job: Job; at: number }[]>([]);
  const seen = useRef(new Map<string, Job>());
  useEffect(() => {
    // Another item: what was seen open was not this one's.
    seen.current = new Map();
    setEnded([]);
  }, [ids]);
  useEffect(() => {
    if (!open.data) return;
    const now = new Map(jobs.map((job) => [job.id, job]));
    const gone = [...seen.current.values()].filter((job) => !now.has(job.id));
    seen.current = now;
    if (gone.length === 0) return;
    // Their proposals are new: the task panel reads them now, not at its next refetch.
    void queryClient.invalidateQueries({ queryKey: [...KEYED, projectId, "annotations"] });
    for (const job of gone) {
      void queryClient
        .fetchQuery({ ...jobQuery(projectId, job.id), staleTime: 0 })
        .then((detail) => {
          if (detail.status !== "succeeded") return;
          setEnded((list) => [
            ...list.filter((item) => item.job.id !== job.id),
            { job: detail, at: Date.now() },
          ]);
        })
        .catch(() => {});
    }
  }, [open.data, jobs, projectId, queryClient]);
  // Successes leave after a while.
  useEffect(() => {
    if (ended.length === 0) return;
    const first = Math.min(...ended.map((item) => item.at));
    const timer = setTimeout(
      () => setEnded((list) => list.filter((item) => Date.now() - item.at < DONE_MS)),
      Math.max(0, first + DONE_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [ended]);

  const light: Light | null = jobs.length > 0 ? "running" : ended.length > 0 ? "succeeded" : null;
  if (light === null) return null;
  const label =
    light === "running"
      ? intl.formatMessage(runningMessage, {
          count: jobs.length,
          name: name(jobs[0]?.processor),
        })
      : intl.formatMessage(messages.succeeded);
  const listed = [...jobs, ...ended.map((item) => item.job)];
  return (
    <>
      <PopoverTrigger
        onOpenChange={(isOpen) => {
          // Opened, the ended jobs were read: they leave the light when it closes.
          if (!isOpen) setEnded([]);
        }}
      >
        <ToolAction
          icon={icons[light]}
          label={label}
          className={tones[light]}
          data-guide="item-jobs"
          data-state={light}
        />
        <Popover
          title={intl.formatMessage(messages.title)}
          placement="bottom end"
          className="max-h-[70dvh] w-80 overflow-y-auto"
          data-guide="item-jobs-details"
        >
          <ul className="flex flex-col gap-2">
            {listed.map((job) => (
              <li
                key={job.id}
                className="flex flex-col gap-1 rounded-control border border-line p-2"
                data-guide="item-job"
                data-status={job.status}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 wrap-break-word text-sm font-medium">
                    {name(job.processor)}
                  </span>
                  <JobStatusBadge status={job.status} />
                </div>
                <div className="flex items-center gap-2 text-xs text-fg-muted">
                  <span className="flex-1">
                    <FormattedMessage {...sinceMessage} values={{ when: ago(intl, job.created) }} />
                  </span>
                  <Link
                    to="/projects/$projectId/processors"
                    params={{ projectId }}
                    search={{ view: "jobs", job: job.id }}
                    className="text-fg underline-offset-2 hover:underline"
                    data-guide="item-job-view"
                  >
                    <FormattedMessage {...messages.view} />
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        </Popover>
      </PopoverTrigger>
      {/* Read out as the state changes. */}
      <span role="status" className="sr-only">
        {label}
      </span>
    </>
  );
}
