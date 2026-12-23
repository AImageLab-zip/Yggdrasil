/**
 * The questions an upload cannot go without (`questions.ts`), each with its answers as buttons:
 * the page uploads as soon as the last one is answered.
 */
import type { ManifestModality } from "@yggdrasil/specs";
import { Button, Select, SelectItem } from "@yggdrasil/ui";
import type { ReactNode } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { PlanPatient } from "./plan.ts";
import { keepTogether, oneEach, outerIsPatient, type Question, setModality } from "./questions.ts";
import { nameOf } from "./StudyAssignment.tsx";

const messages = defineMessages({
  site: { id: "upload.ask.site", defaultMessage: "Which site are these files from?" },
  siteLabel: { id: "upload.site", defaultMessage: "Site" },
  pickSite: { id: "upload.pickSite", defaultMessage: "Choose a site" },
  one: { id: "upload.ask.one", defaultMessage: "One patient" },
  each: { id: "upload.ask.each", defaultMessage: "A patient each" },
  yes: { id: "upload.ask.yes", defaultMessage: "Yes" },
  perFile: { id: "upload.ask.perFile", defaultMessage: "No, each file is a patient" },
  level: { id: "upload.ask.level", defaultMessage: "Which folders are the patients?" },
  chooseEach: { id: "upload.ask.chooseEach", defaultMessage: "Choose for each file" },
});
const looseMessage = defineMessage<{ count: number; exams: string }>({
  id: "upload.ask.loose",
  defaultMessage:
    "Are these {count, number} {exams, select, true {exams} other {files}} from one patient?",
});
const foldersMessage = defineMessage<{ count: number; folder: string }>({
  id: "upload.ask.folders",
  defaultMessage:
    "{count, plural, one {Is the folder “{folder}” one patient?} other {Is each of these # folders one patient?}}",
});
const modalityMessage = defineMessage<{ count: number }>({
  id: "upload.ask.modality",
  defaultMessage: "{count, plural, one {What is this file?} other {What are these # files?}}",
});

/** Names shown under a question at most. */
const SHOWN = 6;

const listed = (names: readonly string[]) =>
  names.length > SHOWN ? `${names.slice(0, SHOWN).join(", ")}, …` : names.join(", ");

function Ask({
  title,
  names,
  kind,
  children,
}: {
  readonly title: string;
  readonly names?: readonly string[];
  readonly kind: string;
  readonly children: ReactNode;
}) {
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-3 border-b border-line pb-5 last:border-b-0"
      data-guide="upload-question"
      data-kind={kind}
    >
      <legend className="float-start w-full text-base font-semibold">{title}</legend>
      {names && names.length > 0 && (
        <p className="wrap-anywhere font-mono text-xs text-fg-muted">{listed(names)}</p>
      )}
      <div className="flex flex-wrap gap-2" data-density="comfortable">
        {children}
      </div>
    </fieldset>
  );
}

export interface QuestionsProps {
  readonly questions: readonly Question[];
  readonly entries: ReadonlyMap<string, ManifestModality>;
  /** The sites to choose from, while none is chosen. */
  readonly sites?: readonly { readonly id: string; readonly name: string }[];
  readonly onSite: (id: string) => void;
  readonly onAnswer: (update: (patients: readonly PlanPatient[]) => PlanPatient[]) => void;
  /** Opens the list of patients, where each series' modality is chosen on its own. */
  readonly onChooseEach: () => void;
}

export function Questions({
  questions,
  entries,
  sites,
  onSite,
  onAnswer,
  onChooseEach,
}: QuestionsProps) {
  const intl = useIntl();
  return (
    <>
      {sites && (
        <Ask title={intl.formatMessage(messages.site)} kind="site">
          <Select
            className="w-72"
            label={intl.formatMessage(messages.siteLabel)}
            hideLabel
            placeholder={intl.formatMessage(messages.pickSite)}
            selectedKey={null}
            onSelectionChange={(key) => typeof key === "string" && onSite(key)}
            data-guide="upload-ask-site"
          >
            {sites.map((site) => (
              <SelectItem key={site.id} id={site.id}>
                {site.name}
              </SelectItem>
            ))}
          </Select>
        </Ask>
      )}
      {questions.map((question) => {
        if (question.kind === "loose") {
          const { patient, count, names } = question;
          return (
            <Ask
              key={`loose ${patient}`}
              kind="loose"
              title={intl.formatMessage(looseMessage, { count, exams: String(question.exams) })}
              names={names}
            >
              <Button
                onPress={() => onAnswer((plan) => keepTogether(plan, [patient]))}
                data-guide="upload-ask-one"
              >
                <FormattedMessage {...messages.one} />
              </Button>
              <Button
                onPress={() => onAnswer((plan) => oneEach(plan, [patient]))}
                data-guide="upload-ask-each"
              >
                <FormattedMessage {...messages.each} />
              </Button>
            </Ask>
          );
        }
        if (question.kind === "folders") {
          const { patients, folders, names } = question;
          return (
            <Ask
              key="folders"
              kind="folders"
              title={intl.formatMessage(foldersMessage, {
                count: folders.length,
                folder: folders[0] ?? "",
              })}
              names={folders.length > 1 ? folders : names}
            >
              <Button
                onPress={() => onAnswer((plan) => keepTogether(plan, patients))}
                data-guide="upload-ask-one"
              >
                <FormattedMessage {...messages.yes} />
              </Button>
              <Button
                onPress={() => onAnswer((plan) => oneEach(plan, patients))}
                data-guide="upload-ask-each"
              >
                <FormattedMessage {...messages.perFile} />
              </Button>
            </Ask>
          );
        }
        if (question.kind === "level") {
          const { patients, inner, outer } = question;
          return (
            <Ask key="level" kind="level" title={intl.formatMessage(messages.level)}>
              <Button
                className="h-auto max-w-full whitespace-normal wrap-anywhere"
                onPress={() => onAnswer((plan) => outerIsPatient(plan, patients))}
                data-guide="upload-ask-outer"
              >
                {listed(outer)}
              </Button>
              <Button
                className="h-auto max-w-full whitespace-normal wrap-anywhere"
                onPress={() => onAnswer((plan) => keepTogether(plan, patients))}
                data-guide="upload-ask-inner"
              >
                {listed(inner)}
              </Button>
            </Ask>
          );
        }
        const { series, names } = question;
        return (
          <Ask
            key={`modality ${question.entries.join(" ")}`}
            kind="modality"
            title={intl.formatMessage(modalityMessage, { count: series.length })}
            names={names}
          >
            {question.entries.map((id) => {
              const entry = entries.get(id);
              return (
                entry && (
                  <Button
                    key={id}
                    onPress={() => onAnswer((plan) => setModality(plan, series, entry))}
                    data-guide="upload-ask-modality"
                  >
                    {nameOf(entry.name, id)}
                  </Button>
                )
              );
            })}
            {series.length > 1 && (
              <Button variant="ghost" onPress={onChooseEach} data-guide="upload-ask-each-modality">
                <FormattedMessage {...messages.chooseEach} />
              </Button>
            )}
          </Ask>
        );
      })}
    </>
  );
}
