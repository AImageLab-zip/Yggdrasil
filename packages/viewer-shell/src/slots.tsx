/**
 * The slots plugins fill (spec §5): toolbar groups, viewer layouts and side panels. The shell owns
 * the page chrome; a plugin renders these components from inside its viewer and they appear in
 * the shell's zones (through portals, so they keep the plugin's React context).
 */
import type { ModalityPlugin, ViewerAsset, ViewerData, ViewerView } from "@yggdrasil/plugin-api";
import type { Target } from "@yggdrasil/specs";
import { ToggleButton } from "@yggdrasil/ui";
import {
  Box,
  Columns2,
  Grid2x2,
  Layers,
  LayoutPanelLeft,
  type LucideIcon,
  Square,
} from "lucide-react";
import { createContext, type ReactNode, useContext, useId, useMemo, useState } from "react";
import { Group, ToggleButtonGroup } from "react-aria-components";
import { createPortal } from "react-dom";
import { defineMessages, type IntlShape, useIntl } from "react-intl";
import { type ToolbarSection, useShell, useShortcut } from "./context.ts";
import { useViewerCell } from "./hanging.tsx";
import {
  TOOL_SET_CLASSES,
  ToolButton,
  ToolCaption,
  ToolDisplayContext,
  ToolPopover,
} from "./ToolButton.tsx";

const messages = defineMessages({
  layouts: { id: "viewerShell.layouts", defaultMessage: "Layout" },
});

/** The known layouts' names and icons; another plugin's layout shows its ID. */
const layoutNames = defineMessages({
  mpr: { id: "viewerShell.layout.mpr", defaultMessage: "Three planes" },
  "mpr-3d": { id: "viewerShell.layout.mpr3d", defaultMessage: "Three planes and 3D" },
  "3d": { id: "viewerShell.layout.rendering", defaultMessage: "3D" },
  plane: { id: "viewerShell.layout.plane", defaultMessage: "One plane" },
  stack: { id: "viewerShell.layout.stack", defaultMessage: "Image by image" },
  single: { id: "viewerShell.layout.single", defaultMessage: "One image" },
  "side-by-side": { id: "viewerShell.layout.sideBySide", defaultMessage: "Side by side" },
});
const LAYOUT_ICONS: Record<keyof typeof layoutNames, LucideIcon> = {
  mpr: LayoutPanelLeft,
  "mpr-3d": Grid2x2,
  "3d": Box,
  plane: Square,
  stack: Layers,
  single: Square,
  "side-by-side": Columns2,
};
const isKnownLayout = (id: string): id is keyof typeof layoutNames => id in layoutNames;

/**
 * The known layouts' keys (listed in the cheat sheet). Shift and a letter: the digits are the
 * window presets', and the plain letters the tools' and planes'.
 */
const LAYOUT_KEYS: Partial<Record<keyof typeof layoutNames, string>> = {
  mpr: "shift+m",
  "mpr-3d": "shift+t",
  "3d": "shift+v",
  plane: "shift+s",
  single: "shift+s",
  "side-by-side": "shift+w",
};

/** A layout's key, while its switch shows: picks the layout. */
function LayoutKey({ id, group, onPick }: { id: string; group: string; onPick: () => void }) {
  const intl = useIntl();
  const keys = isKnownLayout(id) ? LAYOUT_KEYS[id] : undefined;
  useShortcut(
    keys && isKnownLayout(id)
      ? { id: `layout.${id}`, keys, label: intl.formatMessage(layoutNames[id]), group, run: onPick }
      : null,
  );
  return null;
}

/** A layout's name for people: the known ones' names, another plugin's layout its ID. */
export function layoutLabel(intl: IntlShape, id: string): string {
  return isKnownLayout(id) ? intl.formatMessage(layoutNames[id]) : id;
}

export interface ToolbarGroupProps {
  /** Names the group for assistive technology (the toolbar shows no captions). */
  label: string;
  /**
   * Where in the toolbar the group goes. Every project shows its sections in this one order:
   * `navigate` (moving through the image), `tools` (a viewer's other tools, the default),
   * `annotate` (the tasks' tools); then, pushed to the toolbar's end, `layout`, `view` (what the
   * image looks like), `overlays` and `reset`.
   */
  section?: ToolbarSection;
  "data-guide"?: string;
  children: ReactNode;
}

/**
 * A group of tools in the toolbar above the image, or in the floating tool palette in focus mode:
 * a run of icons after a separator, each named by its tooltip. Groups follow the undo and redo
 * buttons by section, in the order they mount within one. What does not fit one row wraps onto
 * another rather than scrolling.
 */
export function ToolbarGroup({
  label,
  section = "tools",
  children,
  "data-guide": guide,
}: ToolbarGroupProps) {
  const { toolbar } = useShell();
  const slot = toolbar[section];
  if (!slot) return null;
  return createPortal(
    <Group aria-label={label} data-guide={guide} className={TOOLBAR_GROUP_CLASSES}>
      {children}
    </Group>,
    slot,
  );
}

/**
 * A group of the toolbar (and of the focus palette, the pop-out window's bar): one row of
 * control-height icons, set apart from the group before it by a thin separator. Its name is for
 * assistive technology and the tooltips.
 */
export const TOOLBAR_GROUP_CLASSES =
  "relative flex min-h-control shrink-0 items-center gap-0.5 ps-2.5 pe-1 before:absolute before:start-0 before:top-1/2 before:h-4 before:w-px before:-translate-y-1/2 before:bg-line";

/**
 * Where a viewer's own layout choices go (`LayoutOptions`): into the Layout entry's popover while
 * it is open, when the viewer's slot offers one.
 */
const LayoutSlotContext = createContext<{ readonly node: HTMLElement | null } | null>(null);

export interface LayoutOptionsProps {
  /** Names the choices: their caption in the Layout popover, else their own entry's name. */
  label: string;
  /** The entry's icon, where the choices get an entry of their own. */
  icon: LucideIcon;
  /** What is chosen now, said on that entry. */
  value?: string;
  "data-guide"?: string;
  children: ReactNode;
}

/**
 * A viewer's own choices of what its layout shows (the plane of a one-plane volume): they go in
 * the toolbar's Layout popover, under the layouts. Where there is no Layout entry (a single layout,
 * a cell of a hanging protocol) they get an entry of their own in its place.
 */
export function LayoutOptions({
  label,
  icon,
  value,
  children,
  "data-guide": guide,
}: LayoutOptionsProps) {
  const slot = useContext(LayoutSlotContext);
  if (!slot) {
    return (
      <ToolbarGroup label={label} section="layout" data-guide={guide}>
        <ToolPopover icon={icon} label={label} {...(value !== undefined && { value })}>
          {children}
        </ToolPopover>
      </ToolbarGroup>
    );
  }
  if (!slot.node) return null;
  return createPortal(
    <ToolDisplayContext.Provider value={{ named: true }}>
      <ToolCaption>{label}</ToolCaption>
      <div className="contents" data-guide={guide}>
        {children}
      </div>
    </ToolDisplayContext.Provider>,
    slot.node,
  );
}

export interface SidePanelProps {
  /** The panel's heading (localized by the plugin). */
  title: string;
  "data-guide"?: string;
  children: ReactNode;
}

/** A panel section's heading: small capitals, muted, one line (the side panels', the drawers'). */
export const SECTION_HEADING_CLASSES =
  "flex h-8.5 min-w-0 items-center gap-1.5 truncate text-[0.6875rem] font-semibold tracking-wider whitespace-nowrap text-fg-muted uppercase";

/** A titled section below the task panel: layers, presets, measurements. */
export function SidePanel({ title, children, "data-guide": guide }: SidePanelProps) {
  const { sidePanels } = useShell();
  const id = useId();
  if (!sidePanels) return null;
  return createPortal(
    <section
      aria-labelledby={id}
      data-guide={guide}
      className="flex flex-col gap-2 border-t border-line px-3 pb-3"
    >
      <h2 id={id} className={SECTION_HEADING_CLASSES}>
        {title}
      </h2>
      {children}
    </section>,
    sidePanels,
  );
}

/**
 * The layouts of `plugin` that it has a viewer component for, in descriptor order; with the
 * series' `assets`, only those the plugin says can show them (`layoutsFor`).
 */
export function viewerLayouts(plugin: ModalityPlugin, assets?: readonly ViewerAsset[]): string[] {
  const all = (plugin.descriptor.layouts ?? []).filter((layout) => plugin.viewers?.[layout]);
  if (!assets?.length || !plugin.layoutsFor) return all;
  const suited = new Set(plugin.layoutsFor(assets));
  return all.filter((layout) => suited.has(layout));
}

export interface ViewerSlotProps {
  plugin: ModalityPlugin;
  target: Target;
  /** The target's assets and their reader, which the host passes on to the viewer. */
  data: ViewerData;
  /** The manifest entry's default layout, used when the plugin has a viewer for it. */
  layout?: string;
  /** Shown when the plugin has no viewer component at all. */
  fallback: ReactNode;
  /** The volume shown of a series that holds several, and its change (`ViewerProps`). */
  volume?: number;
  onVolume?: (volume: number) => void;
  /** The view to open on, and its changes (`ViewerProps`): the host keeps them (its address). */
  view?: ViewerView;
  onView?: (view: ViewerView) => void;
  /**
   * The layout the reader chose, when the host keeps it (its address), and its change; without
   * them the slot keeps the choice itself.
   */
  chosenLayout?: string;
  onLayout?: (layout: string) => void;
}

/**
 * Renders a modality plugin's viewer for `target`. With more than one layout available, a toolbar
 * group switches between them; otherwise the manifest's layout (or the first) is used. In a cell
 * of a hanging protocol, the layout is the protocol's and there is no switch.
 */
export function ViewerSlot({
  plugin,
  target,
  data,
  layout: preferred,
  fallback,
  volume,
  onVolume,
  view,
  onView,
  chosenLayout,
  onLayout,
}: ViewerSlotProps) {
  const intl = useIntl();
  const { shared } = useViewerCell();
  const layouts = viewerLayouts(plugin, data.assets);
  const [ownChoice, setOwnChoice] = useState<string>();
  const chosen = onLayout ? chosenLayout : ownChoice;
  const setChosen = onLayout ?? setOwnChoice;
  const layout = [chosen, preferred, layouts[0]].find(
    (candidate) => candidate !== undefined && layouts.includes(candidate),
  );
  const Viewer = layout === undefined ? undefined : plugin.viewers?.[layout];
  const offered = layouts.length > 1 && !shared;
  // Where the viewer's own layout choices render while the Layout popover is open.
  const [extras, setExtras] = useState<HTMLElement | null>(null);
  const layoutSlot = useMemo(() => (offered ? { node: extras } : null), [offered, extras]);
  if (layout === undefined || !Viewer) return fallback;
  const label = intl.formatMessage(messages.layouts);
  return (
    <LayoutSlotContext.Provider value={layoutSlot}>
      {offered &&
        layouts.map((id) => (
          <LayoutKey key={`key-${id}`} id={id} group={label} onPick={() => setChosen(id)} />
        ))}
      {offered && (
        <ToolbarGroup label={label} section="layout" data-guide="viewer-layouts">
          <ToolPopover
            icon={isKnownLayout(layout) ? LAYOUT_ICONS[layout] : Square}
            label={label}
            value={layoutLabel(intl, layout)}
            data-guide="viewer-layout"
          >
            <ToggleButtonGroup
              aria-label={label}
              selectionMode="single"
              disallowEmptySelection
              selectedKeys={[layout]}
              onSelectionChange={(keys) => {
                const [next] = keys;
                if (typeof next === "string") setChosen(next);
              }}
              className={TOOL_SET_CLASSES}
            >
              {layouts.map((id) =>
                isKnownLayout(id) ? (
                  <ToolButton
                    key={id}
                    id={id}
                    icon={LAYOUT_ICONS[id]}
                    label={intl.formatMessage(layoutNames[id])}
                    shortcut={`layout.${id}`}
                    data-guide={`viewer-layout-${id}`}
                  />
                ) : (
                  <ToggleButton key={id} id={id} className="justify-start font-mono text-xs">
                    {id}
                  </ToggleButton>
                ),
              )}
            </ToggleButtonGroup>
            <div ref={setExtras} className="flex flex-col gap-px" />
          </ToolPopover>
        </ToolbarGroup>
      )}
      <Viewer
        key={`${target.kind}:${target.id}:${layout}`}
        target={target}
        layout={layout}
        assets={data.assets}
        read={data.read}
        {...(volume === undefined ? {} : { volume })}
        {...(onVolume ? { onVolume } : {})}
        {...(view ? { view } : {})}
        {...(onView ? { onView } : {})}
      />
    </LayoutSlotContext.Provider>
  );
}
