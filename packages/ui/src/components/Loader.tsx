import { cn, type GuideProps } from "../cn.ts";

export interface LoaderProps extends GuideProps {
  /** `lg` (44 px, the default: viewers) or `sm` (22 px: smaller places). */
  size?: "sm" | "lg";
  className?: string;
}

/**
 * Where the square's edge sits, in pixels of its own box (the viewBox is the box, one unit a pixel),
 * so its thin edge and the line running over it fall on whole pixels at both sizes: the edge is
 * 1 px, centred on a half pixel, and the line 3 px, centred on the same one.
 */
const SQUARES = {
  lg: { box: 44, inset: 2.5, class: "size-11" },
  sm: { box: 22, inset: 1.5, class: "size-5.5" },
} as const;

/**
 * Work in progress with no end to show: a thin square whose edge a line runs round, once in
 * 1.5 s. It is the accent because it is the work that is current (DESIGN.md). With reduced motion
 * nothing runs: the line stands part way round and the square gently pulses.
 */
export function Loader({ size = "lg", className, ...props }: LoaderProps) {
  const { box, inset, class: sized } = SQUARES[size];
  const side = box - 2 * inset;
  return (
    <svg
      viewBox={`0 0 ${box} ${box}`}
      aria-hidden
      className={cn("shrink-0 fill-none motion-reduce:animate-pulse", sized, className)}
      data-part="loader"
      {...props}
    >
      <rect
        x={inset}
        y={inset}
        width={side}
        height={side}
        className="stroke-ink-400"
        strokeWidth={1}
      />
      <rect
        x={inset}
        y={inset}
        width={side}
        height={side}
        pathLength={100}
        strokeDasharray="25 75"
        strokeWidth={3}
        className="animate-trace stroke-signal-600 motion-reduce:animate-none"
      />
    </svg>
  );
}
