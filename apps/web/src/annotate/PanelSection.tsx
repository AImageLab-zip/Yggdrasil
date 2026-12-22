/**
 * The task panel's building blocks in annotation mode (spec §12), so every task reads alike: a
 * section is a heading in small capitals with its actions at the end, then rows of 34 px; a field
 * row is a label in a fixed column and its control, on one line. What a task needs at every
 * stroke (its labels, the armed tool's settings) is a plain section; the rest is a section that
 * opens in place from its heading and remembers its state (`disclosure`).
 */
import { cn, selectedCellClasses } from "@yggdrasil/ui";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { ToggleButton, ToggleButtonGroup } from "react-aria-components";
import { setSectionOpen, useSectionOpen } from "./sectionsOpen.ts";

/** A section that opens in place from its heading. */
export interface SectionDisclosure {
  /** What names its state on this device: the same for the same section of every task. */
  readonly id: string;
  /** Open until the reader says otherwise. */
  readonly defaultOpen?: boolean;
  /**
   * Something in it needs the reader now (a proposal to look at): it opens itself, and stays
   * as the reader leaves it for as long as the task is on screen.
   */
  readonly attention?: boolean;
  /** What a closed section still says at its heading's end (a count, a value). */
  readonly summary?: ReactNode;
}

export function PanelSection({
  title,
  icon: Icon,
  actions,
  children,
  className,
  disclosure,
  "data-guide": guide,
}: {
  title: ReactNode;
  icon?: LucideIcon | undefined;
  /** Icon buttons at the heading's end. */
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** The section is secondary: closed to one row, it opens in place. */
  disclosure?: SectionDisclosure | undefined;
  "data-guide"?: string;
}) {
  const id = useId();
  const bodyId = useId();
  const kept = useSectionOpen(disclosure?.id);
  const attention = disclosure?.attention === true;
  // Once it opened itself, its state is this task's (not the device's choice for every task): it
  // does not fold under the reader when the proposal is dealt with, nor open again once closed.
  const [own, setOwn] = useState<boolean | null>(null);
  useEffect(() => {
    if (attention) setOwn((before) => before ?? true);
  }, [attention]);
  const open = !disclosure || (own ?? (attention || (kept ?? disclosure.defaultOpen ?? false)));
  const heading = (
    <>
      {Icon && <Icon aria-hidden className="size-3.5 shrink-0" />}
      <span className="wrap-break-word">{title}</span>
    </>
  );
  return (
    <section
      aria-labelledby={id}
      className={cn("flex flex-col border-b border-line", open && "pb-2", open && className)}
      data-guide={guide}
      data-open={disclosure ? open : undefined}
    >
      <div
        className={cn(
          "flex min-h-8.5 shrink-0 items-center gap-1.5 pe-1.5",
          disclosure ? "ps-1" : "ps-3",
        )}
      >
        <h3
          id={id}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-semibold tracking-wider text-fg-muted uppercase"
        >
          {disclosure ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={bodyId}
              onClick={() => {
                if (own !== null || attention) setOwn(!open);
                else setSectionOpen(disclosure.id, !open);
              }}
              className="flex min-h-8.5 min-w-0 flex-1 items-center gap-1.5 rounded-control px-1 text-start tracking-wider uppercase outline-none hover:text-fg focus-visible:focus-ring"
              data-guide="section-toggle"
            >
              <ChevronRight
                aria-hidden
                className={cn("size-3.5 shrink-0", open ? "rotate-90" : "rtl:rotate-180")}
              />
              {heading}
              {!open && disclosure.summary !== undefined && (
                // Ends where the rows' values do, 12 px from the panel's edge.
                <span className="ms-auto shrink-0 ps-2 pe-0.5 font-mono font-normal tracking-normal normal-case tabular-nums">
                  {disclosure.summary}
                </span>
              )}
            </button>
          ) : (
            heading
          )}
        </h3>
        {open && actions && <div className="flex shrink-0 items-center gap-0.5">{actions}</div>}
      </div>
      {disclosure ? (
        // Closed, its content stays in the page (hidden): what it holds goes on, and it opens
        // with no wait.
        <div id={bodyId} hidden={!open} className="flex flex-col">
          {children}
        </div>
      ) : (
        children
      )}
    </section>
  );
}

/** A setting on one line: its name in the label column, then its control. */
export function FieldRow({
  label,
  children,
  className,
  "data-guide": guide,
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
  "data-guide"?: string;
}) {
  return (
    <div
      className={cn("flex min-h-8.5 min-w-0 items-center gap-2.5 px-3 text-dense", className)}
      data-guide={guide}
    >
      <span className="w-18 shrink-0 wrap-break-word text-fg-muted">{label}</span>
      {children}
    </div>
  );
}

/** A short line of status or help under a section's rows, never wrapping (its whole text as a title). */
export function PanelNote({
  children,
  tone = "muted",
  role,
  "data-guide": guide,
}: {
  children: string;
  tone?: "muted" | "warn" | "error" | "info";
  role?: "status" | "alert";
  "data-guide"?: string;
}) {
  return (
    <p
      role={role}
      title={children}
      className={cn(
        "wrap-break-word px-3 py-1 text-xs",
        tone === "muted" && "text-fg-muted",
        tone === "warn" && "text-warn-fg",
        tone === "error" && "text-error-fg",
        tone === "info" && "text-info-fg",
      )}
      data-guide={guide}
    >
      {children}
    </p>
  );
}

/** The classes of a small segmented choice (`Segmented`), for groups built elsewhere. */
export const SEGMENTED_CLASSES =
  "flex shrink-0 gap-0.5 border border-line-strong/50 bg-ink-950/50 p-0.5";
export const SEGMENT_CLASSES = `inline-flex h-5.5 items-center gap-1 border border-transparent px-2 text-xs whitespace-nowrap text-fg-muted outline-none data-disabled:opacity-50 data-focus-visible:focus-ring data-hovered:text-fg [&_svg]:size-3.5 ${selectedCellClasses}`;

/** A small segmented choice of a few words (a tool's mode, a list's scope). */
export function Segmented<K extends string>({
  label,
  options,
  value,
  onChange,
  isDisabled,
  className,
  "data-guide": guide,
}: {
  /** Names the choice for assistive technology. */
  label: string;
  options: readonly {
    readonly id: K;
    readonly label: ReactNode;
    readonly textValue?: string;
    readonly "data-guide"?: string;
  }[];
  value: K;
  onChange: (value: K) => void;
  isDisabled?: boolean;
  className?: string;
  "data-guide"?: string;
}) {
  return (
    <ToggleButtonGroup
      aria-label={label}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={[value]}
      isDisabled={isDisabled}
      onSelectionChange={(keys) => {
        const [key] = [...keys];
        const option = options.find(({ id }) => id === key);
        if (option) onChange(option.id);
      }}
      className={cn(SEGMENTED_CLASSES, className)}
      data-guide={guide}
    >
      {options.map((option) => (
        <ToggleButton
          key={option.id}
          id={option.id}
          className={SEGMENT_CLASSES}
          data-guide={option["data-guide"]}
        >
          {option.label}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}
