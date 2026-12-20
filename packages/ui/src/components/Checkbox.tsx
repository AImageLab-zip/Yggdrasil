import { Check, Minus } from "lucide-react";
import {
  composeRenderProps,
  Checkbox as RACCheckbox,
  type CheckboxProps as RACCheckboxProps,
} from "react-aria-components";
import { type GuideProps, withClassName } from "../cn.ts";

export interface CheckboxProps extends RACCheckboxProps, GuideProps {}

export function Checkbox({ className, children, ...props }: CheckboxProps) {
  return (
    <RACCheckbox
      {...props}
      className={withClassName(
        className,
        // `relative`: React Aria's visually hidden input is absolutely positioned; without a
        // positioned label it escapes every scrolling pane and makes the document scroll.
        "group relative inline-flex items-center gap-2 text-sm text-fg data-disabled:opacity-50",
      )}
    >
      {composeRenderProps(children, (children, { isSelected, isIndeterminate }) => (
        <>
          <span
            aria-hidden
            className="flex size-4 shrink-0 items-center justify-center rounded-control border border-line-strong bg-surface text-surface group-data-focus-visible:focus-ring group-data-invalid:border-error group-data-selected:border-fg group-data-selected:bg-fg group-data-indeterminate:border-fg group-data-indeterminate:bg-fg [&_svg]:size-3"
          >
            {isIndeterminate ? <Minus strokeWidth={3} /> : isSelected && <Check strokeWidth={3} />}
          </span>
          {children}
        </>
      ))}
    </RACCheckbox>
  );
}
