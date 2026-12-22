import type { SVGProps } from "react";
import { cn, type GuideProps } from "../cn.ts";

export interface LogoProps extends Omit<SVGProps<SVGSVGElement>, "children">, GuideProps {
  /** Rendered width and height in px; below about 20 the branches blur. */
  size?: number;
  /** Accessible name. Without one, the mark is decorative. */
  title?: string;
}

const VIEW = 64;

/** The path of `docs/brand/logo.svg`; `docs/brand/mark.py` writes both. */
const MARK =
  "M25 58.56C21.02 60 19.87 62.51 18.23 63.34C17.72 63.6 17.04 63.6 16.63 63.18C15.73 62.34 16.72 60.84 17.11 59.97C15.21 59.97 13.23 60.26 11.36 60.58C10.14 60.8 8.86 61.35 7.61 61.32C7.1 61.32 6.49 61.16 6.23 60.64C4.82 57.79 13.71 57.02 15.15 56.79C16.76 56.57 18.42 56.31 19.96 55.67C22.08 54.77 23.98 52.68 24.68 50.5C24.94 49.7 25 48.87 25.07 48.03C25.23 45.27 25.52 36.28 24.68 34.01C23.98 32.05 22.31 30.25 20.51 29.19C19.32 28.49 17.88 28.04 16.53 27.72C13.64 27.07 4.72 26.56 2.73 25.05C2.09 24.54 1.96 23.54 2.44 22.84C2.67 22.48 3.08 22.29 3.5 22.23C5.49 22 9.98 24.06 12.49 23.58C11.49 21.2 6.55 15.36 6.1 13.21C5.94 12.34 6.65 11.51 7.54 11.57C9.18 11.7 14.28 20.69 17.85 23.35C19.03 24.22 20.45 24.76 21.76 25.4C22.82 25.92 24.01 26.69 25.16 26.82C25.29 25.21 24.68 22.68 24.01 21.2C22.53 18.09 14.86 6.6 14.35 4.77C14.22 4.32 14.32 3.71 14.64 3.39C16.34 1.72 19.77 7.82 20.61 8.88C21.51 7.53 24.39 1.21 24.81 0.82C25.23 0.47 25.77 0.44 26.26 0.6C26.61 0.69 26.99 0.92 27.19 1.27C27.22 1.3 27.25 1.37 27.25 1.43C27.83 3.16 23.21 10.38 23.33 12.34C23.33 12.54 23.43 12.73 23.5 12.89C24.65 16.16 27.25 18.83 28.12 22.26C29.72 28.58 29.14 46.49 29.08 53.9C29.05 55.67 29.24 60.68 28.63 62.09C28.28 62.86 27.47 63.47 26.61 63.37C26.13 63.34 25.71 63.08 25.45 62.67C24.78 61.45 25.39 59.81 25 58.56ZM39 58.56C42.98 60 44.13 62.51 45.77 63.34C46.28 63.6 46.96 63.6 47.37 63.18C48.27 62.34 47.28 60.84 46.89 59.97C48.79 59.97 50.77 60.26 52.64 60.58C53.86 60.8 55.14 61.35 56.39 61.32C56.9 61.32 57.51 61.16 57.77 60.64C59.18 57.79 50.29 57.02 48.85 56.79C47.24 56.57 45.58 56.31 44.04 55.67C41.92 54.77 40.02 52.68 39.32 50.5C39.06 49.7 39 48.87 38.93 48.03C38.77 45.27 38.48 36.28 39.32 34.01C40.02 32.05 41.69 30.25 43.49 29.19C44.68 28.49 46.12 28.04 47.47 27.72C50.36 27.07 59.28 26.56 61.27 25.05C61.91 24.54 62.04 23.54 61.56 22.84C61.33 22.48 60.92 22.29 60.5 22.23C58.51 22 54.02 24.06 51.51 23.58C52.51 21.2 57.45 15.36 57.9 13.21C58.06 12.34 57.35 11.51 56.46 11.57C54.82 11.7 49.72 20.69 46.15 23.35C44.97 24.22 43.55 24.76 42.24 25.4C41.18 25.92 39.99 26.69 38.84 26.82C38.71 25.21 39.32 22.68 39.99 21.2C41.47 18.09 49.14 6.6 49.65 4.77C49.78 4.32 49.68 3.71 49.36 3.39C47.66 1.72 44.23 7.82 43.39 8.88C42.49 7.53 39.61 1.21 39.19 0.82C38.77 0.47 38.23 0.44 37.74 0.6C37.39 0.69 37.01 0.92 36.81 1.27C36.78 1.3 36.75 1.37 36.75 1.43C36.17 3.16 40.79 10.38 40.67 12.34C40.67 12.54 40.57 12.73 40.5 12.89C39.35 16.16 36.75 18.83 35.88 22.26C34.28 28.58 34.86 46.49 34.92 53.9C34.95 55.67 34.76 60.68 35.37 62.09C35.72 62.86 36.53 63.47 37.39 63.37C37.87 63.34 38.29 63.08 38.55 62.67C39.22 61.45 38.61 59.81 39 58.56Z";

/**
 * The Yggdrasil mark: the world tree, in the accent green (`signal-600`). The same drawing as the
 * landing site's; the favicon's is thicker.
 */
export function Logo({ size = 22, title, className, ...props }: LogoProps) {
  return (
    <svg
      {...props}
      viewBox={`0 0 ${VIEW} ${VIEW}`}
      width={size}
      height={size}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      className={cn("shrink-0 text-signal-600", className)}
    >
      <path fill="currentColor" d={MARK} />
    </svg>
  );
}

export type LockupSize = "sm" | "md" | "lg";

const lockupSizes: Record<LockupSize, { mark: number; name: string; by: string }> = {
  sm: { mark: 20, name: "text-sm", by: "text-xs" },
  md: { mark: 24, name: "text-base", by: "text-xs" },
  lg: { mark: 34, name: "text-xl", by: "text-sm" },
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
