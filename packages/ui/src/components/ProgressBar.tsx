import {
  Label,
  ProgressBar as RACProgressBar,
  type ProgressBarProps as RACProgressBarProps,
} from "react-aria-components";
import { cn, type GuideProps, withClassName } from "../cn.ts";
import { cellFillClass, cellFillStyle, TRACK } from "./Meter.tsx";

export interface ProgressBarProps extends Omit<RACProgressBarProps, "children">, GuideProps {
  /** Visible label. Without one, pass `aria-label`. */
  label?: string;
  /** Shows the formatted value (`formatOptions`, `valueLabel`) next to the label. */
  showValue?: boolean;
}

export function ProgressBar({ label, showValue = false, className, ...props }: ProgressBarProps) {
  return (
    <RACProgressBar {...props} className={withClassName(className, "flex flex-col gap-1")}>
      {({ percentage, valueText, isIndeterminate }) => (
        <>
          {(label || showValue) && (
            <div className="cell-width flex justify-between gap-2 text-xs">
              {label && <Label className="font-medium text-fg">{label}</Label>}
              {showValue && !isIndeterminate && (
                <span className="ms-auto font-mono text-fg-muted">{valueText}</span>
              )}
            </div>
          )}
          <div className={cn("h-2", TRACK)}>
            <div
              className={cn(
                "h-full bg-signal-600",
                isIndeterminate
                  ? "w-2/5 animate-indeterminate motion-reduce:animate-none"
                  : cellFillClass((percentage ?? 0) / 100),
              )}
              style={isIndeterminate ? undefined : cellFillStyle((percentage ?? 0) / 100)}
            />
          </div>
        </>
      )}
    </RACProgressBar>
  );
}
