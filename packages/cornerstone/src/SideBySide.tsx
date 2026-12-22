/**
 * Layout `side-by-side` of 2D pictures (spec §5): a series of two to four pictures (a two-view
 * mammogram, a pair of photos) shown at once, one stack viewer per picture. As in a hanging
 * protocol, the cell pressed or focused last is active: its viewer has the toolbar and the keys.
 * Each cell opens on its own picture and can still page through the others.
 */
import type { ViewerAsset, ViewerProps } from "@yggdrasil/plugin-api";
import { ViewerCellProvider } from "@yggdrasil/viewer-shell";
import { useState } from "react";
import { defineMessage, useIntl } from "react-intl";
import { StackViewer } from "./lazy.tsx";
import { stackImages } from "./stack.ts";

const cellName = defineMessage<{ index: number; count: number }>({
  id: "sideBySide.cell",
  defaultMessage: "Image {index} of {count}",
});

/** The most pictures shown side by side. */
export const SIDE_BY_SIDE_MAX = 4;

/**
 * Whether a series suits the side-by-side layout: two to four pictures, none a video or a
 * multi-frame instance.
 */
export function sideBySideSuits(assets: readonly ViewerAsset[]): boolean {
  if (assets.length < 2 || assets.length > SIDE_BY_SIDE_MAX) return false;
  return assets.every(({ meta }) => !meta.video && (meta.dicom?.frames ?? 1) <= 1);
}

/** The grid of `count` cells: one row of two or three, two rows of two for four. */
export function sideBySideGrid(count: number): { rows: number; columns: number } {
  return count === 4 ? { rows: 2, columns: 2 } : { rows: 1, columns: Math.max(1, count) };
}

export function SideBySideViewer(props: ViewerProps) {
  const intl = useIntl();
  const [active, setActive] = useState(0);
  const count = Math.min(stackImages(props.assets).length, SIDE_BY_SIDE_MAX);
  const { rows, columns } = sideBySideGrid(count);
  // The cells' views are their own: the address keeps the layout, not each cell's picture.
  const { view: _view, onView: _onView, ...shown } = props;
  return (
    <div
      className="absolute inset-0 grid gap-px bg-ink-900"
      style={{
        gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
      }}
      data-guide="side-by-side"
    >
      {Array.from({ length: count }, (_, index) => (
        <section
          key={index}
          aria-label={intl.formatMessage(cellName, { index: index + 1, count })}
          className="relative min-h-0 min-w-0 overflow-hidden bg-ink-950"
          data-guide="side-by-side-cell"
          data-active={index === active}
          onPointerDownCapture={() => setActive(index)}
          onFocusCapture={() => setActive(index)}
        >
          <ViewerCellProvider value={{ active: index === active, shared: true, link: null }}>
            <StackViewer {...shown} view={{ slice: index + 1 }} />
          </ViewerCellProvider>
          {index === active && (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 z-10 ring-2 ring-signal-400 ring-inset"
            />
          )}
        </section>
      ))}
    </div>
  );
}
