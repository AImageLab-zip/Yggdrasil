/**
 * Hanging protocols (spec §5): a grid of viewers, the rules that put a study's series in its
 * cells, the active cell (its viewer owns the toolbar and the shortcuts) and linked navigation, a
 * patient position the cells share. Positions are LPS millimetres, so the shell needs no rendering
 * library; each viewer follows them its own way.
 */
import type { HangingProtocol, ModalityPlugin } from "@yggdrasil/plugin-api";
import { cn } from "@yggdrasil/ui";
import { Grid2x2, Maximize2, Square } from "lucide-react";
import { createContext, type ReactNode, useContext, useMemo, useRef, useState } from "react";
import { Button, ToggleButtonGroup } from "react-aria-components";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { useShell } from "./context.ts";
import { ToolbarGroup } from "./slots.tsx";
import { TOOL_SET_CLASSES, ToolButton, ToolPopover } from "./ToolButton.tsx";

const messages = defineMessages({
  protocols: { id: "viewerShell.hangingProtocols", defaultMessage: "Hanging protocol" },
});
const emptyCell = defineMessage<{ sequence: string }>({
  id: "viewerShell.emptyCell",
  defaultMessage: "No {sequence} series in this study.",
});
const noSeries = defineMessage({
  id: "viewerShell.noSeriesInCell",
  defaultMessage: "No series for this cell.",
});
const activate = defineMessage<{ label: string }>({
  id: "viewerShell.activateCell",
  defaultMessage: "{label}: make active",
});
const openAlone = defineMessage<{ label: string }>({
  id: "viewerShell.openCellAlone",
  defaultMessage: "Open {label} alone",
});
const oneSeries = defineMessage({
  id: "viewerShell.protocolSingle",
  defaultMessage: "One series",
});
const gridProtocol = defineMessage<{ rows: number; columns: number; cells: string }>({
  id: "viewerShell.protocolGrid",
  defaultMessage: "{rows} × {columns}: {cells}",
});

/** A patient position, in LPS millimetres. */
export type WorldPoint = readonly [number, number, number];

/**
 * What a linked viewer follows: the patient point the user moved to, or null when the viewer
 * that moved has no patient geometry (a stack of pictures or of radiographs), and the place in
 * that viewer's slices or images as a fraction (0 first, 1 last), for viewers that have no
 * geometry either and follow by index.
 */
export type LinkFollower = (point: WorldPoint | null, fraction?: number) => void;

/** The cells of a linked protocol share where the user navigates to. */
export class NavigationLink {
  private readonly members = new Set<LinkFollower>();

  /**
   * Joins the link: `follow` runs whenever another member navigates. Returns `navigate`, to call
   * when the user moves this member, and `leave`.
   */
  join(follow: LinkFollower) {
    this.members.add(follow);
    return {
      navigate: (point: WorldPoint | null, fraction?: number) => {
        for (const member of [...this.members]) if (member !== follow) member(point, fraction);
      },
      leave: () => {
        this.members.delete(follow);
      },
    };
  }
}

/** Where a viewer sits in the viewer area. */
export interface ViewerCell {
  /** Whether the viewer owns the toolbar and the shortcuts (the only viewer, or the active cell). */
  readonly active: boolean;
  /** Whether other viewers share the area: layouts are then the protocol's. */
  readonly shared: boolean;
  /** The navigation the viewer shares with the other cells, if the protocol links them. */
  readonly link: NavigationLink | null;
}

const ALONE: ViewerCell = { active: true, shared: false, link: null };
const CellContext = createContext<ViewerCell>(ALONE);

/** The calling viewer's cell; a viewer outside a hanging protocol is alone and active. */
export function useViewerCell(): ViewerCell {
  return useContext(CellContext);
}

/**
 * Gives the viewers inside it their cell: a viewer that lays out several viewers of its own
 * (pictures side by side) makes one of them active, as a hanging protocol does.
 */
export function ViewerCellProvider({
  value,
  children,
}: {
  value: ViewerCell;
  children: ReactNode;
}) {
  return <CellContext.Provider value={value}>{children}</CellContext.Provider>;
}

/** A series a protocol may hang. */
export interface HangingSeries {
  readonly id: string;
  /** Its manifest sequence ID. */
  readonly sequence?: string;
  /** Shown on its cell: the sequence's name or the series description. */
  readonly label: string;
}

/** A manifest sequence: its ID and name. */
export interface SequenceName {
  readonly id: string;
  readonly name: string;
}

const simple = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * The series of each cell of `protocol` (undefined for an empty cell). First, each cell with a
 * sequence rule takes the first series whose manifest sequence matches it (ID or name, ignoring
 * case and punctuation); then empty cells take the remaining series in manifest sequence order.
 */
export function assignSeries(
  protocol: HangingProtocol,
  series: readonly HangingSeries[],
  sequences: readonly SequenceName[],
): (HangingSeries | undefined)[] {
  const rank = (item: HangingSeries) => {
    const index = sequences.findIndex(({ id }) => id === item.sequence);
    return index === -1 ? sequences.length : index;
  };
  const remaining = series
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
    .map(({ item }) => item);
  const take = (item: HangingSeries | undefined) => {
    if (item) remaining.splice(remaining.indexOf(item), 1);
    return item;
  };
  const cells = protocol.cells.map(({ sequence: rule }) => {
    if (rule === undefined) return undefined;
    return take(
      remaining.find((item) => {
        const sequence = sequences.find(({ id }) => id === item.sequence);
        return sequence && [sequence.id, sequence.name].some((s) => simple(s) === simple(rule));
      }),
    );
  });
  return cells.map((cell) => cell ?? take(remaining[0]));
}

/**
 * The protocol a study opens in: the preferred one (else the plugin's first) when it can fill
 * every cell, else the first that can, else the one with the fewest empty cells (a single cell
 * when there is one), so a study of one series is not shown as a grid of empty cells.
 */
export function openingProtocol(
  plugin: ModalityPlugin,
  preferred: string | undefined,
  series: readonly HangingSeries[],
  sequences: readonly SequenceName[],
): string | undefined {
  const ids = hangingProtocols(plugin);
  const ordered = [
    ...(preferred !== undefined && ids.includes(preferred) ? [preferred] : []),
    ...ids.filter((id) => id !== preferred),
  ];
  const empty = (id: string) => {
    const protocol = plugin.hangingProtocols?.[id];
    if (!protocol) return Number.POSITIVE_INFINITY;
    return assignSeries(protocol, series, sequences).filter((cell) => cell === undefined).length;
  };
  let best = ordered[0];
  let fewest = best === undefined ? 0 : empty(best);
  for (const id of ordered) {
    const count = empty(id);
    if (count < fewest) {
      best = id;
      fewest = count;
    }
  }
  return best;
}

/** The hanging protocols `plugin` defines, in descriptor order. */
export function hangingProtocols(plugin: ModalityPlugin): string[] {
  return (plugin.descriptor.hangingProtocols ?? []).filter((id) => plugin.hangingProtocols?.[id]);
}

/** The ID of the automatic grid (`autoGrid`), which no plugin's protocol may take. */
export const AUTO_GRID = "auto-grid";

/**
 * A grid for `count` series, as square as it can be and never taller than wide (two: side by
 * side; five photographs: three over two), each cell taking the next series in manifest sequence
 * order, unlinked: series of a modality with no hanging protocol of its own.
 */
export function autoGrid(count: number): HangingProtocol {
  const cells = Math.max(1, Math.floor(count));
  const columns = Math.ceil(Math.sqrt(cells));
  return {
    rows: Math.ceil(cells / columns),
    columns,
    cells: Array.from({ length: cells }, () => ({})),
  };
}

/**
 * `plugin` as a study is laid out: itself when it defines hanging protocols (a volume's named
 * ones), else, for a study of several series, with the automatic grid as its only protocol, so
 * any modality's study shows its series together (spec §5).
 */
export function withAutoGrid(plugin: ModalityPlugin, count: number): ModalityPlugin {
  if (hangingProtocols(plugin).length > 0 || count < 2) return plugin;
  return {
    ...plugin,
    descriptor: { ...plugin.descriptor, hangingProtocols: [AUTO_GRID] },
    hangingProtocols: { [AUTO_GRID]: autoGrid(count) },
  };
}

/** Where a series hangs: the protocol shown and the cell's position in it, from 0. */
export interface HangingPlace {
  readonly protocol: string;
  readonly cell: number;
}

export interface HangingViewProps {
  plugin: ModalityPlugin;
  /** The manifest entry's protocol, used when the plugin defines it; else the plugin's first. */
  protocol?: string;
  /** The study's series of the entry. */
  series: readonly HangingSeries[];
  /** The entry's sequences, in manifest order. */
  sequences: readonly SequenceName[];
  /**
   * A series' viewer, with the cell's layout (undefined: the entry's default), the volume it
   * names (a series of several volumes; undefined: the first) and where it hangs: the protocol
   * shown and the cell's position in it, from 0 (a host keeps each cell's view by it).
   */
  renderSeries: (
    series: HangingSeries,
    layout: string | undefined,
    volume: number | undefined,
    place: HangingPlace,
  ) => ReactNode;
  /**
   * The protocol the reader chose, as the host keeps it (the workspace's address); used when the
   * plugin defines it. Without it, the view keeps the choice itself.
   */
  chosen?: string | undefined;
  /** The reader chose another protocol. */
  onChoose?: (protocol: string) => void;
  /**
   * Opens one series alone (the host's item): each cell of a grid offers it, and a press on a cell
   * of the automatic grid (pictures side by side, no navigation of their own to share) does it.
   */
  onOpenSeries?: (series: HangingSeries) => void;
  /** Shown when the plugin has no hanging protocol (and the study a single series). */
  fallback: ReactNode;
}

/**
 * A study laid out by a hanging protocol. With more than one protocol available, a toolbar group
 * switches between them. Pressing a cell (or its label) makes it active.
 */
export function HangingView({
  plugin: own,
  protocol: preferred,
  series,
  sequences,
  renderSeries,
  fallback,
  chosen: kept,
  onChoose,
  onOpenSeries,
}: HangingViewProps) {
  const intl = useIntl();
  // A modality without protocols of its own lays a study of several series out in a grid.
  const plugin = useMemo(() => withAutoGrid(own, series.length), [own, series.length]);
  const ids = hangingProtocols(plugin);
  // Where a press on a cell of the automatic grid started: a press that did not move opens it.
  const pressed = useRef<{ x: number; y: number; at: number } | null>(null);
  const [picked, setChosen] = useState<string>();
  const chosen = picked ?? kept;
  const [active, setActive] = useState<number>();
  // A cell double-clicked fills the viewer area until double-clicked again (or another protocol).
  const [enlarged, setEnlarged] = useState<number | null>(null);
  const { annotationTool } = useShell();
  const opening = useMemo(
    () => openingProtocol(plugin, preferred, series, sequences),
    [plugin, preferred, series, sequences],
  );
  const id = [chosen, opening].find(
    (candidate) => candidate !== undefined && ids.includes(candidate),
  );
  const protocol = id === undefined ? undefined : plugin.hangingProtocols?.[id];
  // A new link for each protocol (and study: the host keys this view by study).
  const link = useMemo(() => (protocol?.linked ? new NavigationLink() : null), [protocol]);
  const assigned = useMemo(
    () => (protocol ? assignSeries(protocol, series, sequences) : []),
    [protocol, series, sequences],
  );
  if (!protocol || id === undefined) return fallback;
  const shared = protocol.cells.length > 1;
  // The active cell is one with a series: the first, until the reader picks another.
  const firstFilled = Math.max(
    0,
    assigned.findIndex((item) => item !== undefined),
  );
  const activeCell = Math.min(active ?? firstFilled, protocol.cells.length - 1);
  const sequenceName = (rule: string) =>
    sequences.find(({ id: seq, name }) => [seq, name].some((s) => simple(s) === simple(rule)))
      ?.name ?? rule;
  const protocolName = (option: string) => {
    const shape = plugin.hangingProtocols?.[option];
    if (!shape || shape.cells.length <= 1) return intl.formatMessage(oneSeries);
    return intl.formatMessage(gridProtocol, {
      rows: shape.rows,
      columns: shape.columns,
      cells: shape.cells
        .map(({ sequence }) => (sequence ? sequenceName(sequence) : "·"))
        .join(", "),
    });
  };

  return (
    <>
      {ids.length > 1 && (
        <ToolbarGroup
          label={intl.formatMessage(messages.protocols)}
          section="layout"
          data-guide="hanging-protocols"
        >
          {/* One entry of the toolbar: a study's hanging protocols, each by its name. */}
          <ToolPopover
            icon={(plugin.hangingProtocols?.[id]?.cells.length ?? 1) > 1 ? Grid2x2 : Square}
            label={intl.formatMessage(messages.protocols)}
            data-guide="hanging-layout"
          >
            <ToggleButtonGroup
              aria-label={intl.formatMessage(messages.protocols)}
              selectionMode="single"
              disallowEmptySelection
              selectedKeys={[id]}
              onSelectionChange={(keys) => {
                const [next] = keys;
                if (typeof next === "string") {
                  setChosen(next);
                  setActive(undefined);
                  setEnlarged(null);
                  onChoose?.(next);
                }
              }}
              className={TOOL_SET_CLASSES}
            >
              {ids.map((option) => (
                <ToolButton
                  key={option}
                  id={option}
                  icon={
                    (plugin.hangingProtocols?.[option]?.cells.length ?? 1) > 1 ? Grid2x2 : Square
                  }
                  label={protocolName(option)}
                  data-guide={`hanging-protocol-${option}`}
                />
              ))}
            </ToggleButtonGroup>
          </ToolPopover>
        </ToolbarGroup>
      )}
      <div
        className="absolute inset-0 grid gap-px bg-ink-900"
        style={{
          gridTemplateColumns: `repeat(${protocol.columns}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${protocol.rows}, minmax(0, 1fr))`,
        }}
        data-guide="hanging-protocol"
        data-protocol={id}
      >
        {protocol.cells.map((cell, index) => {
          const item = assigned[index];
          const isActive = !shared || index === activeCell;
          const label = item?.label ?? cell.sequence;
          const big = shared && enlarged === index;
          return (
            <section
              // Each cell keeps its viewer while another becomes active or fills the area: the
              // cells keep their places, and an enlarged one lies over them all.
              key={`${id}:${index}`}
              aria-label={label}
              className={cn(
                "min-h-0 min-w-0 overflow-hidden bg-ink-950",
                big ? "absolute inset-0 z-20" : "relative",
              )}
              style={{
                gridRow: Math.floor(index / protocol.columns) + 1,
                gridColumn: (index % protocol.columns) + 1,
              }}
              data-guide="hanging-cell"
              data-active={isActive}
              data-enlarged={big || undefined}
              data-series={item?.id}
              onPointerDownCapture={(event) => {
                setActive(index);
                pressed.current = { x: event.clientX, y: event.clientY, at: event.timeStamp };
              }}
              // The automatic grid's cells are previews: a click (no drag, no tool armed) opens
              // the series alone, where its tasks are.
              onPointerUpCapture={(event) => {
                const start = pressed.current;
                pressed.current = null;
                if (id !== AUTO_GRID || !item || !onOpenSeries || annotationTool) return;
                if (!start || event.button !== 0) return;
                // Its label and Open buttons act themselves.
                // (No `instanceof`: in a pop-out window its elements are of another realm.)
                const target = event.target as { closest?: (selector: string) => unknown };
                if (target.closest?.("button")) return;
                const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y);
                if (moved < 5 && event.timeStamp - start.at < 600) onOpenSeries(item);
              }}
              // Double-click enlarges a cell, as reading software does; not while a tool of the
              // tasks is armed, whose double-clicks are its own (closing a polygon).
              onDoubleClick={() => {
                if (!shared || !item || annotationTool) return;
                setEnlarged(big ? null : index);
              }}
            >
              <CellContext.Provider value={{ active: isActive, shared, link }}>
                {item ? (
                  renderSeries(item, cell.layout, cell.volume, { protocol: id, cell: index })
                ) : (
                  <EmptyCell sequence={cell.sequence && sequenceName(cell.sequence)} />
                )}
              </CellContext.Provider>
              {shared && isActive && (
                // Above the viewer's canvas, which would hide a border of the cell itself.
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-0 z-10 ring-2 ring-fg/70 ring-inset"
                />
              )}
              {shared && item && label !== undefined && (
                <Button
                  aria-label={intl.formatMessage(activate, { label })}
                  aria-pressed={isActive}
                  onPress={() => setActive(index)}
                  className="absolute top-1 start-1 z-10 rounded-control px-1.5 py-0.5 font-mono text-xs text-white/85 outline-none [text-shadow:0_0_2px_black] hover:bg-white/10 focus-visible:focus-ring"
                  data-guide="hanging-cell-label"
                >
                  {label}
                </Button>
              )}
              {shared && item && onOpenSeries && (
                <Button
                  aria-label={intl.formatMessage(openAlone, { label: item.label })}
                  onPress={() => onOpenSeries(item)}
                  className="absolute top-1 end-1 z-10 flex size-6 items-center justify-center rounded-control text-white/85 outline-none [filter:drop-shadow(0_0_1px_black)] hover:bg-white/10 focus-visible:focus-ring"
                  data-guide="hanging-cell-open"
                >
                  <Maximize2 aria-hidden className="size-3.5" />
                </Button>
              )}
            </section>
          );
        })}
      </div>
    </>
  );
}

/** A cell no series of the study fills: one line in its corner. */
function EmptyCell({ sequence }: { sequence: string | undefined }) {
  const intl = useIntl();
  return (
    <div className="h-full p-2">
      <p className="text-xs text-fg-muted">
        {sequence === undefined
          ? intl.formatMessage(noSeries)
          : intl.formatMessage(emptyCell, { sequence })}
      </p>
    </div>
  );
}
