import { Check } from "lucide-react";
import { type ReactNode, useId } from "react";
import {
  Header,
  Popover,
  type PopoverProps,
  Menu as RACMenu,
  MenuItem as RACMenuItem,
  type MenuItemProps as RACMenuItemProps,
  type MenuProps as RACMenuProps,
  MenuSection as RACMenuSection,
  type MenuSectionProps as RACMenuSectionProps,
  Separator,
} from "react-aria-components";
import { cn, type GuideProps, withClassName } from "../cn.ts";
import { overlayClasses } from "./fields.ts";

export { MenuTrigger } from "react-aria-components";

export interface MenuProps<T> extends RACMenuProps<T>, GuideProps {
  placement?: PopoverProps["placement"];
  /**
   * A menu opened without a `MenuTrigger` (a context menu): the element it is anchored to, and
   * whether it is open.
   */
  anchor?: Pick<PopoverProps, "triggerRef" | "isOpen" | "onOpenChange">;
}

/**
 * A menu in its popover. Put it in a `MenuTrigger` after the trigger button, or give it an
 * `anchor` to open it from code (a right-click).
 */
export function Menu<T extends object>({ placement, anchor, className, ...props }: MenuProps<T>) {
  return (
    // The popover's max-height fits the viewport; a longer menu scrolls inside it instead of
    // spilling over its trigger (where releasing the press would pick an item).
    <Popover
      {...anchor}
      placement={placement}
      className={cn(overlayClasses, "min-w-40 overflow-y-auto p-1")}
    >
      <RACMenu {...props} className={withClassName(className, "outline-none")} />
    </Popover>
  );
}

export interface MenuItemProps<T> extends RACMenuItemProps<T>, GuideProps {
  /** Destructive action: shown in the error colour. */
  danger?: boolean;
}

export function MenuItem<T extends object>({
  danger = false,
  className,
  children,
  ...props
}: MenuItemProps<T>) {
  return (
    <RACMenuItem
      {...props}
      textValue={props.textValue ?? (typeof children === "string" ? children : undefined)}
      className={withClassName(
        className,
        cn(
          "flex h-control items-center gap-2 rounded-control px-control-x text-sm outline-none data-focused:bg-subtle data-disabled:opacity-50 [&_svg]:size-4",
          danger ? "text-error-fg" : "text-fg",
        ),
      )}
    >
      {(renderProps) => (
        <>
          {renderProps.selectionMode !== "none" && (
            <Check
              aria-hidden
              className={renderProps.isSelected ? "text-signal-600" : "invisible"}
            />
          )}
          {typeof children === "function" ? children(renderProps) : children}
        </>
      )}
    </RACMenuItem>
  );
}

export interface MenuSectionProps<T> extends Omit<RACMenuSectionProps<T>, "children">, GuideProps {
  /** The section's visible heading, which names it. */
  title: string;
  children: ReactNode;
}

/**
 * A titled group of a menu's items, after a separator. With `selectionMode`, its items show a
 * check when selected (a choice among options, such as the theme).
 */
export function MenuSection<T extends object>({
  title,
  className,
  children,
  ...props
}: MenuSectionProps<T>) {
  const id = useId();
  return (
    <>
      <Separator className="my-1 border-t border-line" />
      <RACMenuSection {...props} aria-labelledby={id} className={className}>
        <Header id={id} className="px-control-x py-1 text-xs font-semibold text-fg-muted">
          {title}
        </Header>
        {children}
      </RACMenuSection>
    </>
  );
}
