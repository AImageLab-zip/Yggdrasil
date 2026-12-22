/**
 * A tool of the workspace's toolbar (spec §12): an icon, with its name and key in a tooltip on
 * hover and keyboard focus, as image software shows its tools. In a tool popover (Layout, Image,
 * Overlays) it is a row: its icon, its name and its key cap. Selected, it takes the accent's looks
 * (`selection.ts` of `@yggdrasil/ui`): a cell with a thin line and its icon in green, or a row with
 * a start bar. A tool that cannot be used on what is on screen is disabled, faded, and keeps its
 * place, so the toolbar looks the same in every project. The key is the shortcut registry's when
 * the button names its shortcut (`shortcut`), so it never says another key than the one that works.
 */
import {
  activeCellClasses,
  activeRowClasses,
  cn,
  Kbd,
  Popover,
  PopoverTrigger,
  selectedRowClasses,
  ToggleButton,
  Tooltip,
} from "@yggdrasil/ui";
import { ChevronRight, type LucideIcon } from "lucide-react";
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useContext,
  useSyncExternalStore,
} from "react";
import { Button as RACButton, type ButtonProps as RACButtonProps } from "react-aria-components";
import { useIntl } from "react-intl";
import { keyLabels } from "./CheatSheet.tsx";
import { ShellContext } from "./context.ts";
import type { Shortcut } from "./shortcuts.ts";

/** How the tools of a place show. */
export interface ToolDisplay {
  /** Rows of icon, name and key cap (a tool popover), else icons. */
  readonly named: boolean;
}

const ICONS: ToolDisplay = { named: false };
const NAMED: ToolDisplay = { named: true };

/** Set by the place the tools render in (`ToolbarGroup`, `ToolPopover`); icons elsewhere. */
export const ToolDisplayContext = createContext<ToolDisplay>(ICONS);

/** The look every tool shares. */
const TOOL_BASE =
  "rounded-control border-transparent bg-transparent text-fg-muted first:rounded-control last:rounded-control ms-0 data-hovered:bg-ink-200 data-hovered:text-fg data-disabled:opacity-35 [&_svg]:size-[1.125rem] [&_svg]:shrink-0";
/**
 * An icon: one square cell. In the toolbar above the image, 36 px with a 20 px icon (40 px for a
 * finger): large enough to hit and read at a glance, in a single row.
 */
const ICON_CLASSES =
  "size-8 px-0 [[data-tool-bar]_&]:size-[max(var(--ygg-control-height),2.25rem)] [[data-tool-bar]_&]:[&_svg]:size-5";
/** A selected row: the tint and the start bar, its name in ink and its icon green. */
const SELECTED_ROW_CLASSES = cn(
  selectedRowClasses,
  "data-selected:border-transparent data-selected:text-fg data-selected:data-hovered:border-transparent data-selected:data-hovered:text-fg data-selected:[&>svg]:text-selected-fg",
);
const ACTIVE_ROW_CLASSES = cn(
  activeRowClasses,
  "text-fg data-hovered:text-fg [&>svg]:text-selected-fg",
);
/** A row: the icon, the name, then the key at the end. */
const ROW_CLASSES =
  "h-auto min-h-8 w-full justify-start gap-1.5 px-1.5 py-1 text-start text-dense font-normal whitespace-normal";

/**
 * A set of tools one chooses among (a `ToggleButtonGroup`): a row in a bar, a column in a tool
 * popover.
 */
export const TOOL_SET_CLASSES =
  "flex gap-0.5 [[data-tool-popover]_&]:flex-col [[data-tool-popover]_&]:gap-px";

/** The keys of a registered shortcut as the platform names them (`Shift+A`), if it is registered. */
export function useShortcutKeys(id: string | undefined): string | undefined {
  const intl = useIntl();
  // Outside a workspace (a page's own toolbar, a test) there is no registry: no keys.
  const shell = useContext(ShellContext);
  const registry = shell?.shortcuts;
  const list = useSyncExternalStore(
    (listener) => registry?.subscribe(listener) ?? (() => {}),
    () => registry?.list() ?? NO_SHORTCUTS,
  );
  if (id === undefined || !registry) return undefined;
  const shortcut = list.find((candidate) => candidate.id === id);
  return shortcut && keyLabels(intl, shortcut.keys, registry.apple).join("+");
}

const NO_SHORTCUTS: readonly Shortcut[] = [];

export interface ToolButtonProps
  extends Omit<ComponentProps<typeof ToggleButton>, "children" | "aria-label"> {
  icon: LucideIcon;
  /** The tool's name: its accessible name, its row's text and its tooltip. */
  label: string;
  /** The key that picks it, shown as a key cap (as `Shift+L`). */
  keys?: string;
  /** The ID of its shortcut in the registry: its keys, read there, win over `keys`. */
  shortcut?: string;
  /** Why it cannot be used now, shown in the tooltip under its name. */
  note?: string;
  /** Where the tooltip opens; by default under the button. */
  placement?: "bottom" | "start" | "end";
}

/** A tool's tooltip: its name and its key, and, when it cannot be used, why. */
export function ToolTip({
  label,
  keys,
  note,
}: {
  label: string;
  keys?: string | undefined;
  note?: string | undefined;
}) {
  return (
    <span className="flex flex-col gap-0.5">
      <span className="flex items-center gap-2 whitespace-nowrap">
        {label}
        {keys && <KeyCaps keys={keys} />}
      </span>
      {note && <span className="opacity-75">{note}</span>}
    </span>
  );
}

/**
 * `Ctrl+Shift+Z` as key caps, in the colour of the text around them; `dense` in a row of a tool
 * popover, where the tool's name needs the room.
 */
export function KeyCaps({
  keys,
  className,
  dense = false,
}: {
  keys: string;
  className?: string;
  dense?: boolean;
}): ReactNode {
  // A `+` key itself stays one cap.
  const caps = keys === "+" ? ["+"] : keys.split("+").filter(Boolean);
  return (
    <span aria-hidden className={cn("flex shrink-0 items-center gap-0.5", className)}>
      {caps.map((cap, index) => (
        <Kbd
          // Caps are positional (`Ctrl`, then `Z`) and never reorder: the index is their key.
          key={index}
          className={cn(
            "h-4 min-w-4 border-b border-current/40 bg-transparent leading-none text-current",
            dense ? "px-0.5 text-xs" : "px-1 text-xs",
          )}
        >
          {cap}
        </Kbd>
      ))}
    </span>
  );
}

/** A row's content: the icon, the name (it wraps) over what it is set to, and the key. */
function Row({
  icon: Icon,
  name,
  value,
  keys,
  opens = false,
}: {
  icon: LucideIcon;
  name: string;
  value?: string | undefined;
  keys?: string | undefined;
  opens?: boolean;
}) {
  return (
    <>
      <Icon aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col leading-4">
        <span className="wrap-break-word">{name}</span>
        {value && <span className="wrap-break-word text-xs">{value}</span>}
      </span>
      {keys && <KeyCaps keys={keys} dense />}
      {opens && <ChevronRight aria-hidden className="size-3.5! opacity-60 rtl:rotate-180" />}
    </>
  );
}

export function ToolButton({
  icon: Icon,
  label,
  keys,
  shortcut,
  note,
  placement,
  className,
  ...props
}: ToolButtonProps) {
  const display = useContext(ToolDisplayContext);
  const registered = useShortcutKeys(shortcut);
  const shown = registered ?? keys;
  return (
    <Tooltip
      content={<ToolTip label={label} keys={shown} note={note} />}
      placement={placement ?? "bottom"}
      delay={300}
      // A row says its name and key already: its tooltip is for what it cannot do now.
      isDisabled={display.named && !note}
    >
      <ToggleButton
        {...props}
        aria-label={label}
        {...(shown && { "aria-keyshortcuts": shown })}
        className={cn(
          TOOL_BASE,
          display.named ? cn(ROW_CLASSES, SELECTED_ROW_CLASSES) : ICON_CLASSES,
          typeof className === "string" ? className : undefined,
        )}
      >
        {display.named ? <Row icon={Icon} name={label} keys={shown} /> : <Icon aria-hidden />}
      </ToggleButton>
    </Tooltip>
  );
}

export interface ToolActionProps extends Omit<RACButtonProps, "children" | "aria-label"> {
  icon: LucideIcon;
  /** What it does: its accessible name and its tooltip. */
  label: string;
  /** What it is set to now (a slab's thickness, a trace's speed), after its name in a row. */
  value?: string;
  /** Its key, shown as a key cap. */
  keys?: string;
  /** The ID of its shortcut in the registry: its keys, read there, win over `keys`. */
  shortcut?: string;
  /** One line under its name in the tooltip: what it does, or why it cannot be used now. */
  note?: string;
  /** Where the tooltip opens; by default under the button. */
  placement?: "bottom" | "start" | "end";
  /** A dot in its corner: something waits there (the page's tour, not taken yet). */
  dot?: boolean;
  /** Something of it is on or open (a slab, its panel): it looks as a selected tool does. */
  active?: boolean;
  /** It opens a popover or a menu: a row says so with a chevron. */
  opens?: boolean;
  "data-guide"?: string;
}

/**
 * An action of the toolbar (undo, reset the view, interpolate): a `ToolButton` that does not stay
 * pressed.
 */
export function ToolAction({
  icon: Icon,
  label,
  value,
  keys,
  shortcut,
  note,
  placement,
  className,
  isDisabled = false,
  onPress,
  dot = false,
  active = false,
  opens = false,
  ...props
}: ToolActionProps) {
  const display = useContext(ToolDisplayContext);
  const registered = useShortcutKeys(shortcut);
  const shown = registered ?? keys;
  const text = value ? `${label}: ${value}` : label;
  // Unavailable, it stays hoverable and focusable (aria-disabled) so its tooltip still names it:
  // a disabled button shows none, and the faded icons (Undo, Redo at rest) could not be told.
  return (
    <Tooltip
      content={<ToolTip label={text} keys={shown} note={note} />}
      placement={placement ?? "bottom"}
      delay={300}
      isDisabled={display.named && !note}
    >
      <RACButton
        {...props}
        {...(isDisabled ? { "aria-disabled": true } : onPress ? { onPress } : {})}
        aria-label={text}
        {...(shown && { "aria-keyshortcuts": shown })}
        className={cn(
          TOOL_BASE,
          display.named ? ROW_CLASSES : ICON_CLASSES,
          "inline-flex shrink-0 items-center border outline-none data-focus-visible:focus-ring data-pressed:bg-ink-300 aria-disabled:opacity-35 aria-disabled:data-hovered:bg-transparent aria-disabled:data-pressed:bg-transparent",
          !display.named && "justify-center",
          active && (display.named ? ACTIVE_ROW_CLASSES : activeCellClasses),
          dot && "relative",
          typeof className === "string" ? className : undefined,
        )}
      >
        {display.named ? (
          <Row icon={Icon} name={label} value={value} keys={shown} opens={opens} />
        ) : (
          <Icon aria-hidden />
        )}
        {dot && (
          <span
            aria-hidden
            className="pointer-events-none absolute top-0.5 end-0.5 size-1.5 bg-guide-amber"
            data-guide="guide-dot"
          />
        )}
      </RACButton>
    </Tooltip>
  );
}

export interface ToolPopoverProps {
  icon: LucideIcon;
  /** The entry's name, and the popover's. */
  label: string;
  /** What it is set to now, after its name in a row and in its tooltip. */
  value?: string;
  /** Something in it is on (a slab, hidden overlays): the entry shows as a selected tool. */
  active?: boolean;
  "data-guide"?: string;
  children: ReactNode;
}

/**
 * One entry of the toolbar that opens a popover of settings (Image, Layout, Overlays): what would be
 * a row of buttons is one named entry, and the popover lists each choice with its name and key.
 */
export function ToolPopover({
  icon,
  label,
  value,
  active = false,
  children,
  "data-guide": guide,
}: ToolPopoverProps) {
  return (
    <PopoverTrigger>
      <ToolAction
        icon={icon}
        label={label}
        {...(value !== undefined && { value })}
        opens
        active={active}
        {...(guide !== undefined && { "data-guide": guide })}
      />
      <Popover
        aria-label={label}
        placement="bottom"
        className="max-w-xs min-w-60"
        {...(guide !== undefined && { "data-guide": `${guide}-popover` })}
      >
        <ToolDisplayContext.Provider value={NAMED}>
          <div className="flex flex-col gap-px" data-tool-popover>
            {children}
          </div>
        </ToolDisplayContext.Provider>
      </Popover>
    </PopoverTrigger>
  );
}

/** A caption over a part of a tool popover (the presets, the planes). */
export function ToolCaption({ children }: { children: ReactNode }) {
  return (
    <p className="px-2 pt-2 pb-1 text-xs font-semibold tracking-wider text-fg-muted uppercase first:pt-0">
      {children}
    </p>
  );
}
