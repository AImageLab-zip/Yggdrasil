import { type CSSProperties, type HTMLAttributes, useId } from "react";
import { useLocale } from "react-aria-components";
import { cn, type GuideProps } from "../cn.ts";

export type MeterTone = "accent" | "warn" | "error";

export interface MeterProps
  extends Omit<HTMLAttributes<HTMLDivElement>, "children" | "role">,
    GuideProps {
  value: number;
  minValue?: number;
  maxValue?: number;
  /** Visible label. Without one, pass `aria-label`. */
  label?: string;
  /** The value shown and announced; a percentage of the range by default. */
  valueLabel?: string;
  /** Shows the value next to the label. */
  showValue?: boolean;
  /** The share of the range from which the fill turns to warning (default 0.8). */
  warnAt?: number;
  /** The share of the range from which the fill turns to error (default 1: full). */
  errorAt?: number;
}

const fills: Record<MeterTone, string> = {
  accent: "bg-signal-600",
  warn: "bg-warn",
  error: "bg-error",
};

/**
 * The empty track: a row of outlined cells at 3:1 against the surface, so "0 of 4" still shows a
 * bar; the fill lights them (`cell-track`, styles.css). It is as wide as the whole cells that fit
 * (`cell-width`); a label row above it takes `cell-width` too.
 */
export const TRACK = "cell-track cell-width overflow-hidden";

/**
 * The fill of a cell track at `share` (0–1) of its range: empty and full exactly, anything between
 * in whole cells (`cell-fill`, styles.css). Pair it with `cellFillClass(share)`.
 */
export function cellFillStyle(share: number): CSSProperties {
  if (share <= 0) return { width: 0 };
  if (share >= 1) return { width: "100%" };
  return { "--cell-share": share } as CSSProperties;
}

/** The class that goes with `cellFillStyle(share)`. */
export function cellFillClass(share: number): string | undefined {
  return share > 0 && share < 1 ? "cell-fill" : undefined;
}

/** The tone of a meter at `share` (0–1) of its range. */
export function meterTone(share: number, warnAt = 0.8, errorAt = 1): MeterTone {
  if (share >= errorAt) return "error";
  if (share >= warnAt) return "warn";
  return "accent";
}

/**
 * A quantity within a known range, such as storage used against a quota. The fill carries the
 * severity on a neutral outlined track; callers that colour by severity say
 * so in text as well, since colour alone carries no meaning.
 *
 * It renders `role="meter"` itself: React Aria's `Meter` adds `progressbar` as a fallback role,
 * which axe reports as disallowing the value attributes.
 */
export function Meter({
  value,
  minValue = 0,
  maxValue = 100,
  label,
  valueLabel,
  showValue = false,
  warnAt = 0.8,
  errorAt = 1,
  className,
  ...props
}: MeterProps) {
  const { locale } = useLocale();
  const labelId = useId();
  const range = maxValue - minValue;
  const share = range > 0 ? (value - minValue) / range : 0;
  const clamped = Math.min(1, Math.max(0, share));
  const text = valueLabel ?? new Intl.NumberFormat(locale, { style: "percent" }).format(clamped);
  const tone = meterTone(share, warnAt, errorAt);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a native <meter> cannot hold the styled track.
    <div
      {...props}
      role="meter"
      aria-valuenow={Math.min(maxValue, Math.max(minValue, value))}
      aria-valuemin={minValue}
      aria-valuemax={maxValue}
      aria-valuetext={text}
      aria-labelledby={label ? labelId : props["aria-labelledby"]}
      className={cn("flex flex-col gap-1", className)}
    >
      {(label || showValue) && (
        <div className="cell-width flex justify-between gap-2 text-xs">
          {label && (
            <span id={labelId} className="font-medium text-fg">
              {label}
            </span>
          )}
          {showValue && <span className="ms-auto font-mono text-fg-muted">{text}</span>}
        </div>
      )}
      <div className={cn("h-2", TRACK)} data-tone={tone}>
        <div
          className={cn("h-full", fills[tone], cellFillClass(clamped))}
          style={cellFillStyle(clamped)}
        />
      </div>
    </div>
  );
}
