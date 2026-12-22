/**
 * What the toolbar's Image entry holds (spec §12): the window presets, each by its name and key,
 * the image's own window first and the one applied pressed; Invert; and whether the texts over the
 * image show all the time. Their names only, no window values: the numbers tell a reader nothing
 * (owner, 27 Nov 2026).
 */
import { utilities } from "@cornerstonejs/core";
import {
  TOOL_SET_CLASSES,
  ToolButton,
  ToolbarGroup,
  ToolCaption,
  ToolPopover,
  useShell,
  useShortcut,
} from "@yggdrasil/viewer-shell";
import {
  Bone,
  Brain,
  HeartPulse,
  type LucideIcon,
  ScanText,
  SunMedium,
  SunMoon,
  Wind,
} from "lucide-react";
import { defineMessages, type IntlShape, useIntl } from "react-intl";
import { setViewerDetails, useViewerDetails } from "./overlayDetail.tsx";
import type { WindowPreset } from "./stack.ts";

const names = defineMessages({
  group: { id: "windowPresets.group", defaultMessage: "Window presets" },
  image: { id: "windowPresets.image", defaultMessage: "Image default" },
  "soft-tissue": { id: "windowPresets.softTissue", defaultMessage: "Soft tissue" },
  lung: { id: "windowPresets.lung", defaultMessage: "Lung" },
  bone: { id: "windowPresets.bone", defaultMessage: "Bone" },
  brain: { id: "windowPresets.brain", defaultMessage: "Brain" },
  invert: { id: "windowPresets.invert", defaultMessage: "Invert" },
  entry: { id: "windowPresets.entry", defaultMessage: "Image" },
  details: { id: "windowPresets.details", defaultMessage: "Show image details" },
  detailsNote: {
    id: "windowPresets.detailsNote",
    defaultMessage: "Off: the window, the zoom and the scale show under the pointer only.",
  },
});

/** The Image entry's icon. */
export const IMAGE_ICON = SunMedium;

const ICONS: Record<string, LucideIcon> = {
  image: SunMedium,
  "soft-tissue": HeartPulse,
  lung: Wind,
  bone: Bone,
  brain: Brain,
};

/** The ID of the image's own window among the presets. */
export const IMAGE_WINDOW = "image";

/** A preset's name (`IMAGE_WINDOW` for the image's own window). */
export function presetName(intl: IntlShape, id: string): string {
  const message = names[id as keyof typeof names];
  return message ? intl.formatMessage(message) : id;
}

/** A window as the overlays show it, rounded: what tells whether a preset is applied. */
export interface ShownWindow {
  readonly width: number;
  readonly center: number;
}

/**
 * A view's range as a window to keep (the workspace's address), to a tenth: opened again, it gives
 * back the same range (exactly for whole-number bounds, whose centre may be a half), where the
 * overlay's rounded window is half a unit off.
 */
export function exactWindow(range: { lower: number; upper: number }): ShownWindow {
  const { windowWidth, windowCenter } = utilities.windowLevel.toWindowLevel(
    range.lower,
    range.upper,
  );
  const tenths = (value: number) => Math.round(value * 10) / 10;
  return { width: tenths(windowWidth), center: tenths(windowCenter) };
}

/**
 * The preset applied to a window shown: the one last chosen while the window is still the one it
 * set, else a preset whose values it has.
 */
export function appliedPreset(
  presets: readonly WindowPreset[],
  shown: ShownWindow | undefined,
  chosen: { readonly id: string; readonly window: ShownWindow } | null,
): string | null {
  if (!shown) return null;
  const same = (a: ShownWindow) =>
    Math.abs(a.width - shown.width) <= 1 && Math.abs(a.center - shown.center) <= 1;
  if (chosen && same(chosen.window)) return chosen.id;
  return presets.find((preset) => same(preset))?.id ?? null;
}

/**
 * The window presets of the Image popover, each with its name and its key (1 the image's own
 * window, 2 to 5 the presets; with Alt in annotation mode, where the digits pick labels), the one
 * applied pressed. With no presets for the modality, the image's own window is the one choice: it
 * undoes a window dragged by hand.
 */
export function WindowPresetButtons({
  presets,
  selected,
  shown,
  onApply,
  guide,
}: {
  readonly presets: readonly WindowPreset[];
  /** The preset applied (`IMAGE_WINDOW` for the image's own window), if any. */
  readonly selected: string | null;
  /** The window on screen, rounded, when known. */
  readonly shown?: ShownWindow | undefined;
  /** Applies a preset; null is the image's own window. */
  readonly onApply: (preset: WindowPreset | null) => void;
  /** The viewer's `data-guide` prefix (`volume`, `stack`). */
  readonly guide: string;
}) {
  const intl = useIntl();
  // Without presets (an MR, a radiograph) the image's own window is still offered; with neither
  // presets nor a window (a colour picture) there is nothing to choose.
  if (presets.length === 0 && !shown) return null;
  const entries = [null, ...presets];
  return (
    <fieldset
      aria-label={intl.formatMessage(names.group)}
      className={`m-0 min-w-0 shrink-0 border-0 p-0 ${TOOL_SET_CLASSES}`}
      data-guide={`${guide}-window`}
    >
      <ToolCaption>{intl.formatMessage(names.group)}</ToolCaption>
      {entries.map((preset, index) => {
        const id = preset?.id ?? IMAGE_WINDOW;
        return (
          <ToolButton
            key={id}
            icon={ICONS[id] ?? SunMedium}
            label={presetName(intl, id)}
            shortcut={`window.preset-${index + 1}`}
            isSelected={selected === id}
            onChange={() => onApply(preset)}
            data-guide={`${guide}-window-${id}`}
          />
        );
      })}
    </fieldset>
  );
}

/** Invert (spec §12): shows the image's grey scale the other way round, in every view of it. */
export function InvertButton({
  inverted,
  onChange,
  guide,
}: {
  readonly inverted: boolean;
  readonly onChange: (inverted: boolean) => void;
  /** The viewer's `data-guide` prefix (`volume`, `stack`). */
  readonly guide: string;
}) {
  const intl = useIntl();
  return (
    <ToolButton
      icon={SunMoon}
      label={intl.formatMessage(names.invert)}
      shortcut="window.invert"
      isSelected={inverted}
      onChange={onChange}
      data-guide={`${guide}-invert`}
    />
  );
}

/**
 * Whether the texts over the image show all the time (`overlayDetail.tsx`), in the Image
 * popover: a choice of this device, the same in every viewer.
 */
export function DetailsButton() {
  const intl = useIntl();
  const shown = useViewerDetails();
  return (
    <ToolButton
      icon={ScanText}
      label={intl.formatMessage(names.details)}
      {...(!shown && { note: intl.formatMessage(names.detailsNote) })}
      isSelected={shown}
      onChange={setViewerDetails}
      data-guide="viewer-details"
    />
  );
}

/**
 * The toolbar's Image entry of a viewer with no window to set (a slide): whether the texts over the
 * image show all the time.
 */
export function ImageEntry({ guide }: { readonly guide: string }) {
  const intl = useIntl();
  const label = intl.formatMessage(names.entry);
  return (
    <ToolbarGroup label={label} section="view" data-guide={`${guide}-image`}>
      <ToolPopover icon={IMAGE_ICON} label={label} data-guide={`${guide}-image-menu`}>
        <DetailsButton />
      </ToolPopover>
    </ToolbarGroup>
  );
}

/** Keys 1 to 5: the image's own window, then the presets in order. */
const PRESET_KEYS = ["1", "2", "3", "4", "5"] as const;

/**
 * The key of a viewer's command whose plain key a task's tool has in annotation mode (the digits
 * pick labels, I interpolates, S arms smart segment): there the annotation's meaning has the
 * plain key and the viewer's moves under Alt, so each key means one thing in each mode.
 */
export function useViewKey(): (key: string) => string {
  const { annotating } = useShell();
  return (key) => (annotating ? `alt+${key}` : key);
}

/**
 * The window presets' and Invert's keys (1 the image's own window, 2 to 5 the presets, I Invert;
 * with Alt in annotation mode), listed in the shortcuts dialog and on the Image popover's rows.
 */
export function useImageKeys({
  enabled,
  group,
  presets,
  onApply,
  invert,
}: {
  readonly enabled: boolean;
  /** The cheat-sheet group (the viewer's). */
  readonly group: string;
  /** Empty when the dropdown is not shown. */
  readonly presets: readonly WindowPreset[] | null;
  readonly onApply: (preset: WindowPreset | null) => void;
  /** Toggles Invert; none when there is no Invert. */
  readonly invert: (() => void) | null;
}): void {
  const intl = useIntl();
  const viewKey = useViewKey();
  const entries = presets === null ? [] : [null, ...presets];
  const slot = (index: number) => {
    const key = PRESET_KEYS[index];
    const entry = entries[index];
    if (!enabled || key === undefined || entry === undefined) return null;
    return {
      id: `window.preset-${key}`,
      keys: viewKey(key),
      label: presetName(intl, entry?.id ?? IMAGE_WINDOW),
      group,
      run: () => onApply(entry),
      fallback: true,
    };
  };
  useShortcut(slot(0));
  useShortcut(slot(1));
  useShortcut(slot(2));
  useShortcut(slot(3));
  useShortcut(slot(4));
  useShortcut(
    enabled && invert
      ? {
          id: "window.invert",
          keys: viewKey("i"),
          label: intl.formatMessage(names.invert),
          group,
          run: invert,
          fallback: true,
        }
      : null,
  );
}
