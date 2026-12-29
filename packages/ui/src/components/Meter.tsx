import { type HTMLAttributes, useId } from "react";
import { useLocale } from "react-aria-components";
import { cn, type GuideProps } from "../cn.ts";
import { Strip, wholePieces } from "./Strip.tsx";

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
  /**
   * The word for the warning level ("Nearly full"). With it, a quota meter shows a sign and the
   * word beside the value, and announces it with the value: colour is never the only carrier.
   * This package has no catalog, so the caller words it.
   */
  warnLabel?: string;
  /** The word for the error level ("Full"), shown and announced like `warnLabel`. */
  errorLabel?: string;
}

/** The tone of a meter at `share` (0–1) of its range. */
export function meterTone(share: number, warnAt = 0.8, errorAt = 1): MeterTone {
  if (share >= errorAt) return "error";
  if (share >= warnAt) return "warn";
  return "accent";
}

/** A small sign for a level: a triangle for the warning, a bar in a square for the error. */
function LevelSign({ tone }: { tone: "warn" | "error" }) {
  return (
    <svg viewBox="0 0 12 12" aria-hidden className="size-3 shrink-0">
      {tone === "warn" ? (
        <>
          <path d="M6 1 11.5 11H.5Z" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M6 4.6v3M6 8.6v1.1" stroke="currentColor" strokeWidth="1.4" />
        </>
      ) : (
        <>
          <path d="M1 1h10v10H1z" fill="currentColor" />
          <path d="M3 6h6" stroke="var(--ygg-surface)" strokeWidth="1.8" />
        </>
      )}
    </svg>
  );
}

/**
 * A quantity within a known range, such as storage used against a quota: a flat strip filled to
 * its true share (`Strip`). A meter that can turn to warning or error (the default) measures a
 * quota and is drawn as one strip; one that never does (`warnAt` and `errorAt` above 1) counts
 * things, and when they are whole and few (2 to 6) it is cut into one piece each. A level shows a
 * sign and a word beside the value (`warnLabel`, `errorLabel`) on top of the fill's colour, and
 * the word is announced with the value.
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
  warnLabel,
  errorLabel,
  className,
  ...props
}: MeterProps) {
  const { locale } = useLocale();
  const labelId = useId();
  const range = maxValue - minValue;
  const share = range > 0 ? (value - minValue) / range : 0;
  const clamped = Math.min(1, Math.max(0, share));
  const shown = valueLabel ?? new Intl.NumberFormat(locale, { style: "percent" }).format(clamped);
  const tone = meterTone(share, warnAt, errorAt);
  const quota = Math.min(warnAt, errorAt) <= 1;
  const level = tone === "accent" ? undefined : tone === "warn" ? warnLabel : errorLabel;
  const text = level ? `${shown}, ${level}` : shown;
  const valueEl = showValue && <span className="font-mono text-fg-muted">{shown}</span>;
  const levelEl = level && tone !== "accent" && (
    <span
      className={cn(
        "inline-flex items-center gap-1 font-semibold whitespace-nowrap",
        tone === "warn" ? "text-warn-fg" : "text-error-fg",
        !label && "ms-auto",
      )}
      data-part="level"
    >
      <LevelSign tone={tone} />
      {level}
    </span>
  );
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
      {(label || valueEl || levelEl) && (
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
          {label && (
            <span id={labelId} className="font-medium text-fg">
              {label}
            </span>
          )}
          {label ? (
            (valueEl || levelEl) && (
              <span className="ms-auto flex flex-wrap items-baseline justify-end gap-x-2">
                {valueEl}
                {levelEl}
              </span>
            )
          ) : (
            <>
              {valueEl}
              {levelEl}
            </>
          )}
        </div>
      )}
      <Strip
        share={clamped}
        tone={tone}
        pieces={quota ? undefined : wholePieces(value, minValue, maxValue)}
      />
    </div>
  );
}
