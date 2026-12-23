/**
 * The patients that lack something the project requires, each with only the fields to fill in:
 * the required clinical form fields, or a pseudonym that cannot be used.
 */
import type { FormField } from "@yggdrasil/specs";
import { TextField } from "@yggdrasil/ui";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { Pager, usePaged } from "../admin/Pager.tsx";
import type { ProjectIndex } from "../data/projectIndex.ts";
import { resolveFields } from "../fields/check.ts";
import { FieldRenderer } from "../fields/FieldRenderer.tsx";
import { registry } from "../plugins.ts";
import { pseudonymError } from "./PatientCard.tsx";
import { effectiveForm, type PlanPatient, type PlanProblemCode } from "./plan.ts";

const messages = defineMessages({
  code: { id: "upload.patient.pseudonym", defaultMessage: "Pseudonym" },
  pages: { id: "upload.patientPages", defaultMessage: "Pages of patients" },
});
const titleMessage = defineMessage<{ count: number }>({
  id: "upload.ask.details",
  defaultMessage: "{count, plural, one {This patient needs} other {These # patients need}} details",
});

export interface MissingDetailsProps {
  /** The patients that lacked something when the page began to ask, with what they lacked. */
  readonly asked: ReadonlyMap<string, ReadonlySet<PlanProblemCode>>;
  readonly patients: readonly PlanPatient[];
  readonly index: ProjectIndex;
  readonly form: readonly FormField[];
  readonly problems: (patient: string) => readonly PlanProblemCode[];
  /** Mark what is still missing, after a press of Upload. */
  readonly showMissing: boolean;
  readonly onChange: (patient: string, update: (patient: PlanPatient) => PlanPatient) => void;
}

/** The fields the project requires of a patient, given its answers, and those answered wrongly. */
function wantedFields(form: readonly FormField[], values: Readonly<Record<string, unknown>>) {
  return resolveFields(form, values, registry).flatMap(({ field, visible, required, problem }) => {
    if (!visible || (!required && !problem)) return [];
    // Shown and required as the whole form decides, whatever the few fields rendered here say.
    const { showIf: _, ...rest } = field;
    return [{ ...rest, required }];
  });
}

export function MissingDetails({
  asked,
  patients,
  index,
  form,
  problems,
  showMissing,
  onChange,
}: MissingDetailsProps) {
  const intl = useIntl();
  const { shown, paging } = usePaged(
    patients.filter(({ key }) => asked.has(key)),
    "upload-details",
  );
  if (shown.length === 0) return null;
  return (
    <section
      className="flex flex-col gap-3"
      aria-labelledby="upload-details-title"
      data-guide="upload-details"
    >
      <h3 id="upload-details-title" className="text-base font-semibold">
        {intl.formatMessage(titleMessage, { count: asked.size })}
      </h3>
      <ul className="flex flex-col border-t border-line">
        {shown.map((patient) => {
          const codes = asked.get(patient.key);
          const wantsCode = [...(codes ?? [])].some((code) => code.startsWith("pseudonym"));
          const error = pseudonymError(intl, problems(patient.key));
          const name = patient.sourceId || patient.pseudonym;
          return (
            <li
              key={patient.key}
              className="flex flex-wrap items-start gap-x-8 gap-y-3 border-b border-line py-4"
              data-guide="upload-details-patient"
            >
              <span className="w-48 pt-1 wrap-anywhere font-mono text-xs">{name}</span>
              {wantsCode && (
                <TextField
                  className="w-56"
                  label={intl.formatMessage(messages.code)}
                  value={patient.pseudonym}
                  onChange={(pseudonym) =>
                    onChange(patient.key, (current) => ({
                      ...current,
                      pseudonym,
                      pseudonymSource: "typed",
                    }))
                  }
                  isRequired
                  maxLength={64}
                  isInvalid={!!error}
                  errorMessage={error}
                  mono
                  data-guide="upload-pseudonym"
                />
              )}
              {codes?.has("form") && (
                <fieldset className="min-w-64 flex-1" data-guide="upload-form">
                  <legend className="sr-only">{name}</legend>
                  <FieldRenderer
                    className="flex-row flex-wrap gap-x-8"
                    fields={wantedFields(form, effectiveForm(patient, index))}
                    values={effectiveForm(patient, index)}
                    onChange={(id, value) =>
                      onChange(patient.key, (current) => ({
                        ...current,
                        form: { ...effectiveForm(current, index), [id]: value },
                        formEdited: true,
                      }))
                    }
                    registry={registry}
                    density="compact"
                    showMissing={showMissing && problems(patient.key).includes("form")}
                  />
                </fieldset>
              )}
            </li>
          );
        })}
      </ul>
      {paging && (
        <Pager
          label={intl.formatMessage(messages.pages)}
          guide="upload-details-pager"
          {...paging}
        />
      )}
    </section>
  );
}
