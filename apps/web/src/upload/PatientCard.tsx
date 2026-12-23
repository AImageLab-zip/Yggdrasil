/**
 * One patient of an upload plan as a row of the plan table (audit SETUP-27): the real ID (kept on
 * this device), the pseudonym the site assigns or the project's pattern generates, whether the
 * project has the patient already, what the files hold and what needs a look. The row opens to
 * the patient's studies and series and the clinical form.
 */
import type { FormField, ManifestModality, Structure } from "@yggdrasil/specs";
import { Badge, cn, IconButton, TextField } from "@yggdrasil/ui";
import { missingSeries } from "@yggdrasil/upload/structure";
import { ChevronDown, ChevronRight, Trash2 } from "lucide-react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import type { ProjectIndex } from "../data/projectIndex.ts";
import { FieldRenderer } from "../fields/FieldRenderer.tsx";
import { registry } from "../plugins.ts";
import {
  effectiveForm,
  existingPatient,
  included,
  isAdded,
  type PlanPatient,
  type PlanProblemCode,
} from "./plan.ts";
import { StudyAssignment } from "./StudyAssignment.tsx";

const messages = defineMessages({
  realId: { id: "upload.patient.realId", defaultMessage: "Real patient ID" },
  realIdHelp: {
    id: "upload.patient.realIdHelp",
    defaultMessage: "Stays on this device.",
  },
  noRealId: { id: "upload.patient.noRealId", defaultMessage: "No patient in the files." },
  pseudonym: { id: "upload.patient.pseudonym", defaultMessage: "Pseudonym" },
  existing: { id: "upload.patient.existing", defaultMessage: "Existing patient" },
  new: { id: "upload.patient.new", defaultMessage: "New patient" },
  formsOnly: { id: "upload.patient.formsOnly", defaultMessage: "Clinical form only." },
  form: { id: "upload.patient.form", defaultMessage: "Clinical form" },
  remove: { id: "upload.patient.remove", defaultMessage: "Remove" },
  missing: { id: "upload.patient.missing", defaultMessage: "Enter a pseudonym." },
  duplicate: {
    id: "upload.patient.duplicate",
    defaultMessage: "Pseudonym already used in this upload.",
  },
  otherSite: {
    id: "upload.patient.otherSite",
    defaultMessage: "Pseudonym used at another site.",
  },
  dicom: {
    id: "upload.patient.dicomPseudonym",
    defaultMessage: "Max 64 characters; no \\, ^, = or edge spaces.",
  },
  missingSeries: { id: "upload.patient.missingSeries", defaultMessage: "Series missing" },
  fix: { id: "upload.patient.fix", defaultMessage: "Fix" },
});

const fromFilesMessage = defineMessage<{ id: string }>({
  id: "upload.patient.fromFiles",
  defaultMessage: "Real ID from files: {id}",
});
const contentsMessage = defineMessage<{ series: number; files: number }>({
  id: "upload.patient.contents",
  defaultMessage:
    "{series, plural, one {# series} other {# series}} · {files, plural, one {# file} other {# files}}",
});
const detailsMessage = defineMessage<{ patient: string }>({
  id: "upload.patient.details",
  defaultMessage: "Studies and form of {patient}",
});
const unnamedMessage = defineMessage({
  id: "upload.patient.unnamed",
  defaultMessage: "this patient",
});

const pseudonymErrors: Partial<Record<PlanProblemCode, keyof typeof messages>> = {
  "pseudonym-missing": "missing",
  "pseudonym-duplicate": "duplicate",
  "pseudonym-other-site": "otherSite",
  "pseudonym-dicom": "dicom",
};

/** What is wrong with a patient's pseudonym, if anything. */
export function pseudonymError(
  intl: IntlShape,
  problems: readonly PlanProblemCode[],
): string | undefined {
  const message = problems.map((code) => pseudonymErrors[code]).find(Boolean);
  return message && intl.formatMessage(messages[message]);
}

/**
 * The plan table's columns, shared by its header and every row so they line up (from lg; below
 * it each row wraps): open, real ID, pseudonym, patient, contents, to check, remove.
 */
export const PLAN_COLUMNS =
  "lg:grid lg:grid-cols-[2rem_minmax(9rem,1fr)_minmax(11rem,16rem)_8.5rem_9rem_minmax(7rem,1fr)_2rem] lg:items-center lg:gap-x-3";

/** Whether a study of the patient lacks a series the project's structure requires. */
export function lacksSeries(patient: PlanPatient, structure: Structure | undefined): boolean {
  return patient.studies.some(
    (study) =>
      missingSeries(structure, { timepoint: study.timepoint, series: included(study) }).length > 0,
  );
}

export interface PatientCardProps {
  readonly patient: PlanPatient;
  readonly index: ProjectIndex;
  readonly entries: ReadonlyMap<string, ManifestModality>;
  readonly structure: Structure | undefined;
  readonly form: readonly FormField[];
  /** Problems of this patient to show (after an upload attempt). */
  readonly problems: readonly PlanProblemCode[];
  /** The row is open: its studies, series and clinical form show. */
  readonly open: boolean;
  /** Opens or closes the row; absent, the row stays as it is (the guide's example). */
  readonly onOpenChange?: (open: boolean) => void;
  /** Applies a change to the patient as it is when the change lands (edits may arrive together). */
  readonly onChange: (update: (patient: PlanPatient) => PlanPatient) => void;
  readonly onRemove: () => void;
  /** The pseudonym field lost focus: its problems show from then on. */
  readonly onPseudonymBlur?: () => void;
}

export function PatientCard({
  patient,
  index,
  entries,
  structure,
  form,
  problems,
  open,
  onOpenChange,
  onChange,
  onRemove,
  onPseudonymBlur,
}: PatientCardProps) {
  const intl = useIntl();
  const existing = existingPatient(index, patient.pseudonym);
  const codeError = pseudonymError(intl, problems);
  const otherProblems = problems.filter((code) => !pseudonymErrors[code]).length;
  const fromFiles = !isAdded(patient);
  const seriesCount = patient.studies.flatMap(included).length;
  const fileCount = patient.studies
    .flatMap(included)
    .reduce((sum, series) => sum + series.scanned.assets.length, 0);
  const lacking = lacksSeries(patient, structure);
  const name = patient.pseudonym || intl.formatMessage(unnamedMessage);
  const detailsId = `upload-details-${patient.key}`;

  return (
    <section
      className="flex flex-col border-b border-line last:border-b-0"
      data-guide="upload-patient"
      data-open={open || undefined}
      aria-label={patient.pseudonym || intl.formatMessage(messages.new)}
    >
      <div className={cn("flex flex-wrap items-start gap-x-3 gap-y-2 py-2", PLAN_COLUMNS)}>
        {onOpenChange ? (
          <IconButton
            icon={open ? ChevronDown : ChevronRight}
            label={intl.formatMessage(detailsMessage, { patient: name })}
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            onPress={() => onOpenChange(!open)}
            data-guide="upload-patient-open"
          />
        ) : (
          <span className="hidden lg:block" />
        )}
        {fromFiles && patient.sourceId ? (
          <p
            className="min-w-40 flex-1 wrap-anywhere font-mono text-sm lg:min-w-0"
            title={intl.formatMessage(messages.realIdHelp)}
            data-guide="upload-real-id"
          >
            <span className="sr-only">
              <FormattedMessage {...fromFilesMessage} values={{ id: patient.sourceId }} />
            </span>
            <span aria-hidden>{patient.sourceId}</span>
          </p>
        ) : (
          <TextField
            className="min-w-40 flex-1 lg:min-w-0"
            label={intl.formatMessage(messages.realId)}
            hideLabel
            description={fromFiles ? intl.formatMessage(messages.noRealId) : undefined}
            placeholder={intl.formatMessage(messages.realId)}
            value={patient.sourceId}
            onChange={(sourceId) => onChange((current) => ({ ...current, sourceId }))}
            mono
            data-guide="upload-real-id"
          />
        )}
        <TextField
          className="min-w-44 flex-1 lg:min-w-0"
          label={intl.formatMessage(messages.pseudonym)}
          hideLabel
          value={patient.pseudonym}
          onChange={(pseudonym) =>
            onChange((current) => ({ ...current, pseudonym, pseudonymSource: "typed" }))
          }
          isRequired
          maxLength={64}
          onBlur={onPseudonymBlur}
          isInvalid={!!codeError}
          errorMessage={codeError}
          mono
          data-guide="upload-pseudonym"
        />
        <span className="min-h-control lg:flex lg:items-center">
          {patient.pseudonym.trim() && (
            <Badge tone={existing ? "info" : "neutral"} data-guide="upload-patient-match">
              <FormattedMessage {...(existing ? messages.existing : messages.new)} />
            </Badge>
          )}
        </span>
        <span className="text-sm text-fg-muted tabular-nums" data-guide="upload-patient-contents">
          {seriesCount > 0 ? (
            intl.formatMessage(contentsMessage, { series: seriesCount, files: fileCount })
          ) : (
            <FormattedMessage {...messages.formsOnly} />
          )}
        </span>
        <span className="flex flex-wrap gap-1" data-guide="upload-patient-flags">
          {lacking && (
            <Badge tone="warn">
              <FormattedMessage {...messages.missingSeries} />
            </Badge>
          )}
          {otherProblems > 0 && (
            <Badge tone="error">
              <FormattedMessage {...messages.fix} />
            </Badge>
          )}
        </span>
        {fromFiles ? (
          <span className="hidden lg:block" />
        ) : (
          <IconButton
            icon={Trash2}
            label={intl.formatMessage(messages.remove)}
            onPress={onRemove}
            data-guide="upload-remove-patient"
          />
        )}
      </div>
      {open && (
        <div
          id={detailsId}
          className="flex flex-col gap-3 pb-3 lg:ps-11"
          data-guide="upload-patient-details"
        >
          {patient.studies.length > 0 &&
            patient.studies.map((study, i) => (
              <StudyAssignment
                key={study.key}
                study={study}
                n={i + 1}
                alone={patient.studies.length === 1}
                entries={entries}
                structure={structure}
                onChange={(update) =>
                  onChange((current) => ({
                    ...current,
                    studies: current.studies.map((s) => (s.key === study.key ? update(s) : s)),
                  }))
                }
                patient={patient}
                onPatientChange={onChange}
              />
            ))}
          {form.length > 0 && (
            <fieldset className="flex flex-col gap-2" data-guide="upload-form">
              <legend className="mb-2 text-xs font-medium">
                <FormattedMessage {...messages.form} />
              </legend>
              <FieldRenderer
                fields={form}
                values={effectiveForm(patient, index)}
                onChange={(id, value) =>
                  onChange((current) => ({
                    ...current,
                    form: { ...effectiveForm(current, index), [id]: value },
                    formEdited: true,
                  }))
                }
                registry={registry}
                density="compact"
                showMissing={problems.includes("form")}
              />
            </fieldset>
          )}
        </div>
      )}
    </section>
  );
}
