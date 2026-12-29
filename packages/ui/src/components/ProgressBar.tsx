import {
  Label,
  ProgressBar as RACProgressBar,
  type ProgressBarProps as RACProgressBarProps,
} from "react-aria-components";
import { type GuideProps, withClassName } from "../cn.ts";
import { Strip, wholePieces } from "./Strip.tsx";

export interface ProgressBarProps extends Omit<RACProgressBarProps, "children">, GuideProps {
  /** Visible label. Without one, pass `aria-label`. */
  label?: string;
  /** Shows the formatted value (`formatOptions`, `valueLabel`) next to the label. */
  showValue?: boolean;
}

/**
 * Work that advances: a flat strip filled to its true share (`Strip`). When its range is a few
 * whole things (a whole `value` of 2 to 6 things, counted from 0) it is cut into one piece each;
 * a percentage, bytes or anything larger never is. Without a known end (`isIndeterminate`) a piece
 * runs along the strip, and with reduced motion the strip stands still, striped.
 */
export function ProgressBar({ label, showValue = false, className, ...props }: ProgressBarProps) {
  const { value = 0, minValue = 0, maxValue = 100 } = props;
  return (
    <RACProgressBar {...props} className={withClassName(className, "flex flex-col gap-1")}>
      {({ percentage, valueText, isIndeterminate }) => (
        <>
          {(label || showValue) && (
            <div className="flex justify-between gap-2 text-xs">
              {label && <Label className="font-medium text-fg">{label}</Label>}
              {showValue && !isIndeterminate && (
                <span className="ms-auto font-mono text-fg-muted">{valueText}</span>
              )}
            </div>
          )}
          <Strip
            share={(percentage ?? 0) / 100}
            indeterminate={isIndeterminate}
            pieces={isIndeterminate ? undefined : wholePieces(value, minValue, maxValue)}
          />
        </>
      )}
    </RACProgressBar>
  );
}
