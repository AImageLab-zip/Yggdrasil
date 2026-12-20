import type { LucideIcon } from "lucide-react";
import { Button as RACButton, type ButtonProps as RACButtonProps } from "react-aria-components";
import { cn, type GuideProps, withClassName } from "../cn.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * `primary`: the one main action of a screen. `danger`: only the confirm button of a confirmation
 * dialog; the button that opens it, and every row action, is `secondary` or `ghost`.
 */
export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

const base =
  "inline-flex shrink-0 items-center justify-center gap-1.5 h-control rounded-control border text-sm font-medium whitespace-nowrap select-none outline-none transition-[color,background-color,border-color] data-focus-visible:focus-ring data-disabled:opacity-50 data-disabled:cursor-not-allowed [&_svg]:size-4 [&_svg]:shrink-0";

const variants: Record<ButtonVariant, string> = {
  // Disabled filled buttons turn neutral: at half opacity they still read as a bright button.
  primary:
    "border-fg bg-fg text-surface data-hovered:border-ink-700 data-hovered:bg-ink-700 data-pressed:border-ink-600 data-pressed:bg-ink-600 data-disabled:border-line data-disabled:bg-subtle data-disabled:text-fg-muted data-disabled:opacity-100",
  secondary:
    "border-line-strong bg-surface text-fg data-hovered:border-fg data-hovered:bg-subtle data-pressed:bg-ink-200",
  ghost: "border-transparent bg-transparent text-fg data-hovered:bg-subtle data-pressed:bg-ink-200",
  danger:
    "border-error-fg bg-error-fg text-on-fill data-hovered:brightness-95 data-pressed:brightness-90 data-disabled:border-line data-disabled:bg-subtle data-disabled:text-fg-muted data-disabled:opacity-100",
};

/**
 * A link drawn as a button (a router link, not a React Aria element, so no `data-hovered`): the
 * same hover from CSS, and the focus ring on keyboard focus.
 */
const linkStates: Record<ButtonVariant, string> = {
  primary: "[&:not([data-rac]):hover]:border-ink-700 [&:not([data-rac]):hover]:bg-ink-700",
  secondary: "[&:not([data-rac]):hover]:border-fg [&:not([data-rac]):hover]:bg-subtle",
  ghost: "[&:not([data-rac]):hover]:bg-subtle",
  danger: "[&:not([data-rac]):hover]:brightness-95",
};

/** Classes shared with other button-like controls (Select trigger, Toast close) and links. */
export function buttonClasses(variant: ButtonVariant, square = false): string {
  return cn(
    base,
    variants[variant],
    linkStates[variant],
    "[&:not([data-rac])]:focus-visible:focus-ring",
    square ? "w-control px-0" : "px-control-x",
  );
}

export interface ButtonProps extends RACButtonProps, GuideProps {
  variant?: ButtonVariant;
}

export function Button({ variant = "secondary", className, ...props }: ButtonProps) {
  return <RACButton {...props} className={withClassName(className, buttonClasses(variant))} />;
}

export interface IconButtonProps extends Omit<RACButtonProps, "children">, GuideProps {
  /** Accessible name; also shown in a tooltip on hover and keyboard focus. */
  label: string;
  icon: LucideIcon;
  variant?: ButtonVariant;
  /** Leaves the tooltip out (a label shown next to the button already). */
  noTooltip?: boolean;
}

export function IconButton({
  label,
  icon: Icon,
  variant = "ghost",
  noTooltip = false,
  className,
  ...props
}: IconButtonProps) {
  const button = (
    <RACButton
      {...props}
      aria-label={label}
      className={withClassName(className, buttonClasses(variant, true))}
    >
      <Icon aria-hidden />
    </RACButton>
  );
  return noTooltip ? button : <Tooltip content={label}>{button}</Tooltip>;
}
