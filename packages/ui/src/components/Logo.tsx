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
  "M62 2C50.69 2 41.96 6.67 33.88 12.43C25.81 18.2 18.19 25.07 8.55 30.37L3.78 33L8.55 35.63C18.19 40.93 25.81 47.8 33.88 53.57C41.96 59.33 50.69 64 62 64C73.31 64 82.04 59.33 90.12 53.57C98.19 47.8 105.81 40.93 115.45 35.63L120.22 33L115.45 30.37C105.81 25.07 98.19 18.2 90.12 12.43C82.04 6.67 73.31 2 62 2ZM62 8C71.69 8 78.96 11.83 86.63 17.32C93.18 22 99.99 27.83 108.26 33C99.99 38.17 93.18 44 86.63 48.68C78.96 54.17 71.69 58 62 58C52.31 58 45.04 54.17 37.37 48.68C30.82 44 24.01 38.17 15.74 33C24.01 27.83 30.82 22 37.37 17.32C45.04 11.83 52.31 8 62 8ZM39 33A23 23 0 1 0 85 33A23 23 0 1 0 39 33ZM58.09 47.47C55.87 48.28 55.22 49.67 54.31 50.14C54.02 50.28 53.64 50.28 53.41 50.05C52.91 49.58 53.47 48.74 53.68 48.26C52.62 48.26 51.51 48.42 50.47 48.6C49.79 48.72 49.07 49.03 48.37 49.01C48.09 49.01 47.75 48.92 47.6 48.63C46.81 47.04 51.78 46.61 52.59 46.48C53.48 46.36 54.42 46.21 55.28 45.86C56.46 45.35 57.52 44.19 57.91 42.97C58.06 42.52 58.09 42.05 58.13 41.59C58.22 40.05 58.38 35.03 57.91 33.75C57.52 32.66 56.59 31.66 55.58 31.06C54.92 30.67 54.11 30.42 53.36 30.24C51.74 29.88 46.76 29.59 45.65 28.75C45.29 28.46 45.22 27.91 45.49 27.51C45.61 27.32 45.85 27.21 46.08 27.17C47.19 27.05 49.7 28.19 51.1 27.93C50.54 26.6 47.78 23.34 47.53 22.13C47.44 21.65 47.84 21.18 48.34 21.22C49.25 21.29 52.1 26.31 54.09 27.8C54.76 28.28 55.55 28.59 56.28 28.95C56.87 29.23 57.54 29.67 58.18 29.74C58.25 28.84 57.91 27.42 57.54 26.6C56.71 24.86 52.43 18.44 52.14 17.42C52.07 17.17 52.12 16.83 52.3 16.65C53.25 15.72 55.17 19.12 55.64 19.71C56.14 18.96 57.75 15.43 57.98 15.21C58.22 15.02 58.52 15 58.79 15.09C58.99 15.14 59.2 15.27 59.31 15.47C59.33 15.48 59.35 15.52 59.35 15.55C59.67 16.52 57.09 20.56 57.16 21.65C57.16 21.76 57.21 21.87 57.25 21.96C57.89 23.78 59.35 25.27 59.83 27.19C60.73 30.72 60.4 40.73 60.37 44.87C60.35 45.86 60.46 48.65 60.12 49.44C59.92 49.87 59.47 50.21 58.99 50.16C58.72 50.14 58.49 50 58.34 49.76C57.97 49.08 58.31 48.17 58.09 47.47ZM65.91 47.47C68.13 48.28 68.78 49.67 69.69 50.14C69.98 50.28 70.36 50.28 70.59 50.05C71.09 49.58 70.53 48.74 70.32 48.26C71.38 48.26 72.49 48.42 73.53 48.6C74.21 48.72 74.93 49.03 75.63 49.01C75.91 49.01 76.25 48.92 76.4 48.63C77.19 47.04 72.22 46.61 71.41 46.48C70.52 46.36 69.58 46.21 68.72 45.86C67.54 45.35 66.48 44.19 66.09 42.97C65.94 42.52 65.91 42.05 65.87 41.59C65.78 40.05 65.62 35.03 66.09 33.75C66.48 32.66 67.41 31.66 68.42 31.06C69.08 30.67 69.89 30.42 70.64 30.24C72.26 29.88 77.24 29.59 78.35 28.75C78.71 28.46 78.78 27.91 78.51 27.51C78.39 27.32 78.15 27.21 77.92 27.17C76.81 27.05 74.3 28.19 72.9 27.93C73.46 26.6 76.22 23.34 76.47 22.13C76.56 21.65 76.16 21.18 75.66 21.22C74.75 21.29 71.9 26.31 69.91 27.8C69.24 28.28 68.45 28.59 67.72 28.95C67.13 29.23 66.46 29.67 65.82 29.74C65.75 28.84 66.09 27.42 66.46 26.6C67.29 24.86 71.57 18.44 71.86 17.42C71.93 17.17 71.88 16.83 71.7 16.65C70.75 15.72 68.83 19.12 68.36 19.71C67.86 18.96 66.25 15.43 66.02 15.21C65.78 15.02 65.48 15 65.21 15.09C65.01 15.14 64.8 15.27 64.69 15.47C64.67 15.48 64.65 15.52 64.65 15.55C64.33 16.52 66.91 20.56 66.84 21.65C66.84 21.76 66.79 21.87 66.75 21.96C66.11 23.78 64.65 25.27 64.17 27.19C63.27 30.72 63.6 40.73 63.63 44.87C63.65 45.86 63.54 48.65 63.88 49.44C64.08 49.87 64.53 50.21 65.01 50.16C65.28 50.14 65.51 50 65.66 49.76C66.03 49.08 65.69 48.17 65.91 47.47Z";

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
