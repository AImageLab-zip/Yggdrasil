/**
 * The upload's progress: one bar over every file with the time left, what failed, and where each
 * patient's files go, a page of patients at a time (a row per patient and series of a thousand
 * patients made the page too heavy for the browser; owner, 27 Nov 2026).
 */

import type { ManifestModality } from "@yggdrasil/specs";
import { ProgressBar } from "@yggdrasil/ui";
import { TransferError } from "@yggdrasil/upload/retry";
import { Check } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { Pager, usePaged } from "../admin/Pager.tsx";
import { ApiError } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { hasSeries, included, isAdded, type PlanPatient } from "./plan.ts";
import type { PatientState, SeriesProgress } from "./run.ts";
import { assignmentName } from "./StudyAssignment.tsx";

const messages = defineMessages({
  quota: { id: "upload.error.quota", defaultMessage: "Storage quota full." },
  progress: { id: "upload.progress", defaultMessage: "Files sent" },
  failures: { id: "upload.failures", defaultMessage: "Not sent" },
  patients: { id: "upload.patients", defaultMessage: "Patients" },
  pages: { id: "upload.patientPages", defaultMessage: "Pages of patients" },
  form: { id: "upload.patient.form", defaultMessage: "Clinical form" },
  done: { id: "upload.state.done", defaultMessage: "Done" },
  failed: { id: "upload.state.failed", defaultMessage: "Failed" },
  copy: { id: "upload.state.copy", defaultMessage: "Already in the project" },
  leftOut: { id: "upload.state.leftOut", defaultMessage: "Left out" },
});

const countsMessage = defineMessage<{ done: number; total: number }>({
  id: "upload.scanProgress",
  defaultMessage: "{done} of {total, plural, one {# file} other {# files}}",
});
const moreFailuresMessage = defineMessage<{ count: number }>({
  id: "upload.moreFailures",
  defaultMessage: "and {count, number} more",
});
const contentsMessage = defineMessage<{ modalities: string; files: number }>({
  id: "upload.rowContents",
  defaultMessage: "{modalities} · {files, plural, one {# file} other {# files}}",
});

/** Failed rows listed at most; trying again sends them all. */
const SHOWN_FAILURES = 20;

const storageMessage = defineMessage<{ status: number }>({
  id: "upload.error.storage",
  defaultMessage: "Storage refused (HTTP {status}).",
});
const remainingMessage = defineMessage<{ minutes: number }>({
  id: "upload.remaining",
  defaultMessage:
    "{minutes, plural, =0 {Less than a minute left} one {About # minute left} other {About # minutes left}}",
});

/** How long the files left take at the pace of this page's run so far (5 s and 1 file on). */
export function remaining(
  start: { at: number; done: number },
  now: number,
  done: number,
  total: number,
): { minutes: number } | null {
  const elapsed = now - start.at;
  const sent = done - start.done;
  if (elapsed < 5_000 || sent <= 0 || done >= total) return null;
  const perMs = sent / elapsed;
  return { minutes: Math.floor((total - done) / perMs / 60_000) };
}

export function uploadError(intl: IntlShape, error: unknown): string {
  if (error instanceof ApiError && error.slug === "quota-exceeded") {
    return intl.formatMessage(messages.quota);
  }
  if (error instanceof TransferError) {
    return intl.formatMessage(storageMessage, { status: error.status });
  }
  return errorMessage(intl, error);
}

export interface ProgressViewProps {
  readonly patients: readonly PlanPatient[];
  readonly series: ReadonlyMap<string, SeriesProgress>;
  readonly patientStates: ReadonlyMap<string, { state: PatientState; error?: unknown }>;
  /** The project's modality entries, by ID, to name what each patient has. */
  readonly entries: ReadonlyMap<string, ManifestModality>;
  /** Series left out because the project already holds their files, by plan key. */
  readonly copies: ReadonlySet<string>;
  /**
   * Assets of a series already complete before this page's run reported on it (a kept upload
   * after a reload), so a stopped upload shows how far it got.
   */
  readonly completed?: (seriesKey: string) => number;
  /** The upload is running: the time left shows. */
  readonly running?: boolean;
  /** What to know about the upload, under its bar. */
  readonly children?: ReactNode;
}

interface Failure {
  readonly key: string;
  readonly label: string;
  readonly error: unknown;
}

/** Files sent and to send, over the whole plan. */
export function countFiles(
  patients: readonly PlanPatient[],
  completeOf: (seriesKey: string) => number,
): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const item of patients.flatMap(({ studies }) => studies.flatMap(included))) {
    done += completeOf(item.key);
    total += item.scanned.assets.length;
  }
  return { done, total };
}

export function ProgressView({
  patients,
  series,
  patientStates,
  entries,
  copies,
  completed,
  running = false,
  children,
}: ProgressViewProps) {
  const intl = useIntl();
  const completeOf = (key: string) => series.get(key)?.complete ?? completed?.(key) ?? 0;
  const { done, total } = countFiles(patients, completeOf);
  // While it runs, a series that failed is only one not sent yet when the run ends; it shows
  // at once, since the uploader may cancel for it.
  const failures = patients.flatMap((patient): Failure[] => {
    const code = patient.pseudonym.trim();
    const own = patientStates.get(patient.key);
    return [
      ...(own?.error === undefined ? [] : [{ key: patient.key, label: code, error: own.error }]),
      ...patient.studies.flatMap(included).flatMap(({ key, scanned }): Failure[] => {
        const progress = series.get(key);
        return progress?.state === "failed"
          ? [{ key, label: `${code} · ${scanned.label}`, error: progress.error }]
          : [];
      }),
    ];
  });
  // The pace counts from when this page saw the run start (a resumed upload's earlier files
  // went at another time).
  const start = useRef<{ at: number; done: number } | null>(null);
  if (!running) start.current = null;
  else start.current ??= { at: Date.now(), done };
  const left = start.current && remaining(start.current, Date.now(), done, total);
  const { shown, paging } = usePaged(patients, "upload-progress");
  const stateOf = (patient: PlanPatient) => {
    const own = patient.studies.flatMap(included);
    const files = countFiles([patient], completeOf);
    if (own.some(({ key }) => series.get(key)?.state === "failed")) return "failed";
    if (patientStates.get(patient.key)?.state === "failed") return "failed";
    if (own.length > 0) return files.done === files.total ? "done" : files;
    const all = patient.studies.flatMap((study) => study.series);
    if (all.some(({ key }) => copies.has(key))) return "copy";
    if (all.length > 0) return "leftOut";
    return patientStates.get(patient.key)?.state === "done" ? "done" : files;
  };
  return (
    <div className="flex flex-col gap-5" data-guide="upload-progress">
      {total > 0 && done < total && (
        <ProgressBar
          // The time left once known; the count is always there, so nothing moves.
          {...(left
            ? { label: intl.formatMessage(remainingMessage, left) }
            : { "aria-label": intl.formatMessage(messages.progress) })}
          value={done}
          maxValue={total}
          valueLabel={intl.formatMessage(countsMessage, { done, total })}
          showValue
          data-guide="upload-progress-overall"
        />
      )}
      {children}
      {failures.length > 0 && (
        <section
          className="flex flex-col gap-1 border border-error/40 bg-error/10 p-3 text-sm"
          data-guide="upload-failures"
        >
          <h3 className="font-medium">{intl.formatMessage(messages.failures)}</h3>
          <ul className="flex flex-col gap-1">
            {failures.slice(0, SHOWN_FAILURES).map((failure) => (
              <li
                key={failure.key}
                className="wrap-anywhere"
                data-guide="upload-progress-series"
                data-state="failed"
              >
                {failure.label}: {uploadError(intl, failure.error)}
              </li>
            ))}
          </ul>
          {failures.length > SHOWN_FAILURES && (
            <p className="text-fg-muted">
              {intl.formatMessage(moreFailuresMessage, {
                count: failures.length - SHOWN_FAILURES,
              })}
            </p>
          )}
        </section>
      )}
      <section aria-label={intl.formatMessage(messages.patients)}>
        <ul className="flex flex-col border-t border-line">
          {shown.map((patient) => {
            const all = patient.studies.flatMap((study) => study.series);
            const own = hasSeries(patient) ? patient.studies.flatMap(included) : all;
            const state = stateOf(patient);
            const modalities = [
              ...new Set(own.map((s) => assignmentName(entries, s.modality, s.sequence))),
            ];
            return (
              <li
                key={patient.key}
                className="grid min-h-control-comfortable grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7rem] items-center gap-x-4 border-b border-line py-1 text-sm lg:grid-cols-[minmax(0,16rem)_minmax(0,16rem)_minmax(0,1fr)_9rem]"
                data-guide="upload-progress-patient"
              >
                <span className="wrap-anywhere font-mono text-xs text-fg-muted">
                  {patient.sourceId || (isAdded(patient) ? "" : own[0]?.scanned.label)}
                </span>
                <span className="wrap-anywhere font-mono text-xs">{patient.pseudonym}</span>
                <span className="wrap-anywhere text-fg-muted max-lg:order-last max-lg:col-span-3">
                  {own.length > 0
                    ? intl.formatMessage(contentsMessage, {
                        modalities: intl.formatList(modalities, { type: "unit" }),
                        files: own.reduce((sum, s) => sum + s.scanned.assets.length, 0),
                      })
                    : intl.formatMessage(messages.form)}
                </span>
                <span className="flex items-center justify-end gap-1 text-end tabular-nums">
                  {typeof state === "object" ? (
                    <span className="text-fg-muted">
                      {intl.formatNumber(state.done)} / {intl.formatNumber(state.total)}
                    </span>
                  ) : (
                    <>
                      {state === "done" && <Check aria-hidden className="size-4 text-signal-600" />}
                      <span className={state === "failed" ? "text-error-fg" : undefined}>
                        {intl.formatMessage(messages[state])}
                      </span>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
        {paging && (
          <Pager
            label={intl.formatMessage(messages.pages)}
            guide="upload-progress-pager"
            {...paging}
          />
        )}
      </section>
    </div>
  );
}
