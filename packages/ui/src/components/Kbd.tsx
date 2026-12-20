import type { HTMLAttributes } from "react";
import { cn, type GuideProps } from "../cn.ts";

export interface KbdProps extends HTMLAttributes<HTMLElement>, GuideProps {}

/** A key or shortcut, as in a tooltip or the `?` cheat sheet. */
export function Kbd({ className, ...props }: KbdProps) {
  return (
    <kbd
      {...props}
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-control border border-line-strong bg-subtle px-1 font-mono text-xs text-fg",
        className,
      )}
    />
  );
}
