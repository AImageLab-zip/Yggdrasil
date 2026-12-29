import type { ReactNode } from "react";
import { cn } from "../cn.ts";

export interface DrawingProps {
  /** SVG shapes in a 120 by 80 box: label colours for marks, white for what is under them. */
  children: ReactNode;
  className?: string;
}

/**
 * A small picture of how something is done, for a "How it works" card: marks in the label colours
 * on the image well, black in both themes as every image is. Decorative: the card's text says it.
 */
export function Drawing({ children, className }: DrawingProps) {
  return (
    <svg
      viewBox="0 0 120 80"
      aria-hidden
      className={cn("h-20 w-30 shrink-0 bg-ink-950", className)}
      strokeWidth="1.5"
      strokeLinejoin="miter"
    >
      {children}
    </svg>
  );
}

/** A cross-section for marks to lie on: a body with two structures in it. */
export function DrawnSlice() {
  return (
    <g>
      <ellipse cx="60" cy="40" rx="52" ry="34" className="fill-white/15" />
      <path
        d="M22 34c4-14 24-18 36-12 8 4 6 14-2 20-8 7-14 14-24 11-8-2-12-10-10-19z"
        className="fill-white/20"
      />
      <ellipse cx="88" cy="44" rx="13" ry="16" className="fill-white/20" />
    </g>
  );
}
