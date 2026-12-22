import type { PluginRegistry, TextLookup } from "@yggdrasil/plugin-api";
import type { EncryptedText } from "@yggdrasil/specs";
import { cn } from "@yggdrasil/ui";
import { useMemo } from "react";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { type Field, type FieldContext, resolveFields } from "./check.ts";

const messages = defineMessages({
  encrypted: { id: "fields.encrypted", defaultMessage: "Encrypted" },
  required: { id: "fields.required", defaultMessage: "Required." },
  invalid: { id: "fields.invalid", defaultMessage: "Invalid value." },
  unknownOption: { id: "fields.unknownOption", defaultMessage: "Not one of the options." },
  tooFew: { id: "fields.tooFew", defaultMessage: "Select more options." },
  tooMany: { id: "fields.tooMany", defaultMessage: "Select fewer options." },
  belowMinimum: { id: "fields.belowMinimum", defaultMessage: "Below the minimum." },
  aboveMaximum: { id: "fields.aboveMaximum", defaultMessage: "Above the maximum." },
  notInteger: { id: "fields.notInteger", defaultMessage: "Enter a whole number." },
  tooLong: { id: "fields.tooLong", defaultMessage: "Too long." },
  noAnswer: { id: "fields.noAnswer", defaultMessage: "No answer" },
});

const unavailable = defineMessage<{ name: string }>({
  id: "fields.unavailable",
  defaultMessage: "{name}: not available here.",
});

/** Messages for the problem codes of the built-in types; other codes read as invalid. */
const problemMessages: Record<string, keyof typeof messages> = {
  required: "required",
  "unknown-option": "unknownOption",
  "unknown-level": "unknownOption",
  "too-few": "tooFew",
  "too-many": "tooMany",
  "below-minimum": "belowMinimum",
  "above-maximum": "aboveMaximum",
  "not-integer": "notInteger",
  "too-long": "tooLong",
};

export interface FieldRendererProps {
  /** Tasks or clinical form fields, in display order. */
  fields: readonly Field[];
  /** Bodies by field ID, on the current target; a missing entry is unanswered. */
  values: Readonly<Record<string, unknown>>;
  /** A field's new body, or `undefined` when it was cleared. */
  onChange: (id: string, value: unknown) => void;
  /**
   * The item of a field's answer the reader is on, as its control reports it (plugin API 1.10.0:
   * `InputProps.onItemFocus`), for the number keys.
   */
  onItemFocus?: (id: string, item: string | undefined) => void;
  /**
   * Answers processors propose, by field ID (plugin API 1.13.0: `InputProps.proposed`): a
   * control marks them on the question.
   */
  proposed?: Readonly<Record<string, readonly unknown[]>>;
  /**
   * An empty field's hint, by field ID (plugin API 1.14.0: `InputProps.placeholder`): "Start
   * dictating…" where a free-text answer can be dictated.
   */
  placeholders?: Readonly<Record<string, string>>;
  /** The field the host's number keys act on now (plugin API 1.17.0: `InputProps.takesKeys`). */
  takesKeys?: string;
  registry: PluginRegistry;
  /** Show-if over a wider set of items (a task panel); by default the fields themselves. */
  context?: FieldContext;
  /**
   * Decrypts an `EncryptedText` name the caller has already decrypted (the manifest's texts),
   * or `undefined` while it cannot; such names show a placeholder.
   */
  decrypt?: (text: EncryptedText) => string | undefined;
  /** Sets the controls' density; by default it is inherited. */
  density?: "compact" | "comfortable";
  /** Also flag required fields that are still unanswered, as after a submit attempt. */
  showMissing?: boolean;
  disabled?: boolean;
  /**
   * Answers as text, read only (outside annotation mode): each type's `display`, or its input,
   * disabled, for a type without one.
   */
  asText?: boolean;
  /**
   * With `asText`, the field's name for assistive technology only: where the host already heads
   * the answer with it (an opinion's card).
   */
  hiddenLabels?: boolean;
  className?: string;
}

/**
 * Renders fields with their type's input (spec §6, §11): hidden fields are left out, shown
 * required ones are marked, and invalid values show why. `resolveFields` gives a host the same
 * verdicts, to decide whether the fields can be submitted.
 */
export function FieldRenderer({
  fields,
  values,
  onChange,
  onItemFocus,
  proposed,
  placeholders,
  takesKeys,
  registry,
  context,
  decrypt,
  density,
  showMissing = false,
  disabled,
  asText = false,
  hiddenLabels = false,
  className,
}: FieldRendererProps) {
  const intl = useIntl();
  const text = useMemo<TextLookup>(() => {
    const placeholder = intl.formatMessage(messages.encrypted);
    return (name) => (typeof name === "string" ? name : (decrypt?.(name) ?? placeholder));
  }, [intl, decrypt]);
  const resolved = resolveFields(fields, values, registry, context);

  return (
    <div
      data-density={density}
      className={cn("flex flex-col", density === "comfortable" ? "gap-5" : "gap-3", className)}
    >
      {resolved.map(({ field, type, config, visible, required, problem }) => {
        if (!visible) return null;
        const label = text(field.name);
        const Input = type?.input;
        if (!Input || problem?.code === "config") {
          return (
            <p key={field.id} data-guide={`field-${field.id}`} className="text-sm text-fg-muted">
              {intl.formatMessage(unavailable, { name: label })}
            </p>
          );
        }
        const Display = type?.display;
        if (asText && Display) {
          const value = values[field.id];
          // An answer the type refuses (an option since removed) says why, never a missing one.
          const invalid = problem && problem.code !== "required";
          return (
            <dl key={field.id} data-guide={`field-${field.id}`} className="flex flex-col gap-0.5">
              <dt className={hiddenLabels ? "sr-only" : "text-xs font-medium text-fg"}>{label}</dt>
              <dd className="min-w-0 text-sm break-words" data-guide="field-answer">
                {value === undefined ? (
                  <span className="text-fg-muted">{intl.formatMessage(messages.noAnswer)}</span>
                ) : (
                  <Display config={config} value={value} label={label} text={text} />
                )}
              </dd>
              {invalid && (
                <dd className="text-xs text-error-fg">{problemMessage(intl, problem.code)}</dd>
              )}
            </dl>
          );
        }
        const shown = problem && (problem.code !== "required" || (showMissing && !asText));
        return (
          <div key={field.id} data-guide={`field-${field.id}`}>
            <Input
              config={config}
              value={values[field.id]}
              onChange={(value) => onChange(field.id, value)}
              {...(onItemFocus && { onItemFocus: (item) => onItemFocus(field.id, item) })}
              {...(proposed?.[field.id]?.length && { proposed: proposed[field.id] })}
              {...(takesKeys === field.id && { takesKeys: true })}
              {...(placeholders?.[field.id] !== undefined && {
                placeholder: placeholders[field.id],
              })}
              label={label}
              required={required}
              disabled={disabled || asText}
              errorMessage={shown ? problemMessage(intl, problem.code) : undefined}
              text={text}
            />
          </div>
        );
      })}
    </div>
  );
}

function problemMessage(intl: IntlShape, code: string): string {
  return intl.formatMessage(messages[problemMessages[code] ?? "invalid"]);
}
