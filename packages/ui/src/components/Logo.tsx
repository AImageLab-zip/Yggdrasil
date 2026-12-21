import type { SVGProps } from "react";
import { cn, type GuideProps } from "../cn.ts";

export interface LogoProps extends Omit<SVGProps<SVGSVGElement>, "children">, GuideProps {
  /** Rendered height in px; the eye is about 1.8 times as wide as it is high. */
  size?: number;
  /** Accessible name. Without one, the mark is decorative. */
  title?: string;
}

/** The view box both drawings share, so swapping them never moves the mark. */
const VIEW_W = 124;
const VIEW_H = 66;

/**
 * The small drawing (`docs/brand/logo.svg`): heavy lids and a solid iris with the tree cut out of
 * it, so the eye still reads at 16 px.
 */
const EYE_SMALL =
  "M62 0.5C50.29 0.5 41.19 5.37 33.01 11.21C24.83 17.05 17.28 23.86 7.83 29.06L0.66 33L7.83 36.94C17.28 42.14 24.83 48.95 33.01 54.79C41.19 60.63 50.29 65.5 62 65.5C73.71 65.5 82.81 60.63 90.99 54.79C99.17 48.95 106.72 42.14 116.17 36.94L123.34 33L116.17 29.06C106.72 23.86 99.17 17.05 90.99 11.21C82.81 5.37 73.71 0.5 62 0.5ZM62 9.5C71.29 9.5 78.19 13.13 85.76 18.54C91.7 22.78 97.91 28.1 105.39 33C97.91 37.9 91.7 43.22 85.76 47.46C78.19 52.87 71.29 56.5 62 56.5C52.71 56.5 45.81 52.87 38.24 47.46C32.3 43.22 26.09 37.9 18.61 33C26.09 28.1 32.3 22.78 38.24 18.54C45.81 13.13 52.71 9.5 62 9.5ZM62 24C59.01 26.7 58 31.85 60.96 35L60.54 35L59.74 34.19L59.2 34.73C59.06 30.41 54.71 27.48 50.69 27.69C50.48 31.71 53.41 36.06 57.73 36.2L57.19 36.74L59.72 39.27L59 49L65 49L64.28 39.27L66.81 36.74L66.27 36.2C70.59 36.06 73.52 31.71 73.31 27.69C69.29 27.48 64.94 30.41 64.8 34.73L64.26 34.19L63.46 35L63.04 35C66 31.85 64.99 26.7 62 24ZM40 33A22 22 0 1 0 84 33A22 22 0 1 0 40 33Z";

/**
 * The full drawing (`docs/brand/logo-full.svg`): an iris ring around a branching tree of almond
 * leaves, for 32 px high and up.
 */
const EYE_FULL =
  "M62 2.25C50.76 2.25 42.09 6.88 34.03 12.64C25.97 18.39 18.34 25.28 8.67 30.59L4.29 33L8.67 35.41C18.34 40.72 25.97 47.61 34.03 53.36C42.09 59.12 50.76 63.75 62 63.75C73.24 63.75 81.91 59.12 89.97 53.36C98.03 47.61 105.66 40.72 115.33 35.41L119.71 33L115.33 30.59C105.66 25.28 98.03 18.39 89.97 12.64C81.91 6.88 73.24 2.25 62 2.25ZM62 7.75C71.76 7.75 79.09 11.62 86.78 17.11C93.44 21.87 100.33 27.79 108.74 33C100.33 38.21 93.44 44.13 86.78 48.89C79.09 54.38 71.76 58.25 62 58.25C52.24 58.25 44.91 54.38 37.22 48.89C30.56 44.13 23.67 38.21 15.26 33C23.67 27.79 30.56 21.87 37.22 17.11C44.91 11.62 52.24 7.75 62 7.75ZM62 10.2C49.43 10.2 39.2 20.43 39.2 33C39.2 45.57 49.43 55.8 62 55.8C74.57 55.8 84.8 45.57 84.8 33C84.8 20.43 74.57 10.2 62 10.2ZM62 13.8C72.63 13.8 81.2 22.37 81.2 33C81.2 42.58 74.24 50.49 65.08 51.96L63.69 39.01L66.91 35.17L66.93 35.17L66.94 35.14L67.17 34.86L67.05 34.75L67.05 34.75L71.02 32.82L70.95 32.67C74.03 33.28 77.23 30.92 78.2 28.16C75.43 27.22 71.59 28.29 70.17 31.09L70.1 30.95L67.82 32.06L68.52 29.62L68.37 29.58C70.88 27.69 71.27 23.73 69.87 21.16C67.31 22.6 65.54 26.16 66.68 29.09L66.52 29.05L65.3 33.29L65.18 33.19L64.95 33.46L64.91 33.48L64.92 33.5L63.17 35.58L63.17 33L62.88 33C64.78 30.5 64.06 26.58 62 24.5C59.94 26.58 59.22 30.5 61.12 33L60.83 33L60.83 35.58L59.08 33.5L59.09 33.48L59.05 33.46L58.82 33.19L58.7 33.29L57.48 29.05L57.32 29.09C58.46 26.16 56.69 22.6 54.13 21.16C52.73 23.73 53.12 27.69 55.63 29.58L55.48 29.62L56.18 32.06L53.9 30.95L53.83 31.09C52.41 28.29 48.57 27.22 45.8 28.16C46.77 30.92 49.97 33.28 53.05 32.67L52.98 32.82L56.95 34.75L56.83 34.86L57.06 35.14L57.07 35.17L57.09 35.17L60.31 39.01L58.92 51.96C49.76 50.49 42.8 42.58 42.8 33C42.8 22.37 51.37 13.8 62 13.8Z";

/** From this height up, the full drawing; below it, the small one. */
const FULL_FROM = 32;

/**
 * The Yggdrasil mark: an eye whose iris holds a tree, its leaves drawn as small eyes. Two drawings,
 * chosen by size, in the accent green (`signal-600`). Keep them in sync with `docs/brand/`.
 */
export function Logo({ size = 16, title, className, ...props }: LogoProps) {
  return (
    <svg
      {...props}
      viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
      width={Math.round((size * VIEW_W) / VIEW_H)}
      height={size}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      className={cn("shrink-0 text-signal-600", className)}
    >
      <path fill="currentColor" fillRule="evenodd" d={size >= FULL_FROM ? EYE_FULL : EYE_SMALL} />
    </svg>
  );
}

export type LockupSize = "sm" | "md" | "lg";

const lockupSizes: Record<LockupSize, { mark: number; name: string; by: string }> = {
  sm: { mark: 14, name: "text-sm", by: "text-xs" },
  md: { mark: 18, name: "text-base", by: "text-xs" },
  lg: { mark: 26, name: "text-xl", by: "text-sm" },
};

export interface LockupProps extends GuideProps {
  size?: LockupSize;
  /** "by AImageLab" after the name; off where the same frame credits AImageLab already. */
  byline?: boolean;
  className?: string;
}

/**
 * The endorsed lockup "Yggdrasil by AImageLab" (spec §17). It is a brand mark, so its text is fixed
 * rather than translated.
 */
export function Lockup({ size = "md", byline = true, className, ...props }: LockupProps) {
  const s = lockupSizes[size];
  return (
    <span {...props} className={cn("inline-flex items-center gap-2", className)}>
      <Logo size={s.mark} />
      <span className="inline-flex items-baseline gap-1.5">
        <span className={cn("font-semibold tracking-tight text-fg", s.name)}>Yggdrasil</span>
        {byline && <span className={cn("text-fg-muted", s.by)}>by AImageLab</span>}
      </span>
    </span>
  );
}
