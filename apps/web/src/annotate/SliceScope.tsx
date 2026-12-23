/**
 * "This slice | All" over the task panel's lists of labels painted and shapes drawn (spec §12):
 * on a volume, or a stack of images, the lists show by default what lies on the slice of the
 * current view (`ViewSlices`: the view the reader last pressed, scrolled or touched), updated as
 * the reader scrolls; "All" lists everything. 2D images have no switch: the list is all there is.
 */
import type { Target } from "@yggdrasil/specs";
import {
  type Labelmap,
  maskSlice,
  sliceCounts,
  useViewSlice,
  type ViewSlice,
  type ViewSlices,
} from "@yggdrasil/viewer-shell";
import { useEffect, useMemo, useState } from "react";
import { defineMessages, useIntl } from "react-intl";
import { Segmented } from "./PanelSection.tsx";

const messages = defineMessages({
  scope: { id: "sliceScope.label", defaultMessage: "Show" },
  slice: { id: "sliceScope.slice", defaultMessage: "This slice" },
  all: { id: "sliceScope.all", defaultMessage: "All" },
  empty: { id: "sliceScope.empty", defaultMessage: "Nothing on this slice." },
});

export type SliceScopeValue = "slice" | "all";

/**
 * The slice a list of `target`'s annotations follows, or null when it lists everything: no view
 * of the target's series moves through slices, the target is one image, or the reader chose All.
 */
export function useSliceScope(
  target: Target,
  /** Where the views report; the workspace's shape layer's when absent. */
  slices?: ViewSlices,
): {
  /** Whether the switch is offered. */
  readonly offered: boolean;
  readonly scope: SliceScopeValue;
  readonly setScope: (scope: SliceScopeValue) => void;
  /** The current view's slice while the list follows it. */
  readonly slice: ViewSlice | null;
} {
  const [scope, setScope] = useState<SliceScopeValue>("slice");
  const shown = useViewSlice(slices);
  const offered =
    target.kind === "series" && shown !== null && shown.sliced && shown.seriesId === target.id;
  return { offered, scope, setScope, slice: offered && scope === "slice" ? shown : null };
}

/** The switch itself. */
export function SliceScope({
  scope,
  onChange,
}: {
  scope: SliceScopeValue;
  onChange: (scope: SliceScopeValue) => void;
}) {
  const intl = useIntl();
  return (
    <Segmented
      label={intl.formatMessage(messages.scope)}
      value={scope}
      onChange={onChange}
      options={[
        {
          id: "slice",
          label: intl.formatMessage(messages.slice),
          "data-guide": "slice-scope-slice",
        },
        { id: "all", label: intl.formatMessage(messages.all), "data-guide": "slice-scope-all" },
      ]}
      data-guide="slice-scope"
    />
  );
}

/** Said in place of a list that has nothing on the slice shown. */
export function NothingOnSlice() {
  const intl = useIntl();
  return (
    <p className="wrap-break-word px-3 py-1 text-xs text-fg-muted" data-guide="slice-scope-empty">
      {intl.formatMessage(messages.empty)}
    </p>
  );
}

/** Counts `labelmap`'s changes, at most once per animation frame, for what is recounted on them. */
function useMaskVersion(labelmap: Labelmap | null): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!labelmap) return;
    let pending = false;
    let handle = 0;
    const stop = labelmap.subscribe(() => {
      if (pending) return;
      pending = true;
      handle = requestAnimationFrame(() => {
        pending = false;
        setVersion((count) => count + 1);
      });
    });
    return () => {
      stop();
      cancelAnimationFrame(handle);
    };
  }, [labelmap]);
  return version;
}

/**
 * How many pixels of each value a 2D mask (an image's, a video frame's) holds, recounted as it is
 * painted, so a label's area follows the stroke rather than the saved copy; null without a mask.
 */
export function useMaskCounts(labelmap: Labelmap | null): ReadonlyMap<number, number> | null {
  const version = useMaskVersion(labelmap);
  // `version` counts the mask's changes: the mask is counted again.
  return useMemo(() => labelmap?.counts() ?? null, [labelmap, version]);
}

/**
 * How many voxels of each value the slice of `labelmap` that `slice` shows holds, recounted when
 * the mask changes (at most once per animation frame); null when not following a slice (or the
 * mask is not in memory). A plane outside the volume holds nothing.
 */
export function useMaskSlice(
  labelmap: Labelmap | null,
  slice: ViewSlice | null,
): {
  readonly counts: ReadonlyMap<number, number>;
  /** The index axis across the slice, for its voxels' area. */
  readonly axis: 0 | 1 | 2;
} | null {
  const plane = slice?.plane?.patient ? slice.plane : undefined;
  const position = labelmap && plane ? maskSlice(labelmap.geometry, plane) : undefined;
  const version = useMaskVersion(labelmap);
  const axis = position?.axis;
  const index = position?.index;
  const outside = position === null;
  // `version` counts the mask's changes: the slice is counted again.
  return useMemo(() => {
    if (!labelmap || (axis === undefined && !outside)) return null;
    if (axis === undefined || index === undefined) return { counts: new Map(), axis: 2 };
    return {
      counts: sliceCounts(labelmap.geometry.dimensions, labelmap.voxels, axis, index),
      axis,
    };
  }, [labelmap, axis, index, outside, version]);
}
