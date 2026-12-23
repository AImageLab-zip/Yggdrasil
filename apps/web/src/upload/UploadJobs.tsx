/** What the on-upload processors did once an upload was over, a line each. */
import type { Manifest } from "@yggdrasil/specs";
import { defineMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { waitingText } from "../processors/stacking.tsx";
import type { TriggerReport } from "../processors/trigger.ts";

const jobsStarted = defineMessage<{ name: string; count: number }>({
  id: "upload.jobs.started",
  defaultMessage: "{name}: {count, plural, one {# job} other {# jobs}} started.",
});
const jobsFailed = defineMessage<{ name: string; error: string }>({
  id: "upload.jobs.failed",
  defaultMessage: "{name}: jobs not started. {error}",
});
const jobsWaiting = defineMessage<{ name: string; inputs: string }>({
  id: "upload.jobs.waiting",
  defaultMessage: "{name}: waiting for {inputs}.",
});
const jobsNotAllowed = defineMessage<{ name: string }>({
  id: "upload.jobs.notAllowed",
  defaultMessage: "{name} needs an admin to run it.",
});
const jobsUnlisted = defineMessage<{ error: string }>({
  id: "upload.jobs.unlisted",
  defaultMessage: "Upload processors not started. {error}",
});

export function UploadJobs({ report, manifest }: { report: TriggerReport; manifest: Manifest }) {
  const intl = useIntl();
  const lines = [
    ...[...report.started].map(([name, count]) => intl.formatMessage(jobsStarted, { name, count })),
    ...[...report.failed].map(([name, error]) =>
      intl.formatMessage(jobsFailed, { name, error: errorMessage(intl, error) }),
    ),
    ...report.notAllowed.map((name) => intl.formatMessage(jobsNotAllowed, { name })),
    ...[...(report.waiting ?? [])].map(([name, waits]) =>
      intl.formatMessage(jobsWaiting, { name, inputs: waitingText(intl, manifest, waits) }),
    ),
    ...(report.error === undefined
      ? []
      : [intl.formatMessage(jobsUnlisted, { error: errorMessage(intl, report.error) })]),
  ];
  if (lines.length === 0) return null;
  return (
    <ul className="text-sm text-fg-muted" data-guide="upload-jobs">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}
