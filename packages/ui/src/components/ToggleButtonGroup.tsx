import { type ReactNode, useId } from "react";
import {
  ToggleButton as RACToggleButton,
  ToggleButtonGroup as RACToggleButtonGroup,
  type ToggleButtonGroupProps as RACToggleButtonGroupProps,
  type ToggleButtonProps as RACToggleButtonProps,
} from "react-aria-components";
import { cn, type GuideProps, withClassName } from "../cn.ts";
import { buttonClasses } from "./Button.tsx";
import { FieldLabel } from "./FieldLabel.tsx";
import { descriptionClasses, errorClasses, fieldClasses } from "./fields.ts";

export interface ToggleButtonGroupProps
  extends Omit<RACToggleButtonGroupProps, "children" | "className">,
    GuideProps {
  /** Names the group; React Aria's toggle group is not a form field, so this labels it by id. */
  label: string;
  description?: string;
  /** Shown, and announced with the group, when set. */
  errorMessage?: string;
  isRequired?: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * A segmented row of toggle buttons. With `selectionMode="single"` it is a radio group: arrow keys
 * move between buttons, and pressing the selected one clears it unless `disallowEmptySelection`.
 */
export function ToggleButtonGroup({
  label,
  description,
  errorMessage,
  isRequired,
  className,
  children,
  "data-guide": guide,
  ...props
}: ToggleButtonGroupProps) {
  const id = useId();
  const describedBy = [description && `${id}-description`, errorMessage && `${id}-error`]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={cn(fieldClasses, className)} data-guide={guide}>
      <FieldLabel id={`${id}-label`} label={label} required={isRequired} />
      <RACToggleButtonGroup
        {...props}
        aria-labelledby={`${id}-label`}
        aria-describedby={describedBy || undefined}
        className="flex flex-wrap data-[orientation=vertical]:flex-col"
      >
        {children}
      </RACToggleButtonGroup>
      {description && (
        <span id={`${id}-description`} className={descriptionClasses}>
          {description}
        </span>
      )}
      {errorMessage && (
        <span id={`${id}-error`} className={errorClasses}>
          {errorMessage}
        </span>
      )}
    </div>
  );
}

export interface ToggleButtonProps extends RACToggleButtonProps, GuideProps {}

/** A button of a `ToggleButtonGroup`; neighbours share their borders. */
export function ToggleButton({ className, ...props }: ToggleButtonProps) {
  return (
    <RACToggleButton
      {...props}
      className={withClassName(
        className,
        cn(
          buttonClasses("secondary"),
          "rounded-none font-normal -ms-px first:ms-0 first:rounded-s-control last:rounded-e-control data-focus-visible:z-10 data-selected:z-[1] data-selected:border-fg data-selected:bg-fg data-selected:text-surface data-selected:data-hovered:bg-ink-700",
        ),
      )}
    />
  );
}
