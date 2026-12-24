/**
 * The volume viewer (spec §5, §12): a series as one volume (`specs/geometry/volume-v1.md`), shown
 * in the `mpr` layout as axial, sagittal and coronal views with synchronized window/level and
 * crosshairs (drawn while they are the tool), in `mpr-3d` with a volume rendering beside them, in
 * `3d` as the rendering alone, or in the `plane` layout as one view whose plane can change
 * (hanging protocol cells). Patient-orientation letters, a millimetre scale bar, window presets
 * (CT's for values in Hounsfield units), Ctrl+wheel zoom, nearest-neighbour
 * sampling once voxels are big, and linked navigation with the other cells of a protocol. A DICOM
 * series that is not one regular volume is shown as a stack instead. A series that holds several
 * volumes (echoes, phases, diffusion directions, a 4D NIfTI file's; volume-v1.md §7) shows one at
 * a time, picked in the toolbar (`VolumeSelector`).
 *
 * Loaded lazily (`lazy.tsx`) with Cornerstone.
 */
import {
  cache,
  Enums,
  eventTarget,
  setVolumesForViewports,
  type Types,
  utilities,
  type VolumeViewport,
} from "@cornerstonejs/core";
import {
  CrosshairsTool,
  SynchronizerManager,
  synchronizers,
  ToolGroupManager,
  Enums as ToolsEnums,
} from "@cornerstonejs/tools";
import type { ViewerProps } from "@yggdrasil/plugin-api";
import type { VolumeGeometry, VolumeKey } from "@yggdrasil/specs";
import { Button, cn } from "@yggdrasil/ui";
import {
  LayoutOptions,
  LOADING_ONLY,
  releaseFocus,
  SizeObserver,
  TOOL_SET_CLASSES,
  ToolAction,
  ToolButton,
  ToolbarGroup,
  ToolPopover,
  useFollowView,
  useLabelmapLayer,
  useShapeLayer,
  useShell,
  useShortcut,
  useUndo,
  useViewerCell,
  ViewerSpinner,
  type WorldPoint,
} from "@yggdrasil/viewer-shell";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Contrast,
  Crosshair,
  Hand,
  RotateCcw,
  Square,
  ZoomIn,
} from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ListBox,
  ListBoxItem,
  Popover,
  Button as RACButton,
  Select as RACSelect,
  SelectValue,
  ToggleButtonGroup,
} from "react-aria-components";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { AssistOverlay } from "./AssistOverlay.tsx";
import { applyCamera, type ShownCamera, shownCamera } from "./camera.ts";
import { listenClickZoom } from "./clickZoom.ts";
import { followSize, renderingEngine, startCornerstone } from "./engine.ts";
import { causeMessages, type FailureCause, failureCause } from "./failure.ts";
import {
  add,
  cross,
  dicomVolume,
  dot,
  indexToWorld,
  scaled,
  splitVolumes,
  sub,
  type Vec3,
  worldToIndex,
} from "./geometry.ts";
import { LabelmapOverlay, type Sampler } from "./LabelmapOverlay.tsx";
import { sameGeometry } from "./labelmapFile.ts";
import {
  OVERLAY_QUIET,
  OVERLAY_TEXT,
  OVERLAY_VIEW,
  OverlayDetail,
  OverlayPosition,
} from "./overlayDetail.tsx";
import {
  Drafts,
  ShapeKeys,
  ShapeOverlay,
  type ShapeView,
  useShapeEditing,
} from "./ShapeOverlay.tsx";
import { type Slab, SlabButton } from "./Slab.tsx";
import StackViewer from "./StackViewer.tsx";
import {
  edgeLabels,
  NEAREST_FROM,
  scaleBar,
  sliceThickness,
  stackFraction,
  type WindowPreset,
  windowPresets,
  zoomPercent,
} from "./stack.ts";
import { exposeRenderingSurfaces, exposeVolume } from "./testHooks.ts";
import { maxVolumeSide, textureFailed } from "./volumeMemory.ts";
import { showGrey, useRenderingSurfaces } from "./volumeRendering.ts";
import {
  loadVolume,
  type Volume,
  type VolumeErrorCode,
  VolumeLoadError,
  type VolumeSize,
} from "./volumes.ts";
import {
  appliedPreset,
  DetailsButton,
  exactWindow,
  IMAGE_ICON,
  IMAGE_WINDOW,
  InvertButton,
  presetName,
  type ShownWindow,
  useImageKeys,
  useViewKey,
  WindowPresetButtons,
} from "./WindowPresets.tsx";
import { useCtrlWheel } from "./wheel.ts";

const messages = defineMessages({
  group: { id: "volumeViewer.group", defaultMessage: "Volume viewer" },
  tools: { id: "volumeViewer.tools", defaultMessage: "Navigate" },
  image: { id: "volumeViewer.image", defaultMessage: "Image" },
  crosshairs: { id: "volumeViewer.crosshairs", defaultMessage: "Crosshairs" },
  windowLevel: { id: "volumeViewer.windowLevel", defaultMessage: "Window/level" },
  pan: { id: "volumeViewer.pan", defaultMessage: "Pan" },
  zoom: { id: "volumeViewer.zoom", defaultMessage: "Zoom" },
  zoomNote: {
    id: "volumeViewer.zoomNote",
    defaultMessage: "Click to zoom in, Alt+click to zoom out; drag or Ctrl+wheel",
  },
  planes: { id: "volumeViewer.planes", defaultMessage: "Plane" },
  rendering: { id: "volumeViewer.rendering", defaultMessage: "3D" },
  reset: { id: "volumeViewer.reset", defaultMessage: "Reset the view" },
  previous: { id: "volumeViewer.previous", defaultMessage: "Previous slice" },
  next: { id: "volumeViewer.next", defaultMessage: "Next slice" },
  loading: { id: "volumeViewer.loading", defaultMessage: "Loading the volume…" },
  streaming: { id: "volumeViewer.streaming", defaultMessage: "Loading slices…" },
  failed: { id: "volumeViewer.failed", defaultMessage: "Volume failed to load." },
  retry: { id: "volumeViewer.retry", defaultMessage: "Try again" },
  first: { id: "volumeViewer.first", defaultMessage: "First slice" },
  last: { id: "volumeViewer.last", defaultMessage: "Last slice" },
  back10: { id: "volumeViewer.back10", defaultMessage: "Back 10 slices" },
  forward10: { id: "volumeViewer.forward10", defaultMessage: "Forward 10 slices" },
  someFailed: {
    id: "volumeViewer.someFailed",
    defaultMessage: "Some slices failed to load.",
  },
  unsupported: {
    id: "volumeViewer.unsupported",
    defaultMessage: "Unsupported format variant.",
  },
  sheared: {
    id: "volumeViewer.sheared",
    defaultMessage: "Non-orthogonal axes: can't display.",
  },
  tooLarge: {
    id: "volumeViewer.tooLarge",
    defaultMessage:
      "This scan is too large for a browser, which opens at most 2 GB of voxels. Upload a copy with fewer voxels.",
  },
  memory: {
    id: "volumeViewer.memory",
    defaultMessage:
      "There is not enough memory to show this scan. Close the other views and browser tabs, then reload the page. If it still does not open, use a computer with more memory, or upload a copy with fewer voxels.",
  },
  asStack: {
    id: "volumeViewer.asStack",
    defaultMessage: "Irregular volume: shown as images.",
  },
  volume: { id: "volumeViewer.volume", defaultMessage: "Volume" },
  previousVolume: { id: "volumeViewer.previousVolume", defaultMessage: "Previous volume" },
  nextVolume: { id: "volumeViewer.nextVolume", defaultMessage: "Next volume" },
});

const volumeNames = {
  echo: defineMessage<{ n: number }>({
    id: "volumeViewer.volume.echo",
    defaultMessage: "Echo {n}",
  }),
  phase: defineMessage<{ n: number }>({
    id: "volumeViewer.volume.phase",
    defaultMessage: "Phase {n}",
  }),
  bValue: defineMessage<{ b: number }>({
    id: "volumeViewer.volume.bValue",
    defaultMessage: "b {b}",
  }),
  direction: defineMessage<{ b: number; x: string; y: string; z: string }>({
    id: "volumeViewer.volume.direction",
    defaultMessage: "b {b} ({x}, {y}, {z})",
  }),
  trigger: defineMessage<{ ms: string }>({
    id: "volumeViewer.volume.trigger",
    defaultMessage: "Trigger {ms} ms",
  }),
  index: defineMessage<{ n: number }>({
    id: "volumeViewer.volume.index",
    defaultMessage: "Volume {n}",
  }),
};

/** A volume's name in the selector, from what tells it apart (volume-v1.md §7). */
export function volumeLabel(intl: IntlShape, key: VolumeKey): string {
  const parts: string[] = [];
  if (key.echoNumber !== undefined) {
    parts.push(intl.formatMessage(volumeNames.echo, { n: key.echoNumber }));
  }
  if (key.temporalPosition !== undefined) {
    parts.push(intl.formatMessage(volumeNames.phase, { n: key.temporalPosition }));
  }
  const b = key.diffusionBValue;
  const direction = key.diffusionDirection;
  if (b !== undefined && direction) {
    const [x = "", y = "", z = ""] = direction.map((v) => v.toFixed(2));
    parts.push(intl.formatMessage(volumeNames.direction, { b, x, y, z }));
  } else if (b !== undefined) {
    parts.push(intl.formatMessage(volumeNames.bValue, { b }));
  }
  if (key.triggerTime !== undefined) {
    const ms = intl.formatNumber(key.triggerTime, { maximumFractionDigits: 1 });
    parts.push(intl.formatMessage(volumeNames.trigger, { ms }));
  }
  if (key.index !== undefined) {
    parts.push(intl.formatMessage(volumeNames.index, { n: key.index + 1 }));
  }
  return parts.join(", ");
}

const planeNames = defineMessages({
  axial: { id: "volumeViewer.plane.axial", defaultMessage: "Axial" },
  sagittal: { id: "volumeViewer.plane.sagittal", defaultMessage: "Sagittal" },
  coronal: { id: "volumeViewer.plane.coronal", defaultMessage: "Coronal" },
});

const position = defineMessage<{ index: number; count: number }>({
  id: "volumeViewer.position",
  defaultMessage: "Slice {index} of {count}",
});
const windowValue = defineMessage<{ width: number; center: number }>({
  id: "volumeViewer.windowValue",
  defaultMessage: "W {width} L {center}",
});
const scaleValue = defineMessage<{ mm: number }>({
  id: "volumeViewer.scale",
  defaultMessage: "{mm} mm",
});
const thicknessValue = defineMessage<{ mm: number }>({
  id: "volumeViewer.thickness",
  defaultMessage: "{mm} mm thick",
});
const zoomValue = defineMessage<{ zoom: number }>({
  id: "volumeViewer.zoomValue",
  defaultMessage: "{zoom}%",
});
const windowChange = defineMessage<{ preset: string }>({
  id: "volumeViewer.windowChange",
  defaultMessage: "Window: {preset}",
});

const PLANES = ["axial", "sagittal", "coronal"] as const;
type Plane = (typeof PLANES)[number];

/** Each plane's colour: its label, and its reference line in the other views. */
const PLANE_COLORS: Record<Plane, string> = {
  axial: "rgb(229, 72, 77)",
  sagittal: "rgb(255, 178, 36)",
  coronal: "rgb(48, 164, 108)",
};

type Tool = "crosshairs" | "window-level" | "pan" | "zoom";

const TOOL_NAMES: Record<Tool, string> = {
  crosshairs: CrosshairsTool.toolName,
  "window-level": "WindowLevel",
  pan: "Pan",
  zoom: "Zoom",
};

interface Overlay {
  readonly plane: Plane;
  readonly index: number;
  readonly count: number;
  readonly voi?: { width: number; center: number };
  readonly scale?: { mm: number; pixels: number };
  readonly edges?: ReturnType<typeof edgeLabels>;
  /** The zoom and pan, as the address keeps them. */
  readonly camera?: ShownCamera;
  /** The distance between this view's slices, in millimetres. */
  readonly thickness?: number;
  /** The zoom in percent: 100 is one voxel per CSS pixel. */
  readonly zoom?: number;
}

type ErrorMessage = "failed" | "unsupported" | "sheared" | "tooLarge" | "tooWide" | "memory";

type Status =
  | { kind: "loading" }
  | { kind: "ready"; modality?: string; hounsfield: boolean }
  | {
      kind: "error";
      message: ErrorMessage;
      /** The scan's size, when it is what kept it from showing. */
      size?: VolumeSize | undefined;
      /** Why a failed load failed, when the error says (`failureCause`). */
      cause?: FailureCause | undefined;
    };

/** One viewer's Cornerstone state, while it is open. */
interface Session {
  readonly volume: Volume;
  /** By key: the three planes (`mpr`, `mpr-3d`), `plane` (`plane`), or none (`3d`). */
  readonly viewports: ReadonlyMap<string, VolumeViewport>;
  /** The volume rendering of `mpr-3d` and `3d`. */
  readonly rendering?: Types.IVolumeViewport;
  readonly toolGroupId: string;
  /** The viewport the keyboard scrolls: the last one pointed at. */
  current: string;
}

interface ViewState {
  readonly cameras?: readonly Types.ICamera[];
  readonly renderingCamera?: Types.ICamera;
  readonly vois: readonly (Types.VOIRange | undefined)[];
}

let viewers = 0;

export default function VolumeViewer(props: ViewerProps) {
  const intl = useIntl();
  const { assets, volume: requestedVolume, onVolume } = props;
  const dicom = assets[0]?.meta.format === "dicom";
  // A DICOM series of several volumes (§7): one is shown at a time.
  const split = useMemo(() => (dicom ? splitVolumes(assets) : null), [assets, dicom]);
  const [own, setOwn] = useState(requestedVolume ?? 0);
  /** "Try again" on a failed load opens the views afresh. */
  const [attempt, setAttempt] = useState(0);
  const requested = onVolume ? (requestedVolume ?? 0) : own;
  /** A NIfTI file's volume count, once its header is read. */
  const [fileVolumes, setFileVolumes] = useState<number | null>(null);
  // A DICOM series that does not split holds one volume.
  const count = split?.length ?? (dicom ? 1 : fileVolumes);
  const selected = count !== null && requested >= count ? 0 : requested;
  // A volume the series does not hold leaves the address (a link kept from another series).
  useEffect(() => {
    if (onVolume && count !== null && requested >= count && requested > 0) onVolume(0);
  }, [onVolume, count, requested]);
  const choose = (next: number) => {
    if (next === selected) return;
    if (onVolume) onVolume(next);
    else setOwn(next);
  };
  const shown = split?.[selected]?.assets ?? assets;
  const layout = useMemo(() => (dicom ? dicomVolume(shown) : undefined), [shown, dicom]);
  // Annotations lie on volume 0's geometry, whichever volume is shown (§7).
  const canonical = useMemo(() => {
    if (!split) return undefined;
    const first = dicomVolume(split[0]?.assets ?? []);
    return first.ok && first.geometry.dimensions[2] > 1 ? first.geometry : null;
  }, [split]);
  const keys = useMemo(
    (): VolumeKey[] =>
      split?.map(({ key }) => key) ??
      Array.from({ length: fileVolumes ?? 0 }, (_, index) => ({ index })),
    [split, fileVolumes],
  );
  const selector =
    keys.length > 1 ? (
      <VolumeSelector
        labels={keys.map((key) => volumeLabel(intl, key))}
        selected={selected}
        onSelect={choose}
      />
    ) : null;
  const asStack = layout !== undefined && (!layout.ok || layout.geometry.dimensions[2] < 2);
  // Labelmaps need a volume: a series shown as a stack has none.
  const labelmaps = useLabelmapLayer();
  const report = useRef(labelmaps);
  report.current = labelmaps;
  useEffect(() => {
    if (asStack) report.current?.geometry(props.target.id, null);
  }, [asStack, props.target.id]);
  // A series that is not one volume (or only one slice) is shown slice by slice (§3).
  if (asStack) {
    return (
      <>
        <StackViewer key={selected} {...props} assets={shown} />
        {selector}
        <p
          className="pointer-events-none absolute inset-x-0 top-8 text-center text-xs text-white/85 [text-shadow:0_0_2px_black]"
          data-guide="volume-as-stack"
        >
          {intl.formatMessage(messages.asStack)}
        </p>
      </>
    );
  }
  return (
    <VolumeViews
      key={attempt}
      onRetry={() => setAttempt((n) => n + 1)}
      {...props}
      assets={shown}
      volume={selected}
      canonical={canonical}
      selector={selector}
      onVolumes={setFileVolumes}
    />
  );
}

/**
 * Picks the volume shown of a series that holds several (volume-v1.md §7), in the active cell's
 * toolbar: a list of the volumes by what tells them apart, and Page Up / Page Down.
 */
function VolumeSelector({
  labels,
  selected,
  onSelect,
}: {
  labels: readonly string[];
  selected: number;
  onSelect: (volume: number) => void;
}) {
  const intl = useIntl();
  const { active } = useViewerCell();
  const group = intl.formatMessage(messages.group);
  const last = labels.length - 1;
  useShortcut(
    active && selected > 0
      ? {
          id: "volume.previous-volume",
          keys: "pageup",
          label: intl.formatMessage(messages.previousVolume),
          group,
          run: () => onSelect(selected - 1),
        }
      : null,
  );
  useShortcut(
    active && selected < last
      ? {
          id: "volume.next-volume",
          keys: "pagedown",
          label: intl.formatMessage(messages.nextVolume),
          group,
          run: () => onSelect(selected + 1),
        }
      : null,
  );
  if (!active) return null;
  const label = intl.formatMessage(messages.volume);
  return (
    <ToolbarGroup label={label} data-guide="volume-volumes">
      <VolumeControls label={label} labels={labels} selected={selected} onSelect={onSelect} />
    </ToolbarGroup>
  );
}

/** The selector's controls, on one row of the toolbar: the volume's name between the two steps. */
function VolumeControls({
  label,
  labels,
  selected,
  onSelect,
}: {
  label: string;
  labels: readonly string[];
  selected: number;
  onSelect: (index: number) => void;
}) {
  const intl = useIntl();
  const last = labels.length - 1;
  return (
    <div className="flex items-center gap-0.5">
      <ToolAction
        icon={ChevronLeft}
        label={intl.formatMessage(messages.previousVolume)}
        shortcut="volume.previous-volume"
        isDisabled={selected <= 0}
        onPress={() => onSelect(selected - 1)}
        className="rtl:[&_svg]:rotate-180"
        data-guide="volume-previous-volume"
      />
      <RACSelect
        aria-label={label}
        selectedKey={selected}
        onSelectionChange={(key) => {
          if (typeof key === "number") onSelect(key);
        }}
        className="min-w-0"
        data-guide="volume-volume"
        data-volume={selected}
      >
        <RACButton className="inline-flex min-h-control max-w-48 min-w-0 items-center gap-1 rounded-control px-2 text-start text-dense text-fg outline-none hover:bg-ink-200 focus-visible:focus-ring">
          <SelectValue className="min-w-0 wrap-anywhere" />
          <ChevronDown aria-hidden className="size-4 shrink-0 text-fg-muted" />
        </RACButton>
        <Popover className="min-w-(--trigger-width) rounded-panel border border-line bg-surface text-fg shadow-overlay outline-none">
          <ListBox className="max-h-72 overflow-auto p-1 outline-none">
            {labels.map((name, index) => (
              <ListBoxItem
                key={index}
                id={index}
                textValue={name}
                className="flex h-8 items-center rounded-control px-2 text-sm text-fg outline-none data-focused:bg-subtle data-selected:font-semibold data-selected:text-selected-fg"
                data-guide="volume-option"
              >
                {name}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
      </RACSelect>
      <ToolAction
        icon={ChevronRight}
        label={intl.formatMessage(messages.nextVolume)}
        shortcut="volume.next-volume"
        isDisabled={selected >= last}
        onPress={() => onSelect(selected + 1)}
        className="rtl:[&_svg]:rotate-180"
        data-guide="volume-next-volume"
      />
    </div>
  );
}

function errorOf(code: VolumeErrorCode | undefined): ErrorMessage {
  if (code === "too-large") return "tooLarge";
  if (code === "too-wide") return "tooWide";
  if (code === "memory") return "memory";
  if (code === "unsupported") return "unsupported";
  if (code === "geometry") return "sheared";
  return "failed";
}

const tooWideMessage = defineMessage<{ limit: number }>({
  id: "volumeViewer.tooWide",
  defaultMessage:
    "This scan is too large for this computer's graphics card, which draws at most {limit} voxels along each side. Open it on another computer, or upload a copy with fewer voxels.",
});

const scanSizeMessage = defineMessage<{
  columns: number;
  rows: number;
  slices: number;
  size: string;
}>({
  id: "volumeViewer.scanSize",
  defaultMessage: "It has {columns} × {rows} × {slices} voxels ({size} GB).",
});

/** "It has 551 × 551 × 650 voxels (0.4 GB)." */
function sizeText(intl: IntlShape, { dimensions, bytes }: VolumeSize): string {
  const [columns = 0, rows = 0, slices = 0] = dimensions;
  const size = intl.formatNumber(bytes / 2 ** 30, { maximumFractionDigits: 1 });
  return intl.formatMessage(scanSizeMessage, { columns, rows, slices, size });
}

/** Moves a viewport along its normal so that its plane contains `point`. */
function sliceThrough(viewport: VolumeViewport, point: WorldPoint): void {
  const { focalPoint, position, viewPlaneNormal } = viewport.getCamera();
  if (!focalPoint || !position || !viewPlaneNormal) return;
  const along = dot(sub(point, focalPoint), viewPlaneNormal);
  if (Math.abs(along) < 1e-3) return;
  const shift = scaled(viewPlaneNormal, along);
  viewport.setCamera({
    focalPoint: [...add(focalPoint, shift)] as Types.Point3,
    position: [...add(position, shift)] as Types.Point3,
  });
  viewport.render();
}

/** The anatomical plane most nearly across `direction` (an index axis' direction, in LPS). */
function planeAcross(direction: readonly number[]): Plane {
  const [x, y, z] = direction.map(Math.abs) as [number, number, number];
  if (z >= x && z >= y) return "axial";
  return x >= y ? "sagittal" : "coronal";
}

/** Moves a viewport so that `point` is at its centre (its plane through it). */
function centreOn(viewport: VolumeViewport, point: Vec3): void {
  const { focalPoint, position } = viewport.getCamera();
  if (!focalPoint || !position) return;
  const offset = sub(position as Vec3, focalPoint as Vec3);
  viewport.setCamera({
    focalPoint: [...point] as Types.Point3,
    position: [...add(point, offset)] as Types.Point3,
  });
}

/** The point where the planes of three views meet (the crosshairs' centre, drawn or not). */
function planesMeet(viewports: Iterable<VolumeViewport>): Vec3 | undefined {
  const planes: { normal: Vec3; offset: number }[] = [];
  for (const viewport of viewports) {
    const { focalPoint, viewPlaneNormal } = viewport.getCamera();
    if (!focalPoint || !viewPlaneNormal) return undefined;
    const normal = viewPlaneNormal as Vec3;
    planes.push({ normal, offset: dot(focalPoint as Vec3, normal) });
  }
  const [a, b, c] = planes;
  if (!a || !b || !c || planes.length !== 3) return undefined;
  const bc = cross(b.normal, c.normal);
  const det = dot(a.normal, bc);
  if (Math.abs(det) < 1e-6) return undefined;
  const sum = add(
    add(scaled(bc, a.offset), scaled(cross(c.normal, a.normal), b.offset)),
    scaled(cross(a.normal, b.normal), c.offset),
  );
  return scaled(sum, 1 / det);
}

/** Whether a viewport shows the slices of a geometry's acquisition (its normal along k). */
function acquisitionView(viewport: VolumeViewport, geometry: VolumeGeometry): boolean {
  const normal = viewport.getCamera().viewPlaneNormal;
  return (
    normal !== undefined && Math.abs(dot(normal as Vec3, geometry.direction[2] as Vec3)) >= 1 - 1e-3
  );
}

/** The asset of the DICOM slice an acquisition view shows (`order` is the slices' assets). */
function imageOf(
  viewport: VolumeViewport,
  geometry: VolumeGeometry,
  order: readonly string[],
): string | undefined {
  const { focalPoint } = viewport.getCamera();
  if (!focalPoint || !acquisitionView(viewport, geometry)) return undefined;
  return order[Math.round(worldToIndex(geometry, focalPoint as Vec3)[2])];
}

interface VolumeViewsProps extends ViewerProps {
  /**
   * The geometry annotations lie on (volume 0's, of a series of several volumes; null when it is
   * not a volume); the loaded volume's when undefined.
   */
  readonly canonical?: VolumeGeometry | null | undefined;
  /** The volume selector, in the toolbar while the cell is active. */
  readonly selector: ReactNode;
  /** How many volumes the loaded file holds (a 4D NIfTI file's). */
  readonly onVolumes: (count: number) => void;
  /** Opens the views afresh after a failed load. */
  readonly onRetry: () => void;
}

/** Cameras of a volume being replaced by another volume of the series, kept for it. */
interface Carried {
  readonly geometry: VolumeGeometry;
  readonly cameras: ReadonlyMap<string, Types.ICamera>;
  readonly renderingCamera?: Types.ICamera;
}

function VolumeViews({
  target,
  layout,
  assets,
  read,
  volume: volumeIndex = 0,
  canonical,
  selector,
  onVolumes,
  onRetry,
  view,
  onView,
}: VolumeViewsProps) {
  const intl = useIntl();
  const { active, link } = useViewerCell();
  const { stack: undo } = useUndo();
  /** `mpr` and `mpr-3d`: the three planes, with crosshairs. */
  const mpr = layout === "mpr" || layout === "mpr-3d";
  /** `mpr-3d` and `3d`: a volume rendering, beside the three planes or alone. */
  const threeD = layout === "mpr-3d" || layout === "3d";
  const keys: readonly string[] = mpr ? PLANES : layout === "plane" ? ["plane"] : [];
  /** Views of slices, which the navigation and window tools act on (all but `3d`). */
  const slices = keys.length > 0;
  const root = useRef<HTMLDivElement>(null);
  useCtrlWheel(root);
  const tall = useTallPlanes(root, mpr && !threeD);
  const elements = useRef(new Map<string, HTMLDivElement>());
  const renderingElement = useRef<HTMLDivElement>(null);
  const session = useRef<Session | null>(null);
  /** The view to open on (the address'), read once when the views first show the series. */
  const openingView = useRef(view);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [overlays, setOverlays] = useState<Readonly<Record<string, Overlay>>>({});
  const [tool, setTool] = useState<Tool>(mpr ? "crosshairs" : "window-level");
  /** The tool as of the last render, for the views of another volume of the series. */
  const toolRef = useRef(tool);
  toolRef.current = tool;
  /** A task's tool (the brush, a shape tool) holds the primary button. */
  const { annotationTool } = useShell();
  const armed = useRef(false);
  armed.current = annotationTool !== null;
  const [plane, setPlane] = useState<Plane>("axial");
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadCause, setLoadCause] = useState<FailureCause | undefined>();
  const [slab, setSlab] = useState<Slab | null>(null);
  /** Every slice is in; DICOM slices keep streaming in after the views appear. */
  const [complete, setComplete] = useState(false);
  const [shapeViews, setShapeViews] = useState<ReadonlyMap<string, ShapeView>>(new Map());
  const drafts = useMemo(() => new Drafts(), []);
  const editingShape = useShapeEditing(drafts);
  /** Image values for the threshold brush, once the volume is in. */
  const [sampler, setSampler] = useState<Sampler | null>(null);
  const labelmaps = useLabelmapLayer();
  /** The volume rendering, once it shows the volume; the masks' surfaces go on it. */
  const [renderingView, setRenderingView] = useState<Types.IVolumeViewport | null>(null);
  const labelmapLayer = useRef(labelmaps);
  labelmapLayer.current = labelmaps;
  // A DICOM volume's slices are its images: the acquisition view publishes the one it shows (the
  // task panel's image for asset-level tasks) and turns to the one the workspace asks for.
  const shapeLayer = useShapeLayer();
  const shapeLayerRef = useRef(shapeLayer);
  shapeLayerRef.current = shapeLayer;
  const order = useMemo(() => {
    const dicom = assets[0]?.meta.format === "dicom" ? dicomVolume(assets) : undefined;
    return dicom?.ok ? dicom.order : undefined;
  }, [assets]);
  /** Where the views were, when the reader switches to another volume of the series. */
  const carried = useRef<Carried | null>(null);
  const reportVolumes = useRef(onVolumes);
  reportVolumes.current = onVolumes;

  useEffect(() => {
    let closed = false;
    setStatus({ kind: "loading" });
    setComplete(false);
    setLoadFailed(false);
    setLoadCause(undefined);
    const id = ++viewers;
    const toolGroupId = `ygg-volume-${id}-tools`;
    const syncId = `ygg-volume-${id}-voi`;
    const renderingId = `ygg-volume-${id}-3d`;
    const renderingToolsId = `${renderingId}-tools`;
    const viewportIds = new Map(keys.map((key) => [key, `ygg-volume-${id}-${key}`]));
    const listeners: [EventTarget, string, EventListener][] = [];
    const listen = (on: EventTarget, type: string, listener: EventListener) => {
      on.addEventListener(type, listener);
      listeners.push([on, type, listener]);
    };
    let volume: Volume | undefined;
    let leave = () => {};
    const unfollow: (() => void)[] = [];
    const left = new AbortController();

    /** Takes the views down, once, then gives the volume back. */
    let shut = false;
    const shutViews = (giveBack: () => void) => {
      if (shut) return;
      shut = true;
      setShapeViews(new Map());
      setSampler(null);
      setRenderingView(null);
      for (const [on, type, listener] of listeners) on.removeEventListener(type, listener);
      leave();
      for (const stop of unfollow) stop();
      exposeVolume(target.id, null);
      session.current = null;
      void startCornerstone().then(() => {
        SynchronizerManager.destroySynchronizer(syncId);
        // Crosshairs listen on the viewport elements, which the next volume of the series reuses:
        // disabled, they drop those listeners and their annotations before the group goes.
        const crosshairs = ToolGroupManager.getToolGroup(toolGroupId);
        if (mpr && crosshairs?.hasTool(CrosshairsTool.toolName)) {
          crosshairs.setToolDisabled(CrosshairsTool.toolName);
        }
        for (const group of [toolGroupId, renderingToolsId]) {
          if (ToolGroupManager.getToolGroup(group)) ToolGroupManager.destroyToolGroup(group);
        }
        const engine = renderingEngine();
        for (const viewportId of [...viewportIds.values(), renderingId]) {
          if (engine.getViewport(viewportId)) engine.disableElement(viewportId);
        }
        giveBack();
      });
    };
    const fail = (error: unknown) => {
      if (closed || shut) return;
      console.error(error);
      // The views failed on a loaded volume: the next attempt (another layout, Try again) loads
      // it afresh rather than taking this one.
      const failed = volume;
      shutViews(() => failed?.discard());
      labelmapLayer.current?.geometry(target.id, null);
      const cause = failureCause(error);
      const code = error instanceof VolumeLoadError ? error.code : undefined;
      setStatus({
        kind: "error",
        // The browser refused a buffer before the scan's size was known.
        message: code === undefined && cause === "tooLarge" ? "memory" : errorOf(code),
        cause,
        size: error instanceof VolumeLoadError ? error.size : undefined,
      });
    };

    (async () => {
      await startCornerstone();
      if (closed) return;
      volume = await loadVolume(assets, read, volumeIndex, left.signal);
      if (closed) {
        volume.release();
        return;
      }
      reportVolumes.current(volume.volumes);
      const engine = renderingEngine();
      const viewports = new Map<string, VolumeViewport>();
      for (const [key, viewportId] of viewportIds) {
        const element = elements.current.get(key);
        if (!element) throw new Error(`no element for ${key}`);
        engine.enableElement({
          viewportId,
          element,
          type: Enums.ViewportType.ORTHOGRAPHIC,
          defaultOptions: {
            background: [0, 0, 0],
            orientation: (key === "plane" ? "axial" : key) as Enums.OrientationAxis,
          },
        });
        unfollow.push(followSize(element));
        // Cornerstone makes the element focusable and cancels every key typed into it; the
        // viewer's keys are the shell's shortcuts (spec §12).
        element.removeAttribute("tabindex");
        const viewport = engine.getViewport(viewportId) as VolumeViewport;
        viewports.set(key, viewport);
        // The Zoom tool's click zooms in (Alt or Shift: out) around the clicked point.
        unfollow.push(
          listenClickZoom(viewport, () => toolRef.current === "zoom" && !armed.current),
        );
      }
      let rendering: Types.IVolumeViewport | undefined;
      if (threeD) {
        const element = renderingElement.current;
        if (!element) throw new Error("no element for the volume rendering");
        engine.enableElement({
          viewportId: renderingId,
          element,
          type: Enums.ViewportType.VOLUME_3D,
          defaultOptions: { background: [0, 0, 0], orientation: Enums.OrientationAxis.CORONAL },
        });
        element.removeAttribute("tabindex");
        unfollow.push(followSize(element));
        rendering = engine.getViewport(renderingId) as Types.IVolumeViewport;
      }
      await setVolumesForViewports(
        engine,
        [{ volumeId: volume.volumeId }],
        [...viewportIds.values(), ...(rendering ? [renderingId] : [])],
      );
      if (closed) return;
      if (rendering) {
        const renderingTools = ToolGroupManager.createToolGroup(renderingToolsId);
        if (!renderingTools) throw new Error(`tool group ${renderingToolsId} exists`);
        for (const name of ["TrackballRotate", "Pan", "Zoom"]) renderingTools.addTool(name);
        renderingTools.addViewport(renderingId, engine.id);
        const { MouseBindings } = ToolsEnums;
        renderingTools.setToolActive("TrackballRotate", {
          bindings: [{ mouseButton: MouseBindings.Primary }],
        });
        renderingTools.setToolActive("Pan", {
          bindings: [{ mouseButton: MouseBindings.Auxiliary }],
        });
        renderingTools.setToolActive("Zoom", {
          bindings: [
            { mouseButton: MouseBindings.Secondary },
            { numTouchPoints: 2 },
            { mouseButton: MouseBindings.Wheel, modifierKey: ToolsEnums.KeyboardBindings.Ctrl },
          ],
        });
        listen(rendering.element, "contextmenu", (event) => event.preventDefault());
      }
      const { range } = volume;
      // Another volume of the same series in the same place: the views stay where they were.
      const carry = carried.current;
      carried.current = null;
      const keep = carry !== null && sameGeometry(carry.geometry, volume.geometry);
      for (const [key, viewport] of viewports) {
        const camera = keep ? carry.cameras.get(key) : undefined;
        if (camera) viewport.setCamera(camera);
      }
      if (keep && rendering && carry.renderingCamera) rendering.setCamera(carry.renderingCamera);
      // The address' view, once: the window of every plane and the first plane's slice.
      const opening = keep ? undefined : openingView.current;
      openingView.current = undefined;
      const openingWindow =
        opening?.window &&
        utilities.windowLevel.toLowHighRange(opening.window.width, opening.window.center);
      for (const viewport of viewports.values()) {
        if (openingWindow ?? range) viewport.setProperties({ voiRange: openingWindow ?? range });
        // Each view is a thin slab through the volume. Composited, the slab's one sample is not
        // fully opaque (the slice shows dimmer, by how the clipping planes fall); its maximum is
        // the slice's value itself.
        viewport.setBlendMode(Enums.BlendModes.MAXIMUM_INTENSITY_BLEND);
      }
      if (rendering) {
        // The scan in grey, in the slices' window (the owner's review of 9 November 2026: no
        // colour preset): it follows the window the reader sets on the planes. Alone (layout
        // `3d`), the file's range, a CT's bone window, else Cornerstone's own default.
        const view = rendering;
        const first = viewports.values().next().value;
        const bone = windowPresets("CT").find(({ id }) => id === "bone");
        const fallback =
          range ??
          (volume.hounsfield && bone
            ? utilities.windowLevel.toLowHighRange(bone.width, bone.center)
            : undefined);
        const grey = () => {
          const window =
            first?.getProperties()?.voiRange ?? fallback ?? view.getProperties()?.voiRange;
          if (window) showGrey(view, window);
        };
        grey();
        let frame = 0;
        if (first) {
          listen(first.element, Enums.Events.VOI_MODIFIED, () => {
            if (frame) return;
            frame = requestAnimationFrame(() => {
              frame = 0;
              grey();
              view.render();
            });
          });
        }
        unfollow.push(() => cancelAnimationFrame(frame));
        // A DICOM volume's own window is known once its slices are in.
        void volume.loaded.then(() => {
          if (closed) return;
          grey();
          view.render();
        });
        setRenderingView(view);
      }
      session.current = { volume, viewports, rendering, toolGroupId, current: keys[0] ?? "plane" };

      const toolGroup = ToolGroupManager.createToolGroup(toolGroupId);
      if (!toolGroup) throw new Error(`tool group ${toolGroupId} exists`);
      const planeOf = (viewportId: string) =>
        [...viewportIds].find(([, value]) => value === viewportId)?.[0] as Plane | undefined;
      if (mpr) {
        toolGroup.addTool(CrosshairsTool.toolName, {
          getReferenceLineColor: (viewportId: string) =>
            PLANE_COLORS[planeOf(viewportId) ?? "axial"],
          getReferenceLineSlabThicknessControlsOn: () => false,
        });
      }
      for (const name of ["WindowLevel", "Pan", "Zoom", "StackScroll"]) toolGroup.addTool(name);
      for (const viewportId of viewportIds.values()) toolGroup.addViewport(viewportId, engine.id);
      const { MouseBindings } = ToolsEnums;
      // The crosshairs are drawn only while they are the tool and no task's tool is armed (see
      // `crosshairsDrawn`); otherwise they stay disabled, as added.
      if (toolRef.current !== "crosshairs" || !armed.current) {
        toolGroup.setToolActive(TOOL_NAMES[toolRef.current], {
          bindings: [{ mouseButton: MouseBindings.Primary }],
        });
      }
      toolGroup.setToolActive("Pan", { bindings: [{ mouseButton: MouseBindings.Auxiliary }] });
      // Two fingers pinch to zoom and move to pan (Cornerstone's Zoom tool pans with them).
      // Ctrl+wheel zooms whatever tool holds the primary button; the plain wheel scrolls.
      toolGroup.setToolActive("Zoom", {
        bindings: [
          { mouseButton: MouseBindings.Secondary },
          { numTouchPoints: 2 },
          { mouseButton: MouseBindings.Wheel, modifierKey: ToolsEnums.KeyboardBindings.Ctrl },
        ],
      });
      toolGroup.setToolActive("StackScroll", { bindings: [{ mouseButton: MouseBindings.Wheel }] });
      if (viewports.size > 1) {
        const voiSync = synchronizers.createVOISynchronizer(syncId, {
          syncInvertState: false,
          syncColormap: false,
        });
        for (const viewportId of viewportIds.values()) {
          voiSync.add({ renderingEngineId: engine.id, viewportId });
        }
      }

      // Linked navigation: where the user moves this viewer, the other cells follow; where they
      // move, this viewer follows without echoing it back.
      let following = false;
      const slices = new Map<string, number>();
      const sliceOf = (viewport: VolumeViewport) => {
        const { focalPoint, viewPlaneNormal } = viewport.getCamera();
        return focalPoint && viewPlaneNormal ? dot(focalPoint, viewPlaneNormal) : 0;
      };
      // A stack without patient geometry sends no point; a volume does not follow it by index.
      const joined = link?.join((point) => {
        if (!point) return;
        following = true;
        try {
          for (const viewport of viewports.values()) sliceThrough(viewport, point);
        } finally {
          following = false;
        }
        for (const [key, viewport] of viewports) slices.set(key, sliceOf(viewport));
      });
      leave = () => joined?.leave();

      /** Tells the workspace which image (DICOM slice) of the open series is on screen. */
      const loaded = volume;
      const publish = (viewport: VolumeViewport) => {
        const assetId = order && imageOf(viewport, loaded.geometry, order);
        if (assetId) shapeLayerRef.current?.onImage?.(target.id, assetId);
      };

      // The smallest voxel side, for the switch to nearest-neighbour sampling.
      const spacing = Math.min(
        ...(viewports.values().next().value?.getImageData()?.spacing ?? [1]),
      );
      const update = (key: string) => {
        const viewport = viewports.get(key);
        if (!viewport) return;
        const camera = viewport.getCamera();
        // World millimetres per CSS pixel along the canvas' vertical.
        const [a, b] = [viewport.canvasToWorld([0, 0]), viewport.canvasToWorld([0, 1])];
        const mmPerPixel = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
        const interpolationType =
          spacing / mmPerPixel >= NEAREST_FROM
            ? Enums.InterpolationType.NEAREST
            : Enums.InterpolationType.LINEAR;
        if (viewport.getProperties()?.interpolationType !== interpolationType) {
          viewport.setProperties({ interpolationType });
          viewport.render();
        }
        const range = viewport.getProperties()?.voiRange;
        const window = range && utilities.windowLevel.toWindowLevel(range.lower, range.upper);
        const element = elements.current.get(key);
        const data = viewport.getImageData();
        const thickness =
          data && camera.viewPlaneNormal
            ? sliceThickness(data.direction, data.spacing, camera.viewPlaneNormal)
            : undefined;
        const zoom = zoomPercent(spacing, mmPerPixel);
        // Read now, not when React applies the update: the views may be gone by then.
        const overlay = {
          index: viewport.getSliceIndex(),
          count: viewport.getNumberOfSlices(),
          voi: window && {
            width: Math.round(window.windowWidth),
            center: Math.round(window.windowCenter),
          },
          scale: scaleBar(mmPerPixel, (element?.clientWidth ?? 0) / 4),
          camera: shownCamera(viewport),
          ...(thickness !== undefined && { thickness }),
          ...(zoom !== undefined && { zoom }),
          edges:
            camera.viewUp && camera.viewPlaneNormal
              ? edgeLabels(camera.viewUp as Vec3, camera.viewPlaneNormal as Vec3)
              : undefined,
        };
        setOverlays((previous) => ({
          ...previous,
          [key]: {
            plane: key === "plane" ? (previous[key]?.plane ?? "axial") : (key as Plane),
            ...overlay,
          },
        }));
      };

      for (const [key, viewport] of viewports) {
        const element = viewport.element;
        // The secondary button zooms.
        listen(element, "contextmenu", (event) => event.preventDefault());
        // The tools cancel mousedown, which would leave the focus where it was (say, in the
        // worklist, which keeps the arrow keys): pressing the image releases it.
        listen(element, "pointerdown", () => {
          releaseFocus(element);
          if (session.current) session.current.current = key;
        });
        listen(element, "pointerenter", () => {
          if (session.current) session.current.current = key;
        });
        listen(element, Enums.Events.CAMERA_MODIFIED, () => {
          update(key);
          publish(viewport);
          if (following || !joined) return;
          const slice = sliceOf(viewport);
          if (Math.abs(slice - (slices.get(key) ?? slice)) > 1e-3) {
            if (mpr) {
              // The three planes publish where they meet: the crosshairs' centre, whether they
              // are drawn or not (they are only while they are the tool).
              const point = planesMeet(viewports.values());
              if (point) joined.navigate([...point] as WorldPoint);
            } else {
              const { focalPoint } = viewport.getCamera();
              const fraction = stackFraction(
                viewport.getSliceIndex(),
                viewport.getNumberOfSlices(),
              );
              if (focalPoint) joined.navigate(focalPoint, fraction);
            }
          }
          slices.set(key, slice);
        });
        listen(element, Enums.Events.VOI_MODIFIED, () => update(key));
        slices.set(key, sliceOf(viewport));
      }
      listen(eventTarget, Enums.Events.IMAGE_LOAD_ERROR, ((event: CustomEvent) => {
        const imageId = String(event.detail?.imageId ?? "");
        if (assets.some(({ id }) => imageId.startsWith(`ygg:${id}`))) {
          setLoadFailed(true);
          setLoadCause(failureCause(event.detail?.error));
        }
      }) as EventListener);

      const main = keys[0] === undefined ? undefined : viewports.get(keys[0]);
      if (main && opening?.slice !== undefined && opening.slice <= main.getNumberOfSlices()) {
        await utilities.jumpToSlice(main.element, { imageIndex: opening.slice - 1 });
        if (closed) return;
      }
      // The address' zoom and pan, on the first plane.
      if (main && opening) applyCamera(main, opening);
      // The first drawing puts the voxels on the graphics card: without memory for them there, the
      // views would stay black and say nothing. A context lost later leaves them black as well.
      const { volumeId: drawnId, size } = volume;
      const checkTexture = () => {
        if (closed || shut || !textureFailed(drawnId)) return;
        fail(new VolumeLoadError("memory", size));
      };
      for (const viewport of [...viewports.values(), ...(rendering ? [rendering] : [])]) {
        const { element } = viewport;
        const drawn = () => {
          element.removeEventListener(Enums.Events.IMAGE_RENDERED, drawn);
          checkTexture();
        };
        listen(element, Enums.Events.IMAGE_RENDERED, drawn);
      }
      listen(eventTarget, Enums.Events.WEBGL_CONTEXT_LOST, checkTexture);
      for (const viewport of viewports.values()) viewport.render();
      rendering?.render();
      for (const key of viewports.keys()) update(key);
      for (const viewport of viewports.values()) publish(viewport);
      setStatus({ kind: "ready", modality: volume.modality, hounsfield: volume.hounsfield });
      // Annotations lie on the series' geometry: volume 0's when it holds several (§7).
      const geometry = canonical === undefined ? volume.geometry : canonical;
      const shown = {
        hounsfield: volume.hounsfield,
        volumeId: volume.volumeId,
        span: volume.span,
      };
      setShapeViews(
        new Map(
          [...viewports].map(([key, viewport]): [string, ShapeView] => [
            key,
            {
              name: key,
              viewport,
              image: () => null,
              goTo: (world: Vec3) => {
                sliceThrough(viewport, world);
                return true;
              },
              patient: true,
              sliced: true,
              volume: () => geometry,
              // Probes and ROI statistics read the volume shown, every smallest spacing.
              values: () => ({
                unit: shown.hounsfield ? "HU" : "1",
                world: {
                  at: (world: Vec3) => sampleVolume(shown.volumeId, world),
                  step: Math.min(...(geometry?.spacing ?? [1])),
                },
                span: shown.span(),
              }),
              half: () => {
                // A volume dropped from the cache (the keys locked) leaves the viewport no data
                // while React still renders the overlays once more.
                let data: ReturnType<typeof viewport.getImageData> | undefined;
                try {
                  data = viewport.getImageData();
                } catch {
                  return 0.5;
                }
                const normal = viewport.getCamera().viewPlaneNormal;
                if (!data || !normal) return 0.5;
                return utilities.getSpacingInNormalDirection(data, normal) / 2;
              },
            },
          ]),
        ),
      );
      exposeVolume(target.id, rendering ? new Map([...viewports, ["3d", rendering]]) : viewports);
      const { volumeId } = volume;
      setSampler(() => (world: Vec3) => sampleVolume(volumeId, world));
      labelmapLayer.current?.geometry(target.id, geometry);
      const taken = volume;
      void volume.loaded.then(async () => {
        // Slices another viewer of this volume failed to load are requested again.
        const missing = taken.refetch?.();
        if (missing) await missing;
        if (closed) return;
        setComplete(true);
        if (missing) for (const viewport of viewports.values()) viewport.render();
      });
    })().catch(fail);

    return () => {
      closed = true;
      left.abort();
      const open = session.current;
      if (open) {
        carried.current = {
          geometry: open.volume.geometry,
          cameras: new Map(
            [...open.viewports].map(([key, viewport]) => [key, viewport.getCamera()]),
          ),
          renderingCamera: open.rendering?.getCamera(),
        };
      }
      shutViews(() => volume?.release());
    };
  }, [target.id, assets, read, layout, link, order, volumeIndex, canonical]);

  const ready = status.kind === "ready";
  // The view as the reader moves (the address keeps it): the first plane's slice and the window.
  const reportView = useRef(onView);
  reportView.current = onView;
  const mainOverlay = keys[0] === undefined ? undefined : overlays[keys[0]];
  const mainSlice = mainOverlay?.index;
  const mainWidth = mainOverlay?.voi?.width;
  const mainCenter = mainOverlay?.voi?.center;
  const mainZoom = mainOverlay?.camera?.zoom;
  const [mainPanX, mainPanY] = mainOverlay?.camera?.pan ?? [];
  useEffect(() => {
    if (!ready || mainSlice === undefined) return;
    // The window as the view has it, not as the overlay rounds it: the address opens on the
    // same range again.
    const main = keys[0] === undefined ? undefined : session.current?.viewports.get(keys[0]);
    const range = main?.getProperties()?.voiRange;
    const window = range
      ? exactWindow(range)
      : mainWidth !== undefined && mainCenter !== undefined
        ? { width: mainWidth, center: mainCenter }
        : undefined;
    reportView.current?.({
      slice: mainSlice + 1,
      ...(window && { window }),
      ...(mainZoom !== undefined && { zoom: mainZoom }),
      ...(mainPanX !== undefined &&
        mainPanY !== undefined && { pan: [mainPanX, mainPanY] as const }),
    });
  }, [ready, mainSlice, mainWidth, mainCenter, mainZoom, mainPanX, mainPanY]);
  // The slab (a projection through a thickness) of the slice views, kept across layouts.
  // Views no slab ever touched keep Cornerstone's own rendering (a reset slab thickness is not
  // the default one: it samples a thicker slice).
  const slabbed = useRef(false);
  useEffect(() => {
    const current = session.current;
    if (!ready || !current) return;
    if (!slab && !slabbed.current) return;
    slabbed.current = slab !== null;
    const blend = slab
      ? {
          mip: Enums.BlendModes.MAXIMUM_INTENSITY_BLEND,
          minip: Enums.BlendModes.MINIMUM_INTENSITY_BLEND,
          mean: Enums.BlendModes.AVERAGE_INTENSITY_BLEND,
        }[slab.mode]
      : Enums.BlendModes.COMPOSITE;
    for (const viewport of current.viewports.values()) {
      viewport.setBlendMode(blend);
      if (slab) viewport.setSlabThickness(slab.thickness);
      else viewport.resetSlabThickness();
      viewport.render();
    }
  }, [ready, slab]);
  /**
   * Try again: when the views are up and only some slices failed, only those are requested
   * again (the others stay); otherwise the views open afresh.
   */
  const retry = useCallback(() => {
    const current = session.current;
    const missing = loadFailed ? current?.volume.refetch?.() : undefined;
    if (!current || !missing) {
      onRetry();
      return;
    }
    setLoadFailed(false);
    setLoadCause(undefined);
    setComplete(false);
    void missing.then(() => {
      if (session.current !== current) return;
      setComplete(true);
      for (const viewport of current.viewports.values()) viewport.render();
    });
  }, [loadFailed, onRetry]);
  // A load that failed is tried again by itself once the connection is back.
  const failedLoad = (status.kind === "error" && status.message === "failed") || loadFailed;
  useEffect(() => {
    if (!failedLoad) return;
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [failedLoad, retry]);

  // The rendering shows the scan in grey and the shown masks of the series as surfaces (the
  // owner's review of 10 November 2026: the scan always shows, there is no toggle).
  useRenderingSurfaces(renderingView, target.id, labelmaps, (surfaces) =>
    exposeRenderingSurfaces(target.id, surfaces && (() => surfaces.drawn)),
  );
  const controls = ready && active;

  // The workspace asks for an image of the open series (the task panel's choice): show its slice.
  const requested = order?.includes(shapeLayer?.image ?? "") ? shapeLayer?.image : undefined;
  useEffect(() => {
    const current = session.current;
    if (!ready || !requested || !order || !current) return;
    const { geometry } = current.volume;
    const k = order.indexOf(requested);
    for (const viewport of current.viewports.values()) {
      if (
        !acquisitionView(viewport, geometry) ||
        imageOf(viewport, geometry, order) === requested
      ) {
        continue;
      }
      sliceThrough(viewport, [...indexToWorld(geometry, [0, 0, k])] as WorldPoint);
    }
  }, [ready, requested, order]);

  // Choosing one of the viewer's tools puts down the task's tool that held the primary button.
  const selectTool = (next: Tool) => {
    annotationTool?.disarm();
    const current = session.current;
    const toolGroup = current ? ToolGroupManager.getToolGroup(current.toolGroupId) : undefined;
    if (!toolGroup) return;
    const primary = { mouseButton: ToolsEnums.MouseBindings.Primary };
    // Only the primary button changes hands: pan and zoom keep their own buttons. The crosshairs
    // are drawn only while they are the tool: put down, they go (and come back where the planes
    // meet, so no view moves).
    if (tool === "crosshairs") toolGroup.setToolDisabled(TOOL_NAMES.crosshairs);
    else toolGroup.setToolPassive(TOOL_NAMES[tool], { removeAllBindings: [primary] });
    toolGroup.setToolActive(TOOL_NAMES[next], { bindings: [primary] });
    setTool(next);
  };

  // While a task's tool holds the primary button (the brush, a shape tool), the crosshairs are
  // not drawn either; put down, they come back if they are the tool. A brush stroke still moves
  // the other planes through it (`followStroke`), without them.
  const crosshairsDrawn = ready && mpr && tool === "crosshairs" && annotationTool === null;
  useEffect(() => {
    const current = session.current;
    const toolGroup = current ? ToolGroupManager.getToolGroup(current.toolGroupId) : undefined;
    const name = TOOL_NAMES.crosshairs;
    if (!toolGroup?.hasTool(name)) return;
    // A tool added and never set has no mode: it is not drawn.
    const mode = toolGroup.getToolOptions(name)?.mode;
    const drawn = mode !== undefined && mode !== ToolsEnums.ToolModes.Disabled;
    if (crosshairsDrawn && !drawn) {
      toolGroup.setToolActive(name, {
        bindings: [{ mouseButton: ToolsEnums.MouseBindings.Primary }],
      });
    } else if (!crosshairsDrawn && drawn) {
      toolGroup.setToolDisabled(name);
    }
  }, [crosshairsDrawn]);

  /**
   * Applies a view change to every viewport (and `toRendering` to the volume rendering) and
   * records it on the undo stack.
   */
  const change = (
    label: string,
    apply: (viewport: VolumeViewport) => void,
    {
      camera = false,
      toRendering,
    }: { camera?: boolean; toRendering?: (rendering: Types.IVolumeViewport) => void } = {},
  ) => {
    const current = session.current;
    if (!current) return;
    const viewports = [...current.viewports.values()];
    const { rendering } = current;
    const capture = (): ViewState => ({
      cameras: camera ? viewports.map((viewport) => viewport.getCamera()) : undefined,
      renderingCamera: camera ? rendering?.getCamera() : undefined,
      vois: viewports.map((viewport) => viewport.getProperties()?.voiRange),
    });
    const restore = (state: ViewState) => {
      if (session.current !== current) return;
      viewports.forEach((viewport, index) => {
        const savedCamera = state.cameras?.[index];
        const voiRange = state.vois[index];
        if (savedCamera) viewport.setCamera(savedCamera);
        if (voiRange) viewport.setProperties({ voiRange });
        viewport.render();
      });
      if (rendering && state.renderingCamera) {
        rendering.setCamera(state.renderingCamera);
        rendering.render();
      }
    };
    const before = capture();
    for (const viewport of viewports) {
      apply(viewport);
      viewport.render();
    }
    if (rendering && toRendering) {
      toRendering(rendering);
      rendering.render();
    }
    const after = capture();
    undo.push({ label, undo: () => restore(before), redo: () => restore(after) });
  };

  /** The preset last chosen, with the window it set: selected while the views keep it. */
  const [chosen, setChosen] = useState<{ id: string; window: ShownWindow } | null>(null);
  const applyPreset = (preset: WindowPreset | null) => {
    const id = preset?.id ?? IMAGE_WINDOW;
    const range = session.current?.volume.range;
    change(intl.formatMessage(windowChange, { preset: presetName(intl, id) }), (viewport) => {
      if (preset) {
        viewport.setProperties({
          voiRange: utilities.windowLevel.toLowHighRange(preset.width, preset.center),
        });
      } else if (range) viewport.setProperties({ voiRange: range });
      else viewport.resetProperties();
    });
    const voi = session.current?.viewports.values().next().value?.getProperties()?.voiRange;
    const window = voi && utilities.windowLevel.toWindowLevel(voi.lower, voi.upper);
    setChosen(
      window
        ? {
            id,
            window: {
              width: Math.round(window.windowWidth),
              center: Math.round(window.windowCenter),
            },
          }
        : null,
    );
  };

  // Invert: the grey scale the other way round in every plane (not a 3D rendering's colours).
  const [inverted, setInverted] = useState(false);
  const invert = (next: boolean) => {
    const current = session.current;
    if (!current) return;
    for (const viewport of current.viewports.values()) {
      viewport.setProperties({ invert: next });
      viewport.render();
    }
    setInverted(next);
  };

  const resetView = () => {
    if (inverted) invert(false);
    change(
      intl.formatMessage(messages.reset),
      (viewport) => {
        viewport.resetCamera();
        const range = session.current?.volume.range;
        if (range) viewport.setProperties({ voiRange: range });
        else viewport.resetProperties();
      },
      { camera: true, toRendering: (rendering) => rendering.resetCamera() },
    );
  };

  /** A stroke in view `painted`: the other planes move through it, so they show it. */
  const followStroke = (centre: Vec3, painted: string) => {
    for (const [key, viewport] of session.current?.viewports ?? []) {
      if (key !== painted) sliceThrough(viewport, [...centre] as WorldPoint);
    }
  };

  const showPlane = (next: Plane) => {
    const viewport = session.current?.viewports.get("plane");
    if (!viewport) return;
    viewport.setOrientation(next as Enums.OrientationAxis);
    viewport.render();
    setPlane(next);
    setOverlays((previous) => {
      const overlay = previous.plane;
      return overlay ? { ...previous, plane: { ...overlay, plane: next } } : previous;
    });
  };

  // A view the host drives (a replay): each request once, on this series. The plane across the
  // index axis held fixed (one plane), every plane through the voxel, the window, and a zoom that
  // shows `size` voxels around it. Not on the undo stack: the reader did not move.
  const follow = useFollowView();
  const followed = follow?.seriesId === target.id ? follow : null;
  useEffect(() => {
    const current = session.current;
    if (!ready || !followed || !current) return;
    const geometry = canonical ?? current.volume.geometry;
    const world = indexToWorld(geometry, [...followed.center] as Vec3);
    const { axis, size } = followed;
    const across = axis === null ? undefined : geometry.direction[axis];
    if (across && current.viewports.has("plane")) {
      const next = planeAcross(across);
      if (next !== plane) showPlane(next);
    }
    const spacing = Math.max(...geometry.spacing.filter((_, a) => a !== axis));
    for (const viewport of current.viewports.values()) {
      if (size === null || !(size > 0)) {
        sliceThrough(viewport, [...world] as WorldPoint);
      } else {
        centreOn(viewport, world);
        // The region fits the view's shorter side, with a margin.
        const { clientWidth: width, clientHeight: height } = viewport.element;
        const taller = width > 0 && height > width ? height / width : 1;
        viewport.setCamera({ parallelScale: ((size * spacing) / 2) * 1.1 * taller });
      }
      if (followed.window) viewport.setProperties({ voiRange: { ...followed.window } });
      viewport.render();
    }
  }, [ready, followed?.nonce, followed?.seriesId]);

  const step = (delta: number) => {
    const current = session.current;
    const viewport = current?.viewports.get(current.current);
    // The class's declared type misses members of the viewport union `scroll` takes.
    const scrollable = viewport as unknown as Parameters<typeof utilities.scroll>[0] | undefined;
    if (scrollable) void utilities.scroll(scrollable, { delta });
  };

  const group = intl.formatMessage(messages.group);
  const viewKey = useViewKey();
  const shortcut = (id: string, keys: string, label: string, run: () => void) =>
    controls ? { id: `volume.${id}`, keys, label, group, run } : null;
  /** A shortcut of the views of slices, which `3d` has none of. */
  const sliceShortcut = (id: string, keys: string, label: string, run: () => void) =>
    slices ? shortcut(id, keys, label, run) : null;
  // Jumps through the slices of the view under the pointer; fallbacks, so Page Up and Down still
  // pick the volume of a series of several, and a video's keys win.
  const jump = (id: string, keys: string, label: string, delta: number) => {
    const found = sliceShortcut(id, keys, label, () => step(delta));
    return found && { ...found, fallback: true };
  };
  useShortcut(jump("first", "home", intl.formatMessage(messages.first), -1_000_000));
  useShortcut(jump("last", "end", intl.formatMessage(messages.last), 1_000_000));
  useShortcut(jump("back-10", "pageup", intl.formatMessage(messages.back10), -10));
  useShortcut(jump("forward-10", "pagedown", intl.formatMessage(messages.forward10), 10));
  useShortcut(
    mpr
      ? shortcut("crosshairs", "x", intl.formatMessage(messages.crosshairs), () =>
          selectTool("crosshairs"),
        )
      : null,
  );
  useShortcut(
    sliceShortcut("window-level", "w", intl.formatMessage(messages.windowLevel), () =>
      selectTool("window-level"),
    ),
  );
  useShortcut(sliceShortcut("pan", "h", intl.formatMessage(messages.pan), () => selectTool("pan")));
  useShortcut(
    sliceShortcut("zoom", "z", intl.formatMessage(messages.zoom), () => selectTool("zoom")),
  );
  useShortcut(shortcut("reset", "r", intl.formatMessage(messages.reset), resetView));
  // While the selected shape is on screen with no tool armed, the arrow keys move it.
  useShortcut(
    editingShape
      ? null
      : sliceShortcut("previous", "arrowup", intl.formatMessage(messages.previous), () => step(-1)),
  );
  useShortcut(
    editingShape
      ? null
      : sliceShortcut("next", "arrowdown", intl.formatMessage(messages.next), () => step(1)),
  );
  useShortcut(
    mpr
      ? null
      : sliceShortcut("axial", "a", intl.formatMessage(planeNames.axial), () => showPlane("axial")),
  );
  useShortcut(
    mpr
      ? null
      : // In annotation mode S arms smart segment: the plane's key moves under Alt there.
        sliceShortcut("sagittal", viewKey("s"), intl.formatMessage(planeNames.sagittal), () =>
          showPlane("sagittal"),
        ),
  );
  useShortcut(
    mpr
      ? null
      : sliceShortcut("coronal", "c", intl.formatMessage(planeNames.coronal), () =>
          showPlane("coronal"),
        ),
  );

  // CT window presets are in Hounsfield units: they apply to a volume whose values are.
  const presets = windowPresets(status.kind === "ready" && status.hounsfield ? "CT" : undefined);
  const shownWindow = overlays[keys[0] ?? ""]?.voi;
  useImageKeys({
    enabled: controls && slices,
    group,
    presets: presets.length > 0 || shownWindow ? presets : null,
    onApply: applyPreset,
    invert: () => invert(!inverted),
  });
  // The crosshairs stay in the toolbar (disabled) in one plane and 3D: a layout switch does not
  // move the buttons after them from under the pointer.
  const tools: [Tool, typeof Contrast, keyof typeof messages, string][] = [
    ["crosshairs", Crosshair, "crosshairs", "X"],
    ["window-level", Contrast, "windowLevel", "W"],
    ["pan", Hand, "pan", "H"],
    ["zoom", ZoomIn, "zoom", "Z"],
  ];

  return (
    <div
      ref={root}
      className={cn(
        "absolute inset-0 grid",
        mpr && "grid-cols-2 grid-rows-2 gap-px bg-ink-900",
        // Until the first image, only the spinner: no pane borders, crosshairs or overlays.
        status.kind === "loading" && `bg-black ${LOADING_ONLY}`,
        // A tall, narrow viewer (a tablet in portrait, beside the task panel): the axial plane
        // across the top, the other two below, rather than three thin columns of image.
        tall && "grid-rows-[3fr_2fr]",
      )}
      data-tall={tall || undefined}
      data-guide="volume-viewer"
      data-layout={layout}
      data-state={status.kind}
      data-loaded={complete}
      data-volume={volumeIndex}
    >
      {selector}
      {controls && slices && (
        <ToolbarGroup
          label={intl.formatMessage(messages.tools)}
          section="navigate"
          data-guide="volume-tools"
        >
          {/* A task's tool holds the primary button: none of these is selected meanwhile, and
              choosing one puts it down. */}
          <ToggleButtonGroup
            aria-label={intl.formatMessage(messages.tools)}
            selectionMode="single"
            selectedKeys={annotationTool ? [] : [tool]}
            onSelectionChange={(selected) => {
              const [next] = selected;
              if (typeof next !== "string") return;
              selectTool(next as Tool);
            }}
            className={TOOL_SET_CLASSES}
          >
            {tools.map(([id, Icon, label, key]) => (
              <ToolButton
                key={id}
                id={id}
                icon={Icon}
                label={intl.formatMessage(messages[label])}
                keys={key}
                isDisabled={id === "crosshairs" && !mpr}
                {...(id === "zoom" && { note: intl.formatMessage(messages.zoomNote) })}
                data-guide={`volume-tool-${id}`}
              />
            ))}
          </ToggleButtonGroup>
        </ToolbarGroup>
      )}
      {/* The plane shown, in one plane: with the layouts, in the toolbar's Layout entry. */}
      {controls && slices && !mpr && (
        <LayoutOptions
          label={intl.formatMessage(messages.planes)}
          icon={Square}
          value={intl.formatMessage(planeNames[plane])}
          data-guide="volume-plane-picker"
        >
          <ToggleButtonGroup
            aria-label={intl.formatMessage(messages.planes)}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[plane]}
            onSelectionChange={(selected) => {
              const [next] = selected;
              if (typeof next === "string" && next !== plane) showPlane(next as Plane);
            }}
            className={TOOL_SET_CLASSES}
            data-guide="volume-planes"
          >
            {PLANES.map((id) => (
              <ToolButton
                key={id}
                id={id}
                icon={Square}
                label={intl.formatMessage(planeNames[id])}
                shortcut={`volume.${id}`}
                data-guide={`volume-plane-${id}`}
              />
            ))}
          </ToggleButtonGroup>
        </LayoutOptions>
      )}
      {/* One entry for what the image looks like: the window presets, the slab, Invert and the
          texts over the image, each by its name and key. */}
      {controls && (
        <ToolbarGroup
          label={intl.formatMessage(messages.image)}
          section="view"
          data-guide="volume-image"
        >
          <ToolPopover
            icon={IMAGE_ICON}
            label={intl.formatMessage(messages.image)}
            active={slices && (inverted || slab !== null)}
            data-guide="volume-image-menu"
          >
            {slices && (
              <>
                <WindowPresetButtons
                  presets={presets}
                  selected={appliedPreset(presets, shownWindow, chosen)}
                  shown={shownWindow}
                  onApply={applyPreset}
                  guide="volume"
                />
                <SlabButton slab={slab} onChange={setSlab} />
                <InvertButton inverted={inverted} onChange={invert} guide="volume" />
              </>
            )}
            <DetailsButton />
          </ToolPopover>
        </ToolbarGroup>
      )}
      {controls && (
        <ToolbarGroup label={intl.formatMessage(messages.reset)} section="reset">
          <ToolAction
            icon={RotateCcw}
            label={intl.formatMessage(messages.reset)}
            shortcut="volume.reset"
            onPress={resetView}
            data-guide="volume-reset"
          />
        </ToolbarGroup>
      )}
      {keys.map((key) => (
        <section
          key={key}
          aria-label={intl.formatMessage(
            planeNames[overlays[key]?.plane ?? (key === "plane" ? plane : (key as Plane))],
          )}
          className={cn(
            // A size container: a narrow view drops its window and scale texts (`Overlays`).
            "@container relative min-h-0 min-w-0 bg-black outline-none focus-visible:focus-ring focus-visible:outline-offset-[-2px]",
            // Its details show while the pointer is over it or it has the keyboard focus.
            OVERLAY_VIEW,
            mpr && !threeD && key === "axial" && (tall ? "col-span-2" : "row-span-2"),
          )}
          // Focusable: the focused view is the current one, which the arrow keys and the other
          // viewer keys (the shell's shortcuts) act on (spec §12).
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the viewport takes the keyboard focus
          tabIndex={0}
          onFocus={() => {
            if (session.current) session.current.current = key;
          }}
          data-guide={`volume-${key}`}
        >
          {/* Cornerstone draws into this element and sets its inline cursor; over the image the
              cursor is a crosshair (spec §12). */}
          <div
            ref={(element) => {
              if (element) elements.current.set(key, element);
              else elements.current.delete(key);
            }}
            // Named for screen readers: the slice on screen (the view names the plane).
            role="img"
            aria-label={
              overlays[key]
                ? intl.formatMessage(position, {
                    index: (overlays[key]?.index ?? 0) + 1,
                    count: overlays[key]?.count ?? 0,
                  })
                : intl.formatMessage(planeNames[key === "plane" ? plane : (key as Plane)])
            }
            // A volume that failed shows its message alone: no black field crossed by the
            // crosshair lines of views with nothing to show.
            className={cn(
              "absolute inset-0 [&_canvas]:cursor-crosshair",
              status.kind === "error" && "invisible",
            )}
            data-guide="volume-canvas"
          />
          <LabelmapOverlay
            view={shapeViews.get(key) ?? null}
            seriesId={target.id}
            sample={sampler}
            onStroke={followStroke}
          />
          <ShapeOverlay
            view={shapeViews.get(key) ?? null}
            seriesId={target.id}
            assets={assets}
            drafts={drafts}
          />
          <AssistOverlay view={shapeViews.get(key) ?? null} seriesId={target.id} />
          {ready && overlays[key] && <Overlays overlay={overlays[key]} slab={slab} />}
        </section>
      ))}
      <ShapeKeys seriesId={target.id} drafts={drafts} enabled={controls} />
      {threeD && (
        <section
          aria-label={intl.formatMessage(messages.rendering)}
          className={`${OVERLAY_VIEW} relative min-h-0 min-w-0 bg-black`}
          data-guide="volume-3d"
        >
          <div
            ref={renderingElement}
            className="absolute inset-0 [&_canvas]:cursor-grab"
            data-guide="volume-canvas"
          />
          {/* The view's name is a detail: the rendering alone until the pointer is over it. */}
          {ready && (
            <OverlayDetail className={`${OVERLAY_TEXT} end-2 top-2`} data-guide="volume-3d-name">
              {intl.formatMessage(messages.rendering)}
            </OverlayDetail>
          )}
        </section>
      )}
      {ready && loadFailed && (
        <p
          role="alert"
          className="absolute inset-x-0 top-0 bg-surface px-3 py-1 text-sm text-warn-fg"
          data-guide="volume-load-failed"
        >
          {intl.formatMessage(messages.someFailed)}
          {loadCause && ` ${intl.formatMessage(causeMessages[loadCause])}`}{" "}
          <Button variant="ghost" className="ms-2" onPress={retry}>
            {intl.formatMessage(messages.retry)}
          </Button>
        </p>
      )}
      {ready && !complete && (
        <p
          role="status"
          className="pointer-events-none absolute inset-x-0 bottom-8 text-center text-xs text-white/85 [text-shadow:0_0_2px_black]"
          data-guide="volume-streaming"
        >
          {intl.formatMessage(messages.streaming)}
        </p>
      )}
      {status.kind === "loading" && (
        <ViewerSpinner
          label={intl.formatMessage(messages.loading)}
          className="pointer-events-none absolute inset-0"
        />
      )}
      {status.kind === "error" && (
        <Note
          alert
          {...((status.message === "failed" || status.message === "memory") && {
            action: <Button onPress={onRetry}>{intl.formatMessage(messages.retry)}</Button>,
          })}
        >
          {[
            status.message === "tooWide"
              ? intl.formatMessage(tooWideMessage, { limit: maxVolumeSide() })
              : intl.formatMessage(messages[status.message]),
            status.size && sizeText(intl, status.size),
            status.message === "failed" && status.cause
              ? intl.formatMessage(causeMessages[status.cause])
              : "",
          ]
            .filter(Boolean)
            .join(" ")}
        </Note>
      )}
    </div>
  );
}

/** How much taller than wide the three planes' area is before the axial plane goes on top. */
export const TALL_RATIO = 1.25;

/**
 * Whether the three planes' area (`element`, while `enabled`) is tall and narrow, kept current as
 * it resizes: the planes then stack the axial plane above the other two. The layout stays the
 * one the manifest and the address chose; only its arrangement follows the room.
 */
function useTallPlanes(element: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [tall, setTall] = useState(false);
  useEffect(() => {
    const node = element.current;
    if (!enabled || !node || typeof ResizeObserver === "undefined") {
      setTall(false);
      return;
    }
    const observer = new SizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setTall(width > 0 && height > width * TALL_RATIO);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [element, enabled]);
  return tall;
}

/**
 * The corner texts a view narrower than 16rem leaves out (its container's width): the window, the
 * scale, the thickness and the zoom, which would run into the slice counter. The plane, the slice
 * and the orientation stay.
 */
const NARROW_HIDDEN = "@max-[16rem]:hidden";

/**
 * The texts over a plane (`overlayDetail.tsx`). Always there, small and muted: the orientation
 * letters, the slice (`45 / 89`) and the plane's cell in its colour. Details, shown on the pointer,
 * the keyboard focus, a change or the reader's choice: the plane's name, the thickness and the
 * zoom, the window and the scale bar.
 */
function Overlays({ overlay, slab }: { overlay: Overlay; slab: Slab | null }) {
  const intl = useIntl();
  const { plane, index, count, voi, scale, edges, zoom } = overlay;
  // A slab shows its own thickness, not the slices'.
  const thickness = slab?.thickness ?? overlay.thickness;
  const details = [
    thickness === undefined ? "" : intl.formatMessage(thicknessValue, { mm: thickness }),
    zoom === undefined ? "" : intl.formatMessage(zoomValue, { zoom }),
  ]
    .filter(Boolean)
    .join(" · ");
  const text = OVERLAY_TEXT;
  const planeName = intl.formatMessage(planeNames[plane]);
  const windowText = voi ? intl.formatMessage(windowValue, voi) : undefined;
  return (
    <>
      {/* The cell stays at the corner: the name appears before it, moving nothing. */}
      <div className={`${text} end-2 top-2 flex items-center gap-1.5`} data-guide="volume-plane">
        <OverlayDetail aria-hidden="true">{planeName}</OverlayDetail>
        <span
          role="img"
          aria-label={planeName}
          title={planeName}
          className="block size-2 opacity-90 [box-shadow:0_0_0_1px_rgb(0_0_0/0.5)]"
          style={{ backgroundColor: PLANE_COLORS[plane] }}
          data-guide="volume-plane-cell"
        />
      </div>
      <div className={`${text} start-2 bottom-2 flex max-w-[calc(50%-0.75rem)] flex-col`}>
        {details && (
          <OverlayDetail
            value={details}
            className={`${NARROW_HIDDEN} truncate`}
            data-guide="volume-details"
          >
            {details}
          </OverlayDetail>
        )}
        <OverlayPosition
          label={intl.formatMessage(position, { index: index + 1, count })}
          index={index + 1}
          count={count}
          data-guide="volume-position"
        />
      </div>
      {windowText && (
        <OverlayDetail
          value={windowText}
          className={`${text} ${NARROW_HIDDEN} end-2 bottom-2 max-w-[calc(50%-0.75rem)] truncate`}
          data-guide="volume-voi"
        >
          {windowText}
        </OverlayDetail>
      )}
      {scale && (
        <OverlayDetail
          value={`${scale.mm}:${Math.round(scale.pixels)}`}
          className={`${text} ${NARROW_HIDDEN} bottom-8 end-2 flex flex-col items-end gap-0.5`}
          data-guide="volume-scale"
        >
          <span>{intl.formatMessage(scaleValue, { mm: scale.mm })}</span>
          <span
            className="block h-1.5 border-x border-b border-white/85 [filter:drop-shadow(0_0_1px_black)]"
            style={{ width: `${scale.pixels}px` }}
          />
        </OverlayDetail>
      )}
      {edges &&
        (
          [
            // Beside the crosshair lines, which run through the middle of each edge.
            ["top", "left-[calc(50%+0.375rem)] top-2"], // rtl: physical
            ["bottom", "left-[calc(50%+0.375rem)] bottom-2"], // rtl: physical
            ["left", "top-[calc(50%+0.375rem)] left-2"], // rtl: physical
            ["right", "top-[calc(50%+0.375rem)] right-2"], // rtl: physical
          ] as const
        ).map(([edge, place]) => (
          <span
            key={edge}
            className={`${OVERLAY_QUIET} ${place}`}
            data-guide={`volume-orientation-${edge}`}
          >
            {edges[edge]}
          </span>
        ))}
    </>
  );
}

function Note({
  children,
  alert = false,
  action,
}: {
  children: string;
  alert?: boolean;
  /** A way out of the state the note describes (Try again). */
  action?: ReactNode;
}) {
  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center">
      <p
        role={alert ? "alert" : "status"}
        className="max-w-sm rounded-control bg-surface px-3 py-2 text-sm text-fg-muted"
      >
        {children}
      </p>
      {action && <div className="pointer-events-auto">{action}</div>}
    </div>
  );
}

/** The value of the voxel of a cached volume at a world position, if it lies inside. */
function sampleVolume(volumeId: string, world: Vec3): number | undefined {
  const loaded = cache.getVolume(volumeId);
  if (!loaded?.imageData) return undefined;
  const [i = -1, j = -1, k = -1] = utilities.transformWorldToIndex(loaded.imageData, [
    ...world,
  ] as Types.Point3) as number[];
  const [I, J, K] = loaded.dimensions;
  if (i < 0 || j < 0 || k < 0 || i >= I || j >= J || k >= K) return undefined;
  const value = loaded.voxelManager?.getAtIJK(i, j, k);
  return typeof value === "number" ? value : undefined;
}
