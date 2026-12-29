import type { ReactNode } from "react";
import {
  FieldError,
  Radio as RACRadio,
  RadioGroup as RACRadioGroup,
  type RadioGroupProps as RACRadioGroupProps,
  type RadioProps as RACRadioProps,
  Text,
  type ValidationResult,
} from "react-aria-components";
import { cn, type GuideProps, withClassName } from "../cn.ts";
import { FieldLabel } from "./FieldLabel.tsx";
import { descriptionClasses, errorClasses, fieldClasses } from "./fields.ts";

export interface RadioGroupProps extends Omit<RACRadioGroupProps, "children">, GuideProps {
  label: string;
  description?: string;
  errorMessage?: string | ((validation: ValidationResult) => string);
  children: ReactNode;
}

export function RadioGroup({
  label,
  description,
  errorMessage,
  children,
  className,
  ...props
}: RadioGroupProps) {
  return (
    <RACRadioGroup {...props} className={withClassName(className, fieldClasses)}>
      <FieldLabel label={label} required={props.isRequired} />
      <div className="flex flex-col">{children}</div>
      {description && (
        <Text slot="description" className={descriptionClasses}>
          {description}
        </Text>
      )}
      <FieldError className={errorClasses}>{errorMessage}</FieldError>
    </RACRadioGroup>
  );
}

export interface RadioProps extends RACRadioProps, GuideProps {}

export function Radio({ className, children, ...props }: RadioProps) {
  return (
    <RACRadio
      {...props}
      className={withClassName(
        className,
        // `relative`: keeps the visually hidden input inside its pane (see Checkbox).
        "group relative inline-flex min-h-control items-center gap-2 text-sm text-fg data-disabled:opacity-50",
      )}
    >
      {(renderProps) => (
        <>
          <span
            aria-hidden
            className="flex size-4 shrink-0 items-center justify-center rounded-full border border-line-strong bg-surface group-data-focus-visible:focus-ring group-data-invalid:border-error group-data-selected:border-signal-600"
          >
            <span className="size-2 rounded-full bg-signal-600 opacity-0 group-data-selected:opacity-100" />
          </span>
          {typeof children === "function" ? children(renderProps) : children}
        </>
      )}
    </RACRadio>
  );
}

/** The radio's mark alone, for a row that is one of several choices and draws itself. */
export function RadioMark({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-full border bg-surface",
        on ? "border-signal-600" : "border-line-strong",
      )}
    >
      {on && <span className="size-2 rounded-full bg-signal-600" />}
    </span>
  );
}
