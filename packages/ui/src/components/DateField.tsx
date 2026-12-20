import {
  type CalendarDate,
  type CalendarDateTime,
  parseDate,
  parseDateTime,
} from "@internationalized/date";
import {
  DateInput,
  DateSegment,
  FieldError,
  DateField as RACDateField,
  Text,
} from "react-aria-components";
import { cn, type GuideProps } from "../cn.ts";
import { FieldLabel } from "./FieldLabel.tsx";
import { descriptionClasses, errorClasses, fieldClasses, inputClasses } from "./fields.ts";

export interface DateFieldProps extends GuideProps {
  label: string;
  /**
   * The value as a native date input holds it: `2026-11-21` for a day, `2026-11-21T18:30` to the
   * minute; `""` when empty or incomplete.
   */
  value: string;
  onChange: (value: string) => void;
  /** `day` (default) or `minute`. */
  granularity?: "day" | "minute";
  description?: string;
  isRequired?: boolean;
  isDisabled?: boolean;
  /** An error message for `value`, or null when it is valid. */
  validate?: (value: string) => string | null;
  className?: string;
}

type Value = CalendarDate | CalendarDateTime;

function parse(value: string, minute: boolean): Value | null {
  if (!value) return null;
  try {
    return minute ? parseDateTime(value) : parseDate(value);
  } catch {
    return null;
  }
}

function format(value: Value | null, minute: boolean): string {
  if (!value) return "";
  // `CalendarDateTime` prints seconds; a native input stops at the minute.
  return minute ? value.toString().slice(0, 16) : value.toString();
}

/**
 * A date, or a date and time, typed in segments in the interface language's order and format
 * (en-GB: 21/11/2026, it-IT: 21/11/2026), unlike a native date input, which follows the
 * browser's. Times are always on the 24-hour clock.
 */
export function DateField({
  label,
  value,
  onChange,
  granularity = "day",
  description,
  isRequired,
  isDisabled,
  validate,
  className,
  ...props
}: DateFieldProps) {
  const minute = granularity === "minute";
  return (
    <RACDateField
      {...props}
      value={parse(value, minute)}
      onChange={(next) => onChange(format(next as Value | null, minute))}
      granularity={granularity}
      hourCycle={24}
      isRequired={isRequired}
      isDisabled={isDisabled}
      validate={validate && ((next) => validate(format(next as Value | null, minute)))}
      className={cn(fieldClasses, className)}
    >
      <FieldLabel label={label} required={isRequired} />
      <DateInput
        className={cn(inputClasses, "flex items-center tabular-nums data-focus-within:focus-ring")}
      >
        {(segment) => (
          <DateSegment
            segment={segment}
            // Each editable segment is a 24 px target (WCAG 2.5.8); the separators stay narrow.
            className="inline-flex h-6 min-w-6 items-center justify-center outline-none data-focused:bg-fg data-focused:text-surface data-placeholder:text-fg-muted data-focused:data-placeholder:text-surface data-[type=literal]:min-w-0"
          />
        )}
      </DateInput>
      {description && (
        <Text slot="description" className={descriptionClasses}>
          {description}
        </Text>
      )}
      <FieldError className={errorClasses} />
    </RACDateField>
  );
}
