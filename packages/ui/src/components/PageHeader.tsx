import type { HTMLAttributes, ReactNode } from "react";
import { cn, type GuideProps } from "../cn.ts";

export interface PageHeaderProps
  extends Omit<HTMLAttributes<HTMLElement>, "title" | "children">,
    GuideProps {
  /** The page's name, its `h1`. */
  title: ReactNode;
  /** Beside the title: a status badge or two. */
  status?: ReactNode;
  /** One line under the title. Longer explanations belong to the page's guide. */
  subtitle?: ReactNode;
  /** At the end: the page's actions, at most one of them primary. */
  actions?: ReactNode;
  /** Above the title: the link back to the list a detail page belongs to. */
  back?: ReactNode;
  /** Before the title, from `lg`: a picture (a project's banner). */
  media?: ReactNode;
  /**
   * A slim bar over a full-height tool (guided project creation): the title at the title size,
   * one row with the actions.
   */
  compact?: boolean;
}

/**
 * The top of every page: the title with its status, one line under it, and the page's actions
 * at the end. The same size, spacing and order everywhere; the actions wrap below on a phone.
 */
export function PageHeader({
  title,
  status,
  subtitle,
  actions,
  back,
  media,
  compact = false,
  className,
  ...props
}: PageHeaderProps) {
  return (
    <header
      {...props}
      className={cn("flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2", className)}
    >
      {media && <div className="shrink-0 max-lg:hidden">{media}</div>}
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
        {back}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {/* The title wraps: on a detail page it names what the actions act on. */}
          <h1
            className={cn("min-w-0 font-semibold break-words", compact ? "text-base" : "text-2xl")}
          >
            {title}
          </h1>
          {status}
        </div>
        {subtitle && <div className="min-w-0 text-sm text-fg-muted">{subtitle}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
