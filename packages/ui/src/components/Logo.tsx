import type { SVGProps } from "react";
import { cn, type GuideProps } from "../cn.ts";

export interface LogoProps extends Omit<SVGProps<SVGSVGElement>, "children">, GuideProps {
  /** Rendered height in px; the eye is about 1.8 times as wide as it is high. */
  size?: number;
  /** Accessible name. Without one, the mark is decorative. */
  title?: string;
}

const VIEW_W = 124;
const VIEW_H = 66;

/** The path of `docs/brand/logo.svg`; `docs/brand/mark.py` writes both. */
const MARK =
  "M62 1.75C50.62 1.75 41.83 6.45 33.74 12.23C25.64 18.01 18.03 24.87 8.43 30.15L3.26 33L8.43 35.85C18.03 41.13 25.64 47.99 33.74 53.77C41.83 59.55 50.62 64.25 62 64.25C73.38 64.25 82.17 59.55 90.26 53.77C98.36 47.99 105.97 41.13 115.57 35.85L120.74 33L115.57 30.15C105.97 24.87 98.36 18.01 90.26 12.23C82.17 6.45 73.38 1.75 62 1.75ZM62 8.25C71.62 8.25 78.83 12.05 86.49 17.52C92.93 22.13 99.64 27.87 107.78 33C99.64 38.13 92.93 43.87 86.49 48.48C78.83 53.95 71.62 57.75 62 57.75C52.38 57.75 45.17 53.95 37.51 48.48C31.07 43.87 24.36 38.13 16.22 33C24.36 27.87 31.07 22.13 37.51 17.52C45.17 12.05 52.38 8.25 62 8.25ZM62 9.7C49.16 9.7 38.7 20.16 38.7 33C38.7 45.84 49.16 56.3 62 56.3C74.84 56.3 85.3 45.84 85.3 33C85.3 20.16 74.84 9.7 62 9.7ZM62 14.3C63.73 14.3 65.4 14.53 66.98 14.97C64.26 20.36 62.82 25.99 62.36 32.83A2.2 2.2 0 0 0 62 32.8A2.2 2.2 0 0 0 61.64 32.83C61.18 25.99 59.74 20.36 57.02 14.97C58.6 14.53 60.27 14.3 62 14.3ZM52.93 16.63C54.89 20.41 56.13 24.2 56.79 28.66C56.65 28.56 56.5 28.47 56.35 28.38C53.51 26.63 49.8 25.66 45.04 25.09C46.71 21.5 49.48 18.54 52.93 16.63ZM71.07 16.63C74.52 18.54 77.29 21.5 78.96 25.09C74.2 25.66 70.49 26.63 67.65 28.38C67.5 28.47 67.35 28.56 67.21 28.66C67.87 24.2 69.11 20.41 71.07 16.63ZM43.65 29.37C48.52 29.91 51.98 30.86 54.05 32.12C56.37 33.55 57.2 35.07 57.2 38C57.2 40.46 56.53 41.6 54.96 42.84C53.59 43.93 51.37 44.91 48.51 45.97C45.28 42.61 43.3 38.05 43.3 33C43.3 31.76 43.42 30.54 43.65 29.37ZM80.35 29.37C80.58 30.54 80.7 31.76 80.7 33C80.7 38.05 78.72 42.61 75.49 45.97C72.63 44.91 70.41 43.93 69.04 42.84C67.47 41.6 66.8 40.46 66.8 38C66.8 35.07 67.63 33.55 69.95 32.12C72.02 30.86 75.48 29.91 80.35 29.37ZM59.8 44.03L59.8 51.57C57.17 51.27 54.71 50.42 52.53 49.14C54.48 48.34 56.21 47.46 57.69 46.29C58.5 45.65 59.21 44.89 59.8 44.03ZM64.2 44.03C64.79 44.89 65.5 45.65 66.31 46.29C67.79 47.46 69.52 48.34 71.47 49.14C69.29 50.42 66.83 51.27 64.2 51.57L64.2 44.03Z";

/**
 * The Yggdrasil mark: an eye whose iris holds the world tree, in the accent green (`signal-600`).
 * One drawing at every size, the same as the landing site's and the favicon.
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
      <path fill="currentColor" fillRule="evenodd" d={MARK} />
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
