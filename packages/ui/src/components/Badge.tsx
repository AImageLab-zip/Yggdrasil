import type { HTMLAttributes } from "react";
import { cn, type GuideProps } from "../cn.ts";

export type BadgeTone = "neutral" | "signal" | "ok" | "warn" | "error" | "info" | "model";

/**
 * The tinted tones mix their colour into the surface rather than over whatever lies behind: a
 * translucent tint on a hovered or striped row darkened the badge below 4.5:1 for its text.
 */
const tones: Record<BadgeTone, string> = {
  neutral: "border-line bg-subtle text-fg-muted",
  signal: "border-signal-200 bg-signal-50 text-signal-700",
  ok: "border-ok/40 bg-[color-mix(in_oklab,var(--color-ok)_10%,var(--color-surface))] text-ok-fg",
  warn: "border-warn/40 bg-[color-mix(in_oklab,var(--color-warn)_10%,var(--color-surface))] text-warn-fg",
  error:
    "border-error/40 bg-[color-mix(in_oklab,var(--color-error)_10%,var(--color-surface))] text-error-fg",
  info: "border-info/40 bg-[color-mix(in_oklab,var(--color-info)_10%,var(--color-surface))] text-info-fg",
  model:
    "border-model/40 bg-[color-mix(in_oklab,var(--color-model)_10%,var(--color-surface))] text-model-fg",
};

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement>, GuideProps {
  tone?: BadgeTone;
}

export function Badge({ tone = "neutral", className, ...props }: BadgeProps) {
  return (
    <span
      {...props}
      className={cn(
        "inline-flex h-5 items-center gap-1.5 rounded-control border px-1.5 text-xs font-medium whitespace-nowrap [&_svg]:size-3",
        // The status cell: one filled square in the tone's colour, unless an icon leads already.
        tone !== "neutral" &&
          "[&:not(:has(svg))]:before:size-1.5 [&:not(:has(svg))]:before:shrink-0 [&:not(:has(svg))]:before:bg-current",
        tones[tone],
        className,
      )}
    />
  );
}

export interface CountProps extends HTMLAttributes<HTMLSpanElement>, GuideProps {
  /** Outlined instead of filled: a count that asks for nothing yet (seen, waiting). */
  quiet?: boolean;
  /** 16 px instead of 20 px: over the corner of an icon. */
  small?: boolean;
}

/**
 * A count beside a name (what needs you, unread requests, open feedback, active filters): a square
 * ink cell, never an accent pill. `quiet` outlines it, so filled and outlined differ without colour.
 */
export function Count({ quiet = false, small = false, className, ...props }: CountProps) {
  return (
    <span
      {...props}
      className={cn(
        "inline-flex shrink-0 items-center justify-center border text-xs font-medium tabular-nums",
        small ? "h-4 min-w-4 px-0.5" : "h-5 min-w-5 px-1",
        quiet ? "border-line-strong bg-surface text-fg" : "border-fg bg-fg text-surface",
        className,
      )}
    />
  );
}
