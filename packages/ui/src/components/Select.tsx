import { Check, ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import {
  Button,
  composeRenderProps,
  FieldError,
  ListBox,
  ListBoxItem,
  type ListBoxItemProps,
  Popover,
  Select as RACSelect,
  type SelectProps as RACSelectProps,
  SelectValue,
  Text,
  type ValidationResult,
} from "react-aria-components";
import { cn, type GuideProps, withClassName } from "../cn.ts";
import { buttonClasses } from "./Button.tsx";
import { FieldLabel } from "./FieldLabel.tsx";
import { descriptionClasses, errorClasses, fieldClasses, overlayClasses } from "./fields.ts";

export interface SelectProps<T extends object>
  extends Omit<RACSelectProps<T>, "children">,
    GuideProps {
  label: string;
  description?: string;
  errorMessage?: string | ((validation: ValidationResult) => string);
  items?: Iterable<T>;
  children: ReactNode | ((item: T) => ReactNode);
  /** The label is for screen readers only (a table row under a column header). */
  hideLabel?: boolean;
}

export function Select<T extends object>({
  label,
  description,
  errorMessage,
  items,
  children,
  className,
  hideLabel = false,
  ...props
}: SelectProps<T>) {
  return (
    <RACSelect {...props} className={withClassName(className, fieldClasses)}>
      <FieldLabel label={label} required={props.isRequired} hidden={hideLabel} />
      <Button
        className={cn(
          buttonClasses("secondary"),
          "h-auto min-h-control justify-between py-1 text-start font-normal whitespace-normal data-pressed:bg-surface",
        )}
      >
        <SelectValue className="min-w-0 wrap-break-word data-placeholder:text-fg-muted" />
        <ChevronDown aria-hidden className="text-fg-muted" />
      </Button>
      {description && (
        <Text slot="description" className={descriptionClasses}>
          {description}
        </Text>
      )}
      <FieldError className={errorClasses}>{errorMessage}</FieldError>
      <Popover className={cn(overlayClasses, "min-w-(--trigger-width)")}>
        <ListBox items={items} className="max-h-72 overflow-auto p-1 outline-none">
          {children}
        </ListBox>
      </Popover>
    </RACSelect>
  );
}

export interface SelectItemProps<T> extends ListBoxItemProps<T>, GuideProps {
  /**
   * Leaves out the tick on the selected item, for items that show marks of their own (a done
   * tick): the selected item is set in medium weight and the accent instead.
   */
  hideCheck?: boolean;
}

export function SelectItem<T extends object>({
  className,
  children,
  hideCheck = false,
  ...props
}: SelectItemProps<T>) {
  return (
    <ListBoxItem
      // Type-to-select needs the text, which the wrapping render function hides from React Aria.
      textValue={props.textValue ?? (typeof children === "string" ? children : undefined)}
      {...props}
      className={withClassName(
        className,
        cn(
          "flex min-h-control items-center gap-2 rounded-control px-control-x py-1 text-sm text-fg outline-none data-focused:bg-subtle data-disabled:opacity-50",
          hideCheck && "data-selected:font-medium data-selected:text-selected-fg",
        ),
      )}
    >
      {composeRenderProps(children, (children, { isSelected }) => (
        <>
          <span className="flex-1 wrap-break-word">{children}</span>
          {isSelected && !hideCheck && <Check aria-hidden className="size-4 text-signal-600" />}
        </>
      ))}
    </ListBoxItem>
  );
}
