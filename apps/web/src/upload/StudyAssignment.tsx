/**
 * One study of an upload plan (spec §11): its timepoint, and each series' manifest entry and
 * sequence, with a warning when a required series is missing.
 */
import type { ManifestModality, Name, Structure } from "@yggdrasil/specs";
import { Badge, Button, Menu, MenuItem, MenuTrigger, Select, SelectItem } from "@yggdrasil/ui";
import { missingSeries } from "@yggdrasil/upload/structure";
import { Merge, Split } from "lucide-react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import { canMerge, mergeInPatient, type SplitBy, splitChoices, splitInStudy } from "./grouping.ts";
import { included, type PlanPatient, type PlanSeries, type PlanStudy } from "./plan.ts";

const messages = defineMessages({
  timepoint: { id: "upload.study.timepoint", defaultMessage: "Timepoint" },
  noTimepoint: { id: "upload.study.noTimepoint", defaultMessage: "None" },
  modality: { id: "upload.study.modality", defaultMessage: "Modality" },
  sequence: { id: "upload.study.sequence", defaultMessage: "Sequence" },
  noSequence: { id: "upload.study.noSequence", defaultMessage: "None" },
  chooseModality: { id: "upload.study.chooseModality", defaultMessage: "Choose" },
  excluded: { id: "upload.state.leftOut", defaultMessage: "Left out" },
  exclude: { id: "upload.study.exclude", defaultMessage: "Leave out" },
  include: { id: "upload.study.include", defaultMessage: "Put back" },
  merge: { id: "upload.study.merge", defaultMessage: "Merge" },
  mergeMenu: { id: "upload.study.mergeMenu", defaultMessage: "Merge with" },
  split: { id: "upload.study.split", defaultMessage: "Split" },
  splitMenu: { id: "upload.study.splitMenu", defaultMessage: "Split by" },
  splitFile: { id: "upload.study.splitFile", defaultMessage: "One series per file" },
});

const splitAttributeMessage = defineMessage<{ name: string }>({
  id: "upload.study.splitAttribute",
  defaultMessage: "By {name}",
});

const studyMessage = defineMessage<{ n: number }>({
  id: "upload.study.title",
  defaultMessage: "Study {n}",
});
const seriesMessage = defineMessage<{ label: string; modality: string; count: number }>({
  id: "upload.patient.series",
  defaultMessage: "{label} · {modality} · {count, plural, one {# file} other {# files}}",
});
/** A series whose own description is its modality's name (or empty): the name once. */
const plainSeriesMessage = defineMessage<{ modality: string; count: number }>({
  id: "upload.patient.seriesPlain",
  defaultMessage: "{modality} · {count, plural, one {# file} other {# files}}",
});

/** A series as one line: its description, how it is uploaded and its file count. */
export function seriesText(
  intl: IntlShape,
  entries: ReadonlyMap<string, ManifestModality>,
  series: PlanSeries,
): string {
  const modality = assignmentName(entries, series.modality, series.sequence);
  const label = series.scanned.label.trim();
  const count = series.scanned.assets.length;
  return !label || label.toLowerCase() === modality.toLowerCase()
    ? intl.formatMessage(plainSeriesMessage, { modality, count })
    : intl.formatMessage(seriesMessage, { label, modality, count });
}
const otherStudyMessage = defineMessage<{ n: number; series: string }>({
  id: "upload.study.mergeOtherStudy",
  defaultMessage: "Study {n} · {series}",
});
const missingMessage = defineMessage<{ series: string }>({
  id: "upload.study.missing",
  defaultMessage: "Missing required series: {series}.",
});

/** A manifest name as text: encrypted names the page could not open show `fallback`. */
export function nameOf(name: Name | undefined, fallback: string): string {
  return typeof name === "string" ? name : fallback;
}

/** How a series is uploaded: its entry's name and, if any, its sequence's. */
export function assignmentName(
  entries: ReadonlyMap<string, ManifestModality>,
  modality: string,
  sequence?: string,
): string {
  const entry = entries.get(modality);
  const entryName = nameOf(entry?.name, modality);
  if (!sequence) return entryName;
  const sequenceName = nameOf(entry?.sequences?.find(({ id }) => id === sequence)?.name, sequence);
  return `${entryName} ${sequenceName}`;
}

/** The required series a study lacks, as a warning; null when it lacks none. */
export function MissingSeries({
  structure,
  study,
  entries,
}: {
  readonly structure: Structure | undefined;
  readonly study: PlanStudy;
  readonly entries: ReadonlyMap<string, ManifestModality>;
}) {
  const intl = useIntl();
  const missing = missingSeries(structure, { timepoint: study.timepoint, series: included(study) });
  if (missing.length === 0) return null;
  const series = missing
    .map((rule) => assignmentName(entries, rule.modality, rule.sequence))
    .join(", ");
  return (
    <p className="text-sm text-warn-fg" data-guide="upload-missing">
      {intl.formatMessage(missingMessage, { series })}
    </p>
  );
}

export interface StudyAssignmentProps {
  readonly study: PlanStudy;
  /** The study's position in its patient, from 1. */
  readonly n: number;
  /** The patient's only study: no "Study 1" heading. */
  readonly alone?: boolean;
  readonly entries: ReadonlyMap<string, ManifestModality>;
  readonly structure: Structure | undefined;
  readonly onChange: (update: (study: PlanStudy) => PlanStudy) => void;
  /** The study's patient: series of its other studies can be merged into this one's. */
  readonly patient: PlanPatient;
  readonly onPatientChange: (update: (patient: PlanPatient) => PlanPatient) => void;
}

/** A split choice as a menu key: `file`, or `attribute:<name>`. */
const splitKey = (by: SplitBy) => (by.kind === "file" ? "file" : `attribute:${by.name}`);

/** Merge and split controls of one series, shown when they have something to offer. */
function Regroup({
  series,
  patient,
  entries,
  onChange,
  onPatientChange,
}: {
  readonly series: PlanSeries;
  readonly patient: PlanPatient;
  readonly entries: ReadonlyMap<string, ManifestModality>;
  readonly onChange: StudyAssignmentProps["onChange"];
  readonly onPatientChange: StudyAssignmentProps["onPatientChange"];
}) {
  const intl = useIntl();
  // This study's series first, then the other studies' (named with their study).
  const own = patient.studies.find((study) => study.series.some(({ key }) => key === series.key));
  const targets = [
    ...(own ? [own] : []),
    ...patient.studies.filter((study) => study !== own),
  ].flatMap((study) =>
    study.series
      .filter((other) => canMerge(series, other))
      .map((other) => ({
        other,
        study: study === own ? undefined : patient.studies.indexOf(study) + 1,
      })),
  );
  const choices = splitChoices(series);
  return (
    <>
      {targets.length > 0 && (
        <MenuTrigger>
          <Button variant="ghost" data-guide="upload-series-merge">
            <Merge aria-hidden />
            <FormattedMessage {...messages.merge} />
          </Button>
          <Menu
            aria-label={intl.formatMessage(messages.mergeMenu)}
            onAction={(key) =>
              onPatientChange((current) => mergeInPatient(current, series.key, String(key)))
            }
          >
            {targets.map(({ other, study }) => {
              const text = seriesText(intl, entries, other);
              return (
                <MenuItem key={other.key} id={other.key} data-guide="upload-merge-target">
                  {study === undefined
                    ? text
                    : intl.formatMessage(otherStudyMessage, { n: study, series: text })}
                </MenuItem>
              );
            })}
          </Menu>
        </MenuTrigger>
      )}
      {choices.length > 0 && (
        <MenuTrigger>
          <Button variant="ghost" data-guide="upload-series-split">
            <Split aria-hidden />
            <FormattedMessage {...messages.split} />
          </Button>
          <Menu
            aria-label={intl.formatMessage(messages.splitMenu)}
            onAction={(key) => {
              const by = choices.find((choice) => splitKey(choice) === key);
              if (by) onChange((current) => splitInStudy(current, series.key, by));
            }}
          >
            {choices.map((by) => (
              <MenuItem key={splitKey(by)} id={splitKey(by)} data-guide="upload-split-choice">
                {by.kind === "file"
                  ? intl.formatMessage(messages.splitFile)
                  : intl.formatMessage(splitAttributeMessage, { name: by.name })}
              </MenuItem>
            ))}
          </Menu>
        </MenuTrigger>
      )}
    </>
  );
}

export function StudyAssignment({
  study,
  n,
  alone = false,
  entries,
  structure,
  onChange,
  patient,
  onPatientChange,
}: StudyAssignmentProps) {
  const intl = useIntl();
  const timepoints = structure?.timepoints ?? [];
  const setSeries = (key: string, update: (series: PlanSeries) => PlanSeries) =>
    onChange((current) => ({
      ...current,
      series: current.series.map((item) => (item.key === key ? update(item) : item)),
    }));

  return (
    <div className="flex flex-col gap-1" data-guide="upload-study">
      <div className="flex flex-wrap items-end gap-3">
        <h3 className={alone ? "sr-only" : "text-sm font-medium"}>
          {intl.formatMessage(studyMessage, { n })}
        </h3>
        {timepoints.length > 0 && (
          <Select
            className="w-48"
            label={intl.formatMessage(messages.timepoint)}
            selectedKey={study.timepoint ?? ""}
            onSelectionChange={(key) =>
              onChange((current) => {
                const { timepoint: _, ...rest } = current;
                return key
                  ? { ...rest, timepoint: String(key), timepointEdited: true }
                  : { ...rest, timepointEdited: true };
              })
            }
            data-guide="upload-timepoint"
          >
            <SelectItem id="">{intl.formatMessage(messages.noTimepoint)}</SelectItem>
            {timepoints.map((timepoint) => (
              <SelectItem key={timepoint.id} id={timepoint.id}>
                {nameOf(timepoint.name, timepoint.id)}
              </SelectItem>
            ))}
          </Select>
        )}
      </div>
      <ul className="flex flex-col">
        {study.series.map((series) => {
          const entry = entries.get(series.modality);
          const sequences = entry?.sequences ?? [];
          return (
            <li
              key={series.key}
              className="flex min-h-control flex-wrap items-center gap-x-3 gap-y-1 border-b border-line/60 py-1 text-sm last:border-b-0"
              data-guide="upload-patient-series"
            >
              <span className="min-w-48 flex-1">
                {seriesText(intl, entries, series)}
                {series.excluded && (
                  <Badge className="ms-2">
                    <FormattedMessage {...messages.excluded} />
                  </Badge>
                )}
              </span>
              {series.scanned.entries.length > 1 && (
                <Select
                  className="w-40"
                  label={intl.formatMessage(messages.modality)}
                  hideLabel
                  placeholder={intl.formatMessage(messages.chooseModality)}
                  isInvalid={series.unsure === true && !series.excluded}
                  selectedKey={series.unsure ? null : series.modality}
                  onSelectionChange={(key) =>
                    setSeries(series.key, (current) => {
                      const { sequence: _, unsure: __, ...rest } = current;
                      return { ...rest, modality: String(key) };
                    })
                  }
                  data-guide="upload-series-modality"
                >
                  {series.scanned.entries.map((id) => (
                    <SelectItem key={id} id={id}>
                      {nameOf(entries.get(id)?.name, id)}
                    </SelectItem>
                  ))}
                </Select>
              )}
              {sequences.length > 0 && (
                <Select
                  className="w-32"
                  label={intl.formatMessage(messages.sequence)}
                  hideLabel
                  selectedKey={series.sequence ?? ""}
                  onSelectionChange={(key) =>
                    setSeries(series.key, (current) => {
                      const { sequence: _, ...rest } = current;
                      return key ? { ...rest, sequence: String(key) } : rest;
                    })
                  }
                  data-guide="upload-series-sequence"
                >
                  <SelectItem id="">{intl.formatMessage(messages.noSequence)}</SelectItem>
                  {sequences.map((sequence) => (
                    <SelectItem key={sequence.id} id={sequence.id}>
                      {nameOf(sequence.name, sequence.id)}
                    </SelectItem>
                  ))}
                </Select>
              )}
              <Regroup
                series={series}
                patient={patient}
                entries={entries}
                onChange={onChange}
                onPatientChange={onPatientChange}
              />
              <Button
                variant="ghost"
                onPress={() =>
                  setSeries(series.key, (current) => ({ ...current, excluded: !current.excluded }))
                }
                data-guide="upload-series-exclude"
              >
                <FormattedMessage {...(series.excluded ? messages.include : messages.exclude)} />
              </Button>
            </li>
          );
        })}
      </ul>
      <MissingSeries structure={structure} study={study} entries={entries} />
    </div>
  );
}
