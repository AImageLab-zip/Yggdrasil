/**
 * The workspace's side bar (spec §12): a narrow column of icons at the end of the page, each
 * opening a panel beside it (what is open, the guidelines, the history…), and the header's
 * View | Annotate switch. The page names the side bar's items (`WorkspaceShellProps.rail`) and
 * renders each panel's content with `RailPanel`, from wherever that content lives.
 */
import { cn, selectedCellClasses, Tooltip } from "@yggdrasil/ui";
import { Eye, type LucideIcon, PenLine, VenetianMask, X } from "lucide-react";
import { type ReactNode, useId, useLayoutEffect, useState } from "react";
import { ToggleButton as RACToggleButton, ToggleButtonGroup } from "react-aria-components";
import { createPortal } from "react-dom";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { useShell, useShortcut } from "./context.ts";
import { PanelHandle, RAIL_PANEL_WIDTH, usePanelWidth } from "./panels.tsx";
import { ToolAction, ToolButton, ToolTip, useShortcutKeys } from "./ToolButton.tsx";

const messages = defineMessages({
  bar: { id: "viewerShell.rail", defaultMessage: "Side bar" },
  close: { id: "viewerShell.rail.close", defaultMessage: "Close the panel" },
  resize: { id: "viewerShell.rail.resize", defaultMessage: "Panel width" },
  mode: { id: "viewerShell.mode", defaultMessage: "Mode" },
  view: { id: "viewerShell.mode.view", defaultMessage: "View" },
  annotate: { id: "viewerShell.mode.annotate", defaultMessage: "Annotate" },
  anonymize: { id: "viewerShell.mode.anonymize", defaultMessage: "Anonymize" },
});

/** An item of the side bar: an icon, named in its tooltip, that opens its panel. */
export interface RailItem {
  readonly id: string;
  readonly icon: LucideIcon;
  /** Its name: the button's tooltip and the panel's heading. */
  readonly label: string;
  /** Its key, as the shortcut registry writes keys (`shift+i`): it opens and closes the panel. */
  readonly keys?: string;
  readonly "data-guide"?: string;
}

/** The side bar, the panel open and the way to open another (`WorkspaceShell`'s `rail`). */
export interface RailProps {
  readonly items: readonly RailItem[];
  /** The item whose panel is open, if any. */
  readonly open: string | null;
  readonly onOpenChange: (id: string | null) => void;
}

/**
 * Shows `children` in the side bar's panel while item `id` is open there, or where it stands with
 * `here` (the work column). They stay mounted meanwhile, in a node of their own
 * that only moves (as the pop-out's zones do): what they hold goes on across a change of mode or
 * panel, such as a section's submission on leaving annotation mode.
 */
export function RailPanel({
  id,
  here = false,
  children,
}: {
  id: string;
  here?: boolean;
  children: ReactNode;
}) {
  const { rail } = useShell();
  const [node] = useState(() => {
    const div = document.createElement("div");
    div.className = "contents";
    return div;
  });
  const [place, setPlace] = useState<HTMLElement | null>(null);
  const target = here ? place : rail?.open === id ? rail.body : null;
  useLayoutEffect(() => {
    if (!target) return;
    target.append(node);
    return () => node.remove();
  }, [target, node]);
  return (
    <>
      <div ref={setPlace} className="contents" />
      {createPortal(children, node)}
    </>
  );
}

/** The side bar's icons and, beside them, the open item's panel (`body` receives its content). */
export function Rail({
  items,
  open,
  onOpenChange,
  onBody,
  sidePanels,
}: RailProps & {
  onBody: (node: HTMLElement | null) => void;
  /** Plugins' side panels (`SidePanel`), under the first item's panel. */
  sidePanels?: ReactNode;
}) {
  const intl = useIntl();
  const panelId = useId();
  const headingId = useId();
  const [width, setWidth] = usePanelWidth(RAIL_PANEL_WIDTH);
  const current = items.find((item) => item.id === open);
  return (
    <>
      {current && (
        <div className="relative shrink-0" style={{ width }} data-guide="rail-panel-place">
          <section
            id={panelId}
            aria-labelledby={headingId}
            className="flex h-full flex-col border-s border-line bg-canvas"
            data-guide="rail-panel"
            data-panel={current.id}
          >
            <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line ps-3 pe-1.5">
              <h2
                id={headingId}
                className="min-w-0 flex-1 wrap-break-word text-xs font-semibold tracking-wider text-fg-muted uppercase"
              >
                {current.label}
              </h2>
              <ToolAction
                icon={X}
                label={intl.formatMessage(messages.close)}
                placement="start"
                onPress={() => onOpenChange(null)}
                data-guide="rail-close"
              />
            </div>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              <div ref={onBody} className="flex flex-col" />
              {current === items[0] && sidePanels}
            </div>
          </section>
          <PanelHandle
            side="end"
            label={intl.formatMessage(messages.resize)}
            controls={panelId}
            bounds={RAIL_PANEL_WIDTH}
            width={width}
            onWidth={setWidth}
            data-guide="resize-rail"
          />
        </div>
      )}
      <nav
        aria-label={intl.formatMessage(messages.bar)}
        className="flex w-11 shrink-0 flex-col items-center gap-1 border-s border-line bg-surface py-1.5"
        data-guide="rail"
      >
        {items.map(({ id, keys, label }) =>
          keys ? (
            <RailKey
              key={`key-${id}`}
              id={id}
              keys={keys}
              label={label}
              group={intl.formatMessage(messages.bar)}
              onPress={() => onOpenChange(open === id ? null : id)}
            />
          ) : null,
        )}
        {items.map(({ id, icon, label, keys, "data-guide": guide }) => (
          <ToolButton
            key={id}
            icon={icon}
            label={label}
            {...(keys && { shortcut: `rail.${id}` })}
            placement="start"
            isSelected={open === id}
            onChange={() => onOpenChange(open === id ? null : id)}
            aria-controls={open === id ? panelId : undefined}
            data-guide={guide}
          />
        ))}
      </nav>
    </>
  );
}

/** A side bar item's key: opens its panel, or closes it when open (listed in the cheat sheet). */
function RailKey({
  id,
  keys,
  label,
  group,
  onPress,
}: {
  id: string;
  keys: string;
  label: string;
  group: string;
  onPress: () => void;
}) {
  useShortcut({ id: `rail.${id}`, keys, label, group, run: onPress });
  return null;
}

/**
 * View | Annotate, and Anonymize where the project has it (spec §7, §12): which mode the workspace is in, where the page's header puts it.
 * Nothing where the page has no annotation mode for this member.
 */
export function ModeSwitch() {
  const intl = useIntl();
  const { mode } = useShell();
  const annotateKeys = useShortcutKeys("shell.annotate");
  const viewKeys = useShortcutKeys("shell.exit-annotate");
  const anonymizeKeys = useShortcutKeys("shell.anonymize");
  const closedId = useId();
  if (!mode) return null;
  const segment = cn(
    "inline-flex h-6.5 items-center gap-1.5 rounded-control border border-transparent px-2.5 text-dense font-medium whitespace-nowrap text-fg-muted outline-none data-focus-visible:focus-ring data-hovered:text-fg [&_svg]:size-[0.9375rem]",
    selectedCellClasses,
  );
  return (
    <ToggleButtonGroup
      aria-label={intl.formatMessage(messages.mode)}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={[mode.current]}
      onSelectionChange={(keys) => {
        const [key] = [...keys];
        if (key === "annotate" && mode.closed !== undefined) return;
        if (key === "view" || key === "annotate" || key === "anonymize") mode.onChange(key);
      }}
      className="flex shrink-0 gap-0.5 rounded-control border border-line-strong/60 bg-canvas p-0.5"
      data-guide="mode-switch"
    >
      <Tooltip
        content={<ToolTip label={intl.formatMessage(messages.view)} keys={viewKeys} />}
        placement="bottom"
        delay={300}
      >
        <RACToggleButton
          id="view"
          aria-keyshortcuts="Escape"
          className={segment}
          data-guide="view-mode"
        >
          <Eye aria-hidden />
          <FormattedMessage {...messages.view} />
        </RACToggleButton>
      </Tooltip>
      <Tooltip
        content={
          <ToolTip
            label={intl.formatMessage(messages.annotate)}
            keys={mode.closed === undefined ? (annotateKeys ?? "Shift+A") : undefined}
            note={mode.closed}
          />
        }
        placement="bottom"
        delay={300}
      >
        {/* Closed, it stays hoverable and focusable (aria-disabled) so its tooltip says why. */}
        <RACToggleButton
          id="annotate"
          {...(mode.closed === undefined
            ? { "aria-keyshortcuts": "Shift+A" }
            : { "aria-disabled": true, "aria-describedby": closedId })}
          className={cn(
            segment,
            "aria-disabled:opacity-45 aria-disabled:data-hovered:text-fg-muted",
          )}
          data-guide="annotate-mode"
        >
          <PenLine aria-hidden />
          <FormattedMessage {...messages.annotate} />
          {mode.closed !== undefined && (
            <span id={closedId} hidden>
              {mode.closed}
            </span>
          )}
        </RACToggleButton>
      </Tooltip>
      {mode.anonymize && (
        <Tooltip
          content={
            <ToolTip
              label={intl.formatMessage(messages.anonymize)}
              keys={anonymizeKeys ?? "Shift+X"}
            />
          }
          placement="bottom"
          delay={300}
        >
          <RACToggleButton
            id="anonymize"
            aria-keyshortcuts="Shift+X"
            className={segment}
            data-guide="anonymize-mode"
          >
            <VenetianMask aria-hidden />
            <FormattedMessage {...messages.anonymize} />
          </RACToggleButton>
        </Tooltip>
      )}
    </ToggleButtonGroup>
  );
}
