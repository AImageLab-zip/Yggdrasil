import type { CSSProperties } from "react";
import { cn } from "../cn.ts";

export type StripTone = "accent" | "warn" | "error";

/** The most whole things a range can hold and still be drawn as one piece each. */
export const MAX_PIECES = 6;

/** The pieces of a range of whole things: how many there are, and how many are filled. */
export interface StripPieces {
  readonly count: number;
  readonly filled: number;
}

/**
 * Whether a range is a few whole things (2 to 6: three photos, four readers) and so is drawn as one
 * piece each; `undefined` for anything else (a percentage, bytes, a count that is not whole).
 */
export function wholePieces(
  value: number,
  minValue: number,
  maxValue: number,
): StripPieces | undefined {
  if (minValue !== 0 || !Number.isInteger(maxValue) || !Number.isInteger(value)) return undefined;
  if (maxValue < 2 || maxValue > MAX_PIECES) return undefined;
  return { count: maxValue, filled: Math.min(maxValue, Math.max(0, value)) };
}

const TONES: Record<StripTone, string | undefined> = {
  accent: undefined,
  warn: "[--strip-tone:var(--ygg-warn)]",
  error: "[--strip-tone:var(--ygg-error)]",
};

export interface StripProps {
  /** The part of the range reached, 0 to 1. Ignored with `pieces` or `indeterminate`. */
  share?: number;
  tone?: StripTone;
  /** A few whole things: one piece each, the filled ones solid. */
  pieces?: StripPieces;
  /** No known end: a piece of the strip moves along it (striped and still, with reduced motion). */
  indeterminate?: boolean;
  /** The fill follows a changing value over 200 ms (a load's bytes); otherwise it snaps. */
  smooth?: boolean;
  className?: string;
}

/**
 * The track and fill of every progress bar and meter: a flat 6 px strip as wide as its place, no
 * outline, no cells. Its length is exact: the true share, at least 2 px when above 0, nothing at 0,
 * and never looks full before it is (2 px of track stay below 100 %). Decorative: the parent carries
 * the role, the label and the value in words.
 */
export function Strip({
  share = 0,
  tone = "accent",
  pieces,
  indeterminate = false,
  smooth = false,
  className,
}: StripProps) {
  const toneClass = TONES[tone];
  if (pieces) {
    return (
      <div
        className={cn("strip-pieces", className)}
        data-part="strip"
        data-tone={tone}
        data-pieces={pieces.count}
      >
        {Array.from({ length: pieces.count }, (_, index) => (
          <div key={index} className="strip">
            {index < pieces.filled && (
              <div className={cn("strip-fill strip-share", toneClass)} data-full />
            )}
          </div>
        ))}
      </div>
    );
  }
  const clamped = Math.min(1, Math.max(0, share));
  return (
    <div className={cn("strip", className)} data-part="strip" data-tone={tone}>
      {indeterminate ? (
        <div className={cn("strip-fill strip-run", toneClass)} data-part="run" />
      ) : (
        clamped > 0 && (
          <div
            className={cn(
              "strip-fill strip-share",
              smooth && "transition-[width] duration-200 motion-reduce:transition-none",
              toneClass,
            )}
            style={{ "--share": clamped } as CSSProperties}
            data-full={clamped >= 1 ? "" : undefined}
          />
        )
      )}
    </div>
  );
}
