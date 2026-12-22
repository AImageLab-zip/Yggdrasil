/**
 * A labelmap task in the task panel (spec §6, §12): its labels arm the brush (digits pick them,
 * B arms the task); the brush's modes and slice interpolation are the viewer toolbar's, and the
 * panel holds the armed mode's settings (spec §12): the brush's diameter in millimetres; "Only
 * within a value range", whose bounds are typed or picked from the image (a pick button, then a
 * click on the image), with the value under the pointer shown; for region growing, its tolerance
 * when no range is set, and growing in 3D with its reach. Their explanations are the guide's.
 * Processor proposals for the target, and in a correction stage the readers' masks, can be shown
 * in the viewer and taken as the start of the reader's own mask, in the task's lists
 * (`Proposals`). The mask itself is painted in the volume viewer. Masks of asset-level tasks lie
 * on one image and are painted in the stack viewer, with the brush sized in millimetres, or in
 * pixels on images without a pixel spacing. Every mask shown lists its segments; the reader hides their own
 * and sets how opaque masks are drawn, and shows or hides each label at its own opacity. In
 * annotation mode the reader's own segments are a list of the labels painted, each with its
 * volume, picked by a click and cleared on its own; the whole mask is cleared at the foot.
 */
import { useAnnotationServices } from "@yggdrasil/plugin-api";
import type { Name, Task } from "@yggdrasil/specs";
import { Button, Checkbox, cn, IconButton, Slider, ToggleButton, Tooltip } from "@yggdrasil/ui";
import {
  growTolerance,
  type RangeBound,
  scaledTolerance,
  ToolAction,
  ToolButton,
  toleranceStep,
} from "@yggdrasil/viewer-shell";
import { ChevronLeft, ChevronRight, Copy, CopyCheck, Eye, EyeOff, Pipette } from "lucide-react";
import { type ReactNode, useRef, useState, useSyncExternalStore } from "react";
import { Input, NumberField as RACNumberField } from "react-aria-components";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import type { OpenedAnnotation, Target } from "./api.ts";
import { useAssist } from "./assist.ts";
import { BRUSH_ICONS, BRUSH_MODE_MESSAGES as modeNames } from "./brushModes.ts";
import { ClearButton } from "./ClearButton.tsx";
import { LabelList } from "./LabelChooser.tsx";
import { LabelColoursButton, LabelSwatchButton } from "./LabelColourPicker.tsx";
import { LabelDisplayButton } from "./LabelDisplay.tsx";
import {
  BRUSH_SIZES,
  GROW_REACH,
  GROW_TOLERANCE,
  type LabelmapTask,
  type WorkspaceLabelmaps,
} from "./labelmaps.ts";
import { FieldRow, PanelNote, PanelSection, Segmented } from "./PanelSection.tsx";
import type { ProposalsProps } from "./Proposals.tsx";
import {
  NothingOnSlice,
  SliceScope,
  useMaskCounts,
  useMaskSlice,
  useSliceScope,
} from "./SliceScope.tsx";
import { type AnnotationSession, editable, type SlotState } from "./session.ts";

const messages = defineMessages({
  missing: { id: "labelmap.missing", defaultMessage: "Paint the mask first." },
  mode: { id: "labelmap.mode", defaultMessage: "Brush" },
  brush: { id: "labelmap.mode.brush", defaultMessage: "Paint" },
  eraser: { id: "labelmap.mode.eraser", defaultMessage: "Erase" },
  grow: { id: "labelmap.mode.grow", defaultMessage: "Grow" },
  lasso: { id: "labelmap.mode.lasso", defaultMessage: "Lasso" },
  rectangle: { id: "labelmap.mode.rectangle", defaultMessage: "Rectangle" },
  circle: { id: "labelmap.mode.circle", defaultMessage: "Circle" },
  size: { id: "labelmap.size", defaultMessage: "Brush diameter" },
  from: { id: "labelmap.from", defaultMessage: "From value" },
  to: { id: "labelmap.to", defaultMessage: "To value" },
  ranged: { id: "labelmap.ranged", defaultMessage: "Value range only" },
  pickFrom: { id: "labelmap.pickFrom", defaultMessage: "Pick From" },
  pickTo: { id: "labelmap.pickTo", defaultMessage: "Pick To" },
  noPointerValue: {
    id: "labelmap.noPointerValue",
    defaultMessage: "Hover to read values.",
  },
  tolerance: { id: "labelmap.tolerance", defaultMessage: "Tolerance (±)" },
  grow3d: { id: "labelmap.grow3dToggle", defaultMessage: "Grow in 3D" },
  reach: { id: "labelmap.reach", defaultMessage: "3D reach" },
  label: { id: "labelmap.label", defaultMessage: "Label" },
  framesInterpolated: { id: "labelmap.framesInterpolated", defaultMessage: "Frames interpolated." },
  nothingToInterpolateFrames: {
    id: "labelmap.nothingToInterpolateFrames",
    defaultMessage: "Paint this frame and an earlier one first.",
  },
  openVolume: {
    id: "labelmap.openVolume",
    defaultMessage: "Open in a volume layout to paint.",
  },
  notVolume: {
    id: "labelmap.notVolume",
    defaultMessage: "Not a regular volume: cannot segment.",
  },
  sizeUnknown: {
    id: "labelmap.sizeUnknown",
    defaultMessage: "Image size unknown: cannot show masks.",
  },
  openImage: {
    id: "labelmap.openImage",
    defaultMessage: "Open the series to show masks.",
  },
  showMine: { id: "labelmap.showMine", defaultMessage: "Show my mask" },
  offFrame: {
    id: "labelmap.offFrame",
    defaultMessage: "Annotated frames only (Page Up/Down).",
  },
  frames: { id: "labelmap.frames", defaultMessage: "Frames" },
  opacity: { id: "labelmap.opacity", defaultMessage: "Mask opacity" },
  noSegments: { id: "labelmap.noSegments", defaultMessage: "Nothing segmented." },
  unknownLabel: { id: "labelmap.unknownLabel", defaultMessage: "Unknown label" },
  none: { id: "labelmap.none", defaultMessage: "No mask yet." },
  show: { id: "labelmap.show", defaultMessage: "Show" },
  edit: { id: "labelmap.edit", defaultMessage: "Use" },
  hide: { id: "labelmap.hide", defaultMessage: "Hide" },
  accept: { id: "labelmap.accept", defaultMessage: "Accept" },
  acceptClasses: { id: "labelmap.acceptClasses", defaultMessage: "Classes to accept" },
  changed: {
    id: "labelmap.conflict.changed",
    defaultMessage: "Mask changed elsewhere.",
  },
  deleted: {
    id: "labelmap.conflict.deleted",
    defaultMessage: "Mask deleted elsewhere.",
  },
  keepMine: { id: "labelmap.keepMine", defaultMessage: "Keep mine" },
  painted: { id: "labelmap.painted", defaultMessage: "Labels painted" },
  clearTask: { id: "labelmap.clearTask", defaultMessage: "Clear the mask" },
  clearTaskText: {
    id: "labelmap.clearTaskText",
    defaultMessage: "Removes every label from the mask. Undo restores it.",
  },
  clearLabelText: {
    id: "labelmap.clearLabelText",
    defaultMessage: "Removes this label from the mask. Undo restores it.",
  },
  useSaved: { id: "labelmap.useSaved", defaultMessage: "Use server version" },
  labels: { id: "labelmap.labels", defaultMessage: "Labels" },
  opacityShort: { id: "labelmap.opacityShort", defaultMessage: "Opacity" },
  diameter: { id: "labelmap.diameter", defaultMessage: "Diameter" },
  appliesTo: { id: "labelmap.appliesTo", defaultMessage: "Applies to" },
  slice: { id: "labelmap.appliesTo.slice", defaultMessage: "Slice" },
  volume: { id: "labelmap.appliesTo.volume", defaultMessage: "Volume" },
  range: { id: "labelmap.rangeShort", defaultMessage: "Range" },
  fromShort: { id: "labelmap.fromShort", defaultMessage: "From" },
  toShort: { id: "labelmap.toShort", defaultMessage: "To" },
  toleranceShort: { id: "labelmap.toleranceShort", defaultMessage: "Tolerance" },
  pointerShort: { id: "labelmap.pointerShort", defaultMessage: "Pointer" },
  maskCleared: { id: "labelmap.maskCleared", defaultMessage: "Mask cleared." },
  valueRange: { id: "labelmap.valueRange", defaultMessage: "Value range" },
  display: { id: "labelmap.display", defaultMessage: "Display" },
});
const showLabel = defineMessage<{ name: string }>({
  id: "labelmap.showLabel",
  defaultMessage: "Show {name}",
});
const hideLabel = defineMessage<{ name: string }>({
  id: "labelmap.hideLabel",
  defaultMessage: "Hide {name}",
});
const unreadable = defineMessage<{ code: string }>({
  id: "labelmap.unreadable",
  defaultMessage: "Mask unreadable ({code}).",
});
const unreadableOffline = defineMessage({
  id: "labelmap.unreadableOffline",
  defaultMessage: "Offline: mask will load when back online.",
});
const onFrame = defineMessage<{ frame: number }>({
  id: "labelmap.onFrame",
  defaultMessage: "Mask of frame {frame}",
});
const maskedCount = defineMessage<{ count: number }>({
  id: "labelmap.maskedCount",
  defaultMessage:
    "{count, plural, =0 {no frame has a mask yet} one {# frame with a mask} other {# frames with a mask}}",
});
const previousMasked = defineMessage({
  id: "labelmap.previousMasked",
  defaultMessage: "Previous frame with a mask",
});
const nextMasked = defineMessage({
  id: "labelmap.nextMasked",
  defaultMessage: "Next frame with a mask",
});
const copyFrame = defineMessage<{ frame: number }>({
  id: "labelmap.copyFrame",
  defaultMessage: "Copy mask from frame {frame}",
});
const copiedFrame = defineMessage<{ frame: number }>({
  id: "labelmap.undo.copyFrame",
  defaultMessage: "Copy mask from frame {frame}",
});
const interpolateFrames = defineMessage<{ frame: number }>({
  id: "labelmap.interpolateFrames",
  defaultMessage: "Interpolate from frame {frame}",
});
const interpolatedFrames = defineMessage<{ label: string; frame: number }>({
  id: "labelmap.undo.interpolateFrames",
  defaultMessage: "Interpolate {label} from frame {frame}",
});
const acceptTip = defineMessage<{ count: number }>({
  id: "labelmap.acceptTip",
  defaultMessage:
    "Use its masks of the ticked classes as yours {count, plural, one {here} other {on all # frames without a mask}}",
});
const clearLabel = defineMessage<{ name: string }>({
  id: "labelmap.clearLabel",
  defaultMessage: "Clear {name}",
});
const labelCleared = defineMessage<{ name: string }>({
  id: "labelmap.labelCleared",
  defaultMessage: "{name} cleared.",
});
const clearLabelTitle = defineMessage<{ name: string }>({
  id: "labelmap.clearLabelTitle",
  defaultMessage: "Clear {name}?",
});
const clearTaskTitle = defineMessage<{ task: string }>({
  id: "labelmap.clearTaskTitle",
  defaultMessage: "Clear the mask of {task}?",
});
const pickingMessage = defineMessage<{ bound: RangeBound }>({
  id: "labelmap.picking",
  defaultMessage:
    "{bound, select, lower {Click to set From.} other {Click to set To.}} Esc cancels.",
});
const pointerValue = defineMessage<{ value: string; unit: string }>({
  id: "labelmap.pointerValue",
  defaultMessage: "{unit, select, hu {{value} HU} other {{value}}}",
});
const volumeMessage = defineMessage<{ value: number; unit: string }>({
  id: "labelmap.volume",
  defaultMessage: "{value, number, ::.#} {unit}",
});
/** A label's voxels as a volume (mm³, cm³ from 1000), an area on an image, or a count of pixels. */
function sizeText(
  intl: IntlShape,
  count: number,
  voxelSize: number | null,
  onSeries: boolean,
): string {
  if (voxelSize === null) return intl.formatMessage(volumeMessage, { value: count, unit: "px" });
  const value = count * voxelSize;
  if (!onSeries) return intl.formatMessage(volumeMessage, { value, unit: "mm²" });
  return value >= 1000
    ? intl.formatMessage(volumeMessage, { value: value / 1000, unit: "cm³" })
    : intl.formatMessage(volumeMessage, { value, unit: "mm³" });
}

/** A list row's own small icon button (show or hide a label, clear it). */
const ROW_ACTION = "size-6.5 [&_svg]:size-3.5";

export interface LabelmapTaskFieldProps {
  /** For the label colours chosen on this device. */
  projectId: string;
  task: Task;
  /** The section's target: the series (volume masks) or an image of it (2D masks). */
  target: Target;
  entry: LabelmapTask;
  /** The reader's slot of the task on the section's target. */
  slotKey: string;
  state: SlotState | undefined;
  labelmaps: WorkspaceLabelmaps;
  session: AnnotationSession;
  canWrite: boolean;
  /** Says why the task is not answered, once the reader tried to submit. */
  missing: boolean;
  /** Digits pick this task's labels. */
  active: boolean;
  /**
   * The task's lists of them (one card each), given the field's own controls of each: Show,
   * Use, and the segments of one shown.
   */
  renderProposals: (extra: Pick<ProposalsProps, "actions" | "details">) => ReactNode;
  text: (name: Name) => string;
  /**
   * A video's frames' masks: the annotated frame on screen, whose mask `slotKey` is, or
   * null when the player is on no annotated frame. Undefined for other tasks.
   */
  frame?: number | null;
  /** With `frame`: the frames the reader has masks of, with their slot keys, in order. */
  frames?: readonly { readonly frame: number; readonly key: string }[];
  /**
   * With `frame`: a processor proposal's job's masks on the video's frames (a propagation), each
   * with the reader's slot of its frame, and whether that slot has no mask yet (Accept fills it).
   */
  jobFrames?: (proposal: OpenedAnnotation) => readonly JobFrame[];
  /** Names the task in its first section's heading (outside the switcher, which names it). */
  heading?: string;
}

/** A propagation's mask on a frame, and the reader's slot of that frame. */
export interface JobFrame {
  readonly frame: number;
  readonly key: string;
  readonly proposal: OpenedAnnotation;
  /** The slot has no mask yet and the reader may write it: Accept gives it this mask. */
  readonly free: boolean;
}

const NONE: ReadonlySet<string> = new Set();

export function LabelmapTaskField({
  projectId,
  task,
  target,
  entry,
  slotKey,
  state,
  labelmaps,
  session,
  canWrite,
  missing,
  active,
  renderProposals,
  text,
  frame,
  frames = [],
  jobFrames,
  heading,
}: LabelmapTaskFieldProps) {
  const intl = useIntl();
  const framed = frame !== undefined;
  const [note, setNote] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  // Smart segment, when it is armed on the task: the label buttons pick its label.
  const assist = useAssist();
  const smartOn = assist?.on?.taskId === task.id ? assist.on : null;
  const armed = smartOn
    ? smartOn.labelId
    : labelmaps.tool?.taskId === task.id
      ? labelmaps.tool.labelId
      : null;
  const armedLabel = entry.labels.find(({ id }) => id === armed);
  const armedName = armedLabel ? text(armedLabel.name) : "";
  const { brush, geometry, store } = labelmaps;
  const working = store.state(slotKey);
  const loadError = store.loadError(slotKey);
  const onSeries = task.level === "series";
  // Where masks of the target lie, once known: the volume, or the image's pixel grid.
  const on = labelmaps.geometryOf(target);
  const canPaint =
    canWrite &&
    (onSeries ? geometry !== undefined && geometry !== null : on !== undefined && on !== null);
  const writable = canPaint && frame !== null && state !== undefined && editable(state);
  const millimetres = labelmaps.millimetres(target);
  // On a volume, the labels painted follow the slice of the current view (`SliceScope.tsx`).
  const sliceScope = useSliceScope(target);
  const mask =
    labelmaps.layer.labelmaps.find(({ key }) => key === slotKey)?.labelmap ??
    store.labelmap(slotKey) ??
    null;
  const onSlice = useMaskSlice(onSeries ? mask : null, onSeries ? sliceScope.slice : null);
  // An image's mask: its labels' areas follow the strokes, not the copy saved after them.
  const live = useMaskCounts(onSeries ? null : mask);

  let place: string | null = null;
  if (!onSeries) {
    if (on === null) place = intl.formatMessage(messages.sizeUnknown);
    else if (on === undefined) place = intl.formatMessage(messages.openImage);
    else if (frame === null && canWrite) place = intl.formatMessage(messages.offFrame);
  } else if (geometry === undefined) place = intl.formatMessage(messages.openVolume);
  else if (geometry === null) place = intl.formatMessage(messages.notVolume);
  const hasMask = state?.value !== undefined || working !== undefined;
  // A video's: the reader's mask of the nearest earlier frame, to copy onto this one.
  const previous =
    framed && frame !== null && writable
      ? frames.filter((item) => item.frame < frame).at(-1)
      : undefined;
  const [copying, setCopying] = useState(false);
  // The classes the reader unticked, by proposal group (a job's masks, or one proposal).
  const [unticked, setUnticked] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const groupOf = (proposal: OpenedAnnotation) => proposal.row.provenance.job ?? proposal.row.id;
  /**
   * A processor proposal's masks: its job's on every frame of a video, else the proposal
   * alone on this slot.
   */
  const masksOf = (proposal: OpenedAnnotation): readonly JobFrame[] => {
    const all = framed && jobFrames ? jobFrames(proposal) : [];
    if (all.length > 0) return all;
    const free = writable && state?.value === undefined && !working?.dirty && !working?.saving;
    return [{ frame: frame ?? 0, key: slotKey, proposal, free }];
  };
  /** The task's labels the masks hold, in the task's order. */
  const classesOf = (items: readonly JobFrame[]) => {
    const held = new Set<string>();
    for (const { proposal } of items) {
      if (proposal.body === undefined) continue;
      for (const { label } of entry.type.labelmap.segments(proposal.body as never)) held.add(label);
    }
    return entry.labels.filter(({ id }) => held.has(id));
  };
  /** A body's segments with the task's colours and names. */
  const segmentsOf = (body: object | undefined) =>
    body === undefined
      ? []
      : entry.type.labelmap.segments(body as never).map(({ value, label }) => {
          const known = entry.labels.find(({ id }) => id === label);
          return {
            value,
            label,
            known: known !== undefined,
            color: known?.color ?? "#9A9A9A",
            name: known ? text(known.name) : intl.formatMessage(messages.unknownLabel),
          };
        });
  const segmentList = (body: object | undefined, guide: string) => {
    const segments = segmentsOf(body);
    if (segments.length === 0) {
      return (
        <p className="text-xs text-fg-muted" data-guide={guide}>
          {intl.formatMessage(messages.noSegments)}
        </p>
      );
    }
    return (
      <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs" data-guide={guide}>
        {segments.map((segment) => (
          <li key={segment.value} className="flex items-center" data-label={segment.label}>
            {segment.known ? (
              <LabelSwatchButton
                projectId={projectId}
                taskId={task.id}
                labels={entry.labels}
                text={text}
                labelId={segment.label}
                color={segment.color}
                name={segment.name}
              />
            ) : (
              <span
                aria-hidden
                className="me-1.5 inline-block size-2.5 shrink-0"
                style={{ backgroundColor: segment.color }}
              />
            )}
            {segment.name}
          </li>
        ))}
      </ul>
    );
  };

  /** Each proposal's controls: a processor's Show and Accept with its classes; a reader's Show and Use. */
  const proposalControls: Pick<ProposalsProps, "actions" | "details"> = {
    actions: (proposal) => {
      const shown = labelmaps.shown.has(proposal.row.id);
      if (proposal.row.provenance.actor.kind !== "processor") {
        // A reader's mask the reader corrects: shown, or copied to start theirs.
        return (
          <>
            <ToolButton
              icon={shown ? Eye : EyeOff}
              label={intl.formatMessage(shown ? messages.hide : messages.show)}
              isSelected={shown}
              onChange={() => labelmaps.toggle(proposal.row.id)}
              isDisabled={!on || proposal.body === undefined}
              className="size-control [&_svg]:size-4"
              data-guide="labelmap-proposal-show"
            />
            {writable && state?.value === undefined && !working?.dirty && (
              <IconButton
                variant="primary"
                icon={CopyCheck}
                label={intl.formatMessage(messages.edit)}
                onPress={() => {
                  setStartError(null);
                  labelmaps
                    .start(slotKey, proposal)
                    .catch((error: unknown) => setStartError(errorMessage(intl, error)));
                }}
                isDisabled={proposal.body === undefined}
                data-guide="labelmap-proposal-edit"
              />
            )}
          </>
        );
      }
      // A processor's: its masks on every frame (a video), shown or hidden and accepted at once.
      const items = masksOf(proposal);
      const free = canPaint ? items.filter((item) => item.free) : [];
      const off = unticked.get(groupOf(proposal)) ?? NONE;
      const keep = new Set(
        classesOf(items)
          .map(({ id }) => id)
          .filter((id) => !off.has(id)),
      );
      return (
        <>
          <ToolButton
            icon={shown ? Eye : EyeOff}
            label={intl.formatMessage(shown ? messages.hide : messages.show)}
            isSelected={shown}
            onChange={() =>
              labelmaps.setShown(
                items.map((item) => item.proposal.row.id),
                !shown,
              )
            }
            isDisabled={!on || proposal.body === undefined}
            className="size-control [&_svg]:size-4"
            data-guide="labelmap-proposal-show"
          />
          {free.length > 0 && (
            <Tooltip content={intl.formatMessage(acceptTip, { count: free.length })}>
              <Button
                variant="primary"
                className="px-2"
                onPress={() => labelmaps.accept(free, keep)}
                isDisabled={keep.size === 0}
                data-guide="labelmap-proposal-accept"
              >
                <CopyCheck aria-hidden />
                {intl.formatMessage(messages.accept)}
              </Button>
            </Tooltip>
          )}
        </>
      );
    },
    details: (proposal) => {
      const processor = proposal.row.provenance.actor.kind === "processor";
      const items = processor ? masksOf(proposal) : [];
      // Before Accept: the classes to keep, all ticked at first.
      const choosing = canPaint && items.some((item) => item.free);
      const group = groupOf(proposal);
      const off = unticked.get(group) ?? NONE;
      return (
        <>
          {choosing ? (
            <ul
              className="flex flex-wrap gap-x-3 gap-y-1"
              aria-label={intl.formatMessage(messages.acceptClasses)}
              data-guide="labelmap-proposal-classes"
            >
              {classesOf(items).map((label) => (
                <li key={label.id}>
                  <Checkbox
                    className="text-xs"
                    isSelected={!off.has(label.id)}
                    onChange={(selected) =>
                      setUnticked((previous) => {
                        const next = new Set(previous.get(group) ?? NONE);
                        if (selected) next.delete(label.id);
                        else next.add(label.id);
                        return new Map(previous).set(group, next);
                      })
                    }
                    data-label={label.id}
                  >
                    <span
                      aria-hidden
                      className="inline-block size-2.5 shrink-0"
                      style={{ backgroundColor: label.color }}
                    />
                    {text(label.name)}
                  </Checkbox>
                </li>
              ))}
            </ul>
          ) : (
            labelmaps.shown.has(proposal.row.id) &&
            proposal.body !== undefined &&
            segmentList(proposal.body, "labelmap-proposal-segments")
          )}
          {labelmaps.unreadable(proposal.row.id) && (
            <p
              role="alert"
              className="text-xs text-error-fg"
              data-guide="labelmap-proposal-unreadable"
            >
              {intl.formatMessage(unreadable, {
                code: labelmaps.unreadable(proposal.row.id) ?? "",
              })}
            </p>
          )}
        </>
      );
    },
  };

  const segments = state?.value != null ? segmentsOf(state.value as object) : [];
  const voxels = new Map(
    state?.value != null
      ? entry.type.labelmap
          .segments(state.value as never)
          .map(({ label, voxels }) => [label, voxels ?? 0] as const)
      : [],
  );
  const voxelSize =
    on && millimetres ? on.spacing[0] * on.spacing[1] * (onSeries ? on.spacing[2] : 1) : null;
  const followsSlice = onSlice !== null && on !== undefined && on !== null;
  const slicePixel =
    onSlice && on && millimetres
      ? on.spacing.reduce((area, side, axis) => (axis === onSlice.axis ? area : area * side), 1)
      : null;
  const sliceCount = (labelId: string) =>
    onSlice?.counts.get(entry.labels.findIndex(({ id }) => id === labelId) + 1) ?? 0;
  // Labels painted: on the saved mask, or, on the slice shown or the image, in the strokes not
  // saved yet.
  const painted = new Set([
    ...segments.map(({ label }) => label),
    ...(live
      ? entry.labels.filter((_, index) => (live.get(index + 1) ?? 0) > 0).map(({ id }) => id)
      : []),
    ...(followsSlice
      ? entry.labels.filter(({ id }) => sliceCount(id) > 0).map(({ id }) => id)
      : []),
  ]);
  /** What a label measures: its volume (area on an image), or its area on the slice shown. */
  const sizeOf = (labelId: string): string | undefined => {
    if (!painted.has(labelId)) return undefined;
    if (followsSlice) {
      const count = sliceCount(labelId);
      if (count === 0) return "–";
      return slicePixel === null
        ? intl.formatMessage(volumeMessage, { value: count, unit: "px" })
        : intl.formatMessage(volumeMessage, { value: count * slicePixel, unit: "mm²" });
    }
    if (live) {
      const count = live.get(entry.labels.findIndex(({ id }) => id === labelId) + 1) ?? 0;
      return count === 0 ? "–" : sizeText(intl, count, voxelSize, onSeries);
    }
    const count = voxels.get(labelId);
    return count === undefined ? "…" : sizeText(intl, count, voxelSize, onSeries);
  };
  const ToolIcon = BRUSH_ICONS[brush.mode];
  const tool = writable && !smartOn;
  // What the armed tool needs at every stroke: its size, where growing applies and how far.
  const sized = brush.mode === "brush" || brush.mode === "eraser";
  const grows = onSeries && brush.mode === "grow";
  const tolerant = brush.mode === "grow" && !brush.ranged;
  const ranges = tool && (brush.mode === "brush" || brush.mode === "grow");
  const { range } = brush;
  const number = (value: number) => intl.formatNumber(value, { maximumFractionDigits: 2 });
  return (
    <div
      className="flex flex-col"
      data-guide="labelmap-task"
      // The reader's working copy: held (painting can start), not readable, or still loading.
      data-mask={working ? "ready" : loadError ? "error" : "loading"}
    >
      {/* The labels stay in sight at the top: what is painted, and the one armed. */}
      <PanelSection
        title={heading ?? intl.formatMessage(messages.labels)}
        data-guide="labelmap-painted"
        actions={
          <>
            {onSeries && sliceScope.offered && hasMask && (
              <SliceScope scope={sliceScope.scope} onChange={sliceScope.setScope} />
            )}
            <LabelDisplayButton
              taskId={task.id}
              labels={entry.labels}
              text={text}
              display={labelmaps.labelDisplay}
              setDisplay={labelmaps.setLabelDisplay}
            />
            <LabelColoursButton
              projectId={projectId}
              taskId={task.id}
              labels={entry.labels}
              text={text}
            />
            {writable && hasMask && (
              <ClearButton
                title={intl.formatMessage(clearTaskTitle, { task: text(task.name) })}
                label={intl.formatMessage(messages.clearTask)}
                description={intl.formatMessage(messages.clearTaskText)}
                // One step of the undo stack: done at once, with Undo offered.
                undoable={intl.formatMessage(messages.maskCleared)}
                onClear={() =>
                  labelmaps.clear(slotKey, null, intl.formatMessage(messages.clearTask)) ===
                  "painted"
                }
                data-guide="labelmap-clear"
              />
            )}
          </>
        }
      >
        {place && <PanelNote data-guide="labelmap-unavailable">{place}</PanelNote>}
        <LabelList
          taskId={task.id}
          label={intl.formatMessage(messages.label)}
          labels={entry.labels}
          name={(label) => text(label.name)}
          armed={armed}
          onArm={(id) => {
            if (smartOn) {
              if (id === null) assist?.disarm();
              else assist?.setLabel(id);
            } else if (id === null) labelmaps.disarm();
            else labelmaps.arm(task.id, id);
          }}
          isDisabled={!writable}
          errorMessage={missing ? intl.formatMessage(messages.missing) : undefined}
          active={active}
          guide="labelmap"
          size={(label) => sizeOf(label.id)}
          actionCount={writable ? 2 : 1}
          actions={(label) => {
            const name = text(label.name);
            const shown = labelmaps.labelDisplay(task.id, label.id).visible;
            return (
              <>
                {writable && painted.has(label.id) && (
                  <ClearButton
                    title={intl.formatMessage(clearLabelTitle, { name })}
                    label={intl.formatMessage(clearLabel, { name })}
                    description={intl.formatMessage(messages.clearLabelText)}
                    undoable={intl.formatMessage(labelCleared, { name })}
                    onClear={() =>
                      labelmaps.clear(
                        slotKey,
                        label.id,
                        intl.formatMessage(clearLabel, { name }),
                      ) === "painted"
                    }
                    data-guide="labelmap-clear-label"
                  />
                )}
                <ToolAction
                  icon={shown ? Eye : EyeOff}
                  label={intl.formatMessage(shown ? hideLabel : showLabel, { name })}
                  placement="start"
                  className={ROW_ACTION}
                  onPress={() => labelmaps.setLabelDisplay(task.id, label.id, { visible: !shown })}
                  data-guide="labelmap-label-visible"
                />
              </>
            );
          }}
        />
        {followsSlice &&
          segments.length > 0 &&
          !segments.some(({ label }) => sliceCount(label) > 0) && <NothingOnSlice />}
        {loadError && (
          <PanelNote role="alert" tone="error">
            {loadError === "offline"
              ? intl.formatMessage(unreadableOffline)
              : intl.formatMessage(unreadable, { code: loadError })}
          </PanelNote>
        )}
      </PanelSection>
      {/* Directly under them, the armed tool's own settings and nothing else. */}
      {tool && (sized || grows || tolerant) && (
        <PanelSection
          title={intl.formatMessage(modeNames[brush.mode])}
          icon={ToolIcon}
          data-guide="labelmap-settings"
        >
          {sized && (
            <Slider
              layout="row"
              label={intl.formatMessage(messages.diameter)}
              unit={millimetres ? "mm" : "px"}
              minValue={BRUSH_SIZES.min}
              maxValue={BRUSH_SIZES.max}
              step={1}
              value={brush.size}
              onChange={(value) => labelmaps.setBrush({ size: value })}
              className="px-3"
              data-guide="labelmap-size"
            />
          )}
          {grows && (
            <>
              <FieldRow label={intl.formatMessage(messages.appliesTo)}>
                <Segmented
                  label={intl.formatMessage(messages.appliesTo)}
                  value={brush.grow3d ? "volume" : "slice"}
                  onChange={(value) => labelmaps.setBrush({ grow3d: value === "volume" })}
                  options={[
                    { id: "slice", label: intl.formatMessage(messages.slice) },
                    { id: "volume", label: intl.formatMessage(messages.volume) },
                  ]}
                  data-guide="labelmap-grow3d"
                />
              </FieldRow>
              {brush.grow3d && (
                <Slider
                  layout="row"
                  label={intl.formatMessage(messages.reach)}
                  unit="mm"
                  minValue={GROW_REACH.min}
                  maxValue={GROW_REACH.max}
                  step={1}
                  value={brush.reach}
                  onChange={(reach) => labelmaps.setBrush({ reach })}
                  className="px-3"
                  data-guide="labelmap-reach"
                />
              )}
            </>
          )}
          {tolerant && <GrowTolerance labelmaps={labelmaps} />}
        </PanelSection>
      )}
      {/* A conflict needs the reader now: it shows itself. */}
      {state?.conflict && (
        <div
          className="m-3 flex flex-col gap-2 rounded-control border border-warn/40 bg-warn/10 p-2.5"
          data-guide="annotation-conflict"
        >
          <p className="text-xs">{intl.formatMessage(messages[state.conflict.reason])}</p>
          <div className="flex gap-2">
            <Button
              variant="primary"
              onPress={() => session.resolve(slotKey, "mine")}
              data-guide="keep-mine"
            >
              {intl.formatMessage(messages.keepMine)}
            </Button>
            <Button
              onPress={() => {
                // The strokes go too, with their device draft.
                store.discard(slotKey);
                session.resolve(slotKey, "theirs");
              }}
              data-guide="use-saved"
            >
              {intl.formatMessage(messages.useSaved)}
            </Button>
          </div>
        </div>
      )}
      {/* The rest is secondary: rows that open in place and remember their state. */}
      {framed && (
        <PanelSection
          title={intl.formatMessage(messages.frames)}
          disclosure={{ id: "labelmap-frames", defaultOpen: true }}
          data-guide="labelmap-frames"
        >
          <div className="flex flex-col gap-1.5 px-3">
            <MaskedFrames frame={frame} frames={frames} />
            {previous && (
              <Button
                className="self-start text-xs"
                isDisabled={copying}
                onPress={() => {
                  setCopying(true);
                  const label = intl.formatMessage(copiedFrame, { frame: previous.frame + 1 });
                  void labelmaps
                    .copyFrame(slotKey, previous.key, label)
                    .finally(() => setCopying(false));
                }}
                data-guide="labelmap-copy-frame"
              >
                <Copy aria-hidden />
                {intl.formatMessage(copyFrame, { frame: previous.frame + 1 })}
              </Button>
            )}
            {tool && previous && (
              <Button
                className="min-w-0 self-start wrap-break-word"
                isDisabled={!armed || brush.mode === "eraser" || copying}
                onPress={() => {
                  const label = intl.formatMessage(interpolatedFrames, {
                    label: armedName,
                    frame: previous.frame + 1,
                  });
                  setCopying(true);
                  void labelmaps
                    .interpolateFrames(slotKey, previous.key, label)
                    .then((result) =>
                      setNote(
                        intl.formatMessage(
                          result === "painted"
                            ? messages.framesInterpolated
                            : messages.nothingToInterpolateFrames,
                        ),
                      ),
                    )
                    .finally(() => setCopying(false));
                }}
                data-guide="labelmap-interpolate-frames"
              >
                {intl.formatMessage(interpolateFrames, { frame: previous.frame + 1 })}
              </Button>
            )}
          </div>
          {note && (
            <PanelNote role="status" data-guide="labelmap-note">
              {note}
            </PanelNote>
          )}
        </PanelSection>
      )}
      {ranges && (
        <PanelSection
          title={intl.formatMessage(messages.valueRange)}
          disclosure={{
            id: "labelmap-range",
            // Picking a bound on the image is under way: its row says so.
            attention: labelmaps.picking !== null,
            ...(brush.ranged && {
              summary: `${range.lower === undefined ? "…" : number(range.lower)} – ${
                range.upper === undefined ? "…" : number(range.upper)
              }`,
            }),
          }}
          data-guide="labelmap-range"
        >
          <ValueRangeSettings labelmaps={labelmaps} armed={armed !== null} />
        </PanelSection>
      )}
      {on && (
        <PanelSection
          title={intl.formatMessage(messages.display)}
          disclosure={{
            id: "labelmap-display",
            summary: intl.formatNumber(labelmaps.opacity, { style: "percent" }),
          }}
          data-guide="labelmap-display"
        >
          <div className={cn("flex items-center gap-1", hasMask ? "pe-1.5" : "pe-3")}>
            <Slider
              layout="row"
              label={intl.formatMessage(messages.opacityShort)}
              unit="%"
              minValue={0}
              maxValue={100}
              step={5}
              value={Math.round(labelmaps.opacity * 100)}
              onChange={(value) => labelmaps.setOpacity(value / 100)}
              className="min-w-0 flex-1 ps-3"
              data-guide="labelmap-opacity"
            />
            {hasMask && (
              <ToolButton
                icon={labelmaps.visible(slotKey) ? Eye : EyeOff}
                label={intl.formatMessage(messages.showMine)}
                placement="start"
                className={ROW_ACTION}
                isSelected={labelmaps.visible(slotKey)}
                onChange={(visible) => {
                  // A video's: every frame's mask.
                  for (const key of framed ? frames.map((item) => item.key) : []) {
                    labelmaps.setVisible(key, visible);
                  }
                  labelmaps.setVisible(slotKey, visible);
                }}
                data-guide="labelmap-visible"
              />
            )}
          </div>
        </PanelSection>
      )}
      {renderProposals(proposalControls)}
      {startError && (
        <PanelNote role="alert" tone="error">
          {startError}
        </PanelNote>
      )}
    </div>
  );
}

/**
 * Region grow's tolerance without a range (spec §12), the grow tool's own setting: in Hounsfield
 * units on a CT, from 0 to 1000 (100 until set); on other images, from 0 to the image's value
 * range (8 % of it until set), kept as a share of the range so that it suits the next image too.
 */
function GrowTolerance({ labelmaps }: { labelmaps: WorkspaceLabelmaps }) {
  const intl = useIntl();
  const { brush } = labelmaps;
  const values = useSyncExternalStore(labelmaps.values.subscribe, labelmaps.values.get);
  const pointed = useSyncExternalStore(labelmaps.pointer.subscribe, labelmaps.pointer.get);
  const label = intl.formatMessage(messages.toleranceShort);
  if (scaledTolerance(values)) {
    const { span } = values;
    return (
      <Slider
        layout="row"
        className="px-3"
        label={label}
        minValue={0}
        maxValue={span}
        step={toleranceStep(span)}
        formatOptions={{ maximumFractionDigits: 2 }}
        value={growTolerance(brush, values)}
        onChange={(tolerance) =>
          labelmaps.setBrush({ toleranceShare: Math.min(1, Math.max(0, tolerance / span)) })
        }
        data-guide="labelmap-tolerance"
      />
    );
  }
  return (
    <Slider
      layout="row"
      className="px-3"
      label={label}
      // Whether the image's values are Hounsfield units, as last read.
      {...((values?.hounsfield ?? pointed?.hounsfield ?? false) && { unit: "HU" })}
      minValue={GROW_TOLERANCE.min}
      maxValue={GROW_TOLERANCE.max}
      step={1}
      value={brush.tolerance}
      onChange={(tolerance) => labelmaps.setBrush({ tolerance })}
      data-guide="labelmap-tolerance"
    />
  );
}

/**
 * The value range of the brush and of region growing (spec §12): "Only within a value range" and,
 * when on, From and To, each typed or picked on the image (its pipette, then a click on the image;
 * Escape cancels). Off, growing takes the value clicked ± the tolerance. The value under the
 * pointer shows while either applies, in Hounsfield units on a CT.
 */
function ValueRangeSettings({
  labelmaps,
  armed,
}: {
  labelmaps: WorkspaceLabelmaps;
  /** A label is armed: the image can be clicked to pick a bound. */
  armed: boolean;
}) {
  const intl = useIntl();
  const { brush, picking } = labelmaps;
  const { range } = brush;
  const pointed = useSyncExternalStore(labelmaps.pointer.subscribe, labelmaps.pointer.get);
  // Whether the image's values are Hounsfield units, as the pointer last read them.
  const hounsfield = useRef(false);
  if (pointed) hounsfield.current = pointed.hounsfield;
  const unit = hounsfield.current ? "hu" : "plain";
  const number = (value: number) => intl.formatNumber(value, { maximumFractionDigits: 2 });
  const row = (which: RangeBound) => (
    <FieldRow
      label={intl.formatMessage(which === "lower" ? messages.fromShort : messages.toShort)}
      className="pe-1.5"
    >
      <RACNumberField
        aria-label={intl.formatMessage(which === "lower" ? messages.from : messages.to)}
        value={range[which] ?? Number.NaN}
        onChange={(value) =>
          labelmaps.setBrush({
            range: { ...range, [which]: Number.isFinite(value) ? value : undefined },
          })
        }
        className="min-w-0 flex-1"
        data-guide={which === "lower" ? "labelmap-from" : "labelmap-to"}
      >
        <Input className="h-7 w-full min-w-0 rounded-control border border-line-strong/50 bg-ink-950/50 px-2 text-end font-mono text-xs text-fg tabular-nums outline-none data-focused:border-fg" />
      </RACNumberField>
      <OptionToggle
        icon={Pipette}
        label={intl.formatMessage(which === "lower" ? messages.pickFrom : messages.pickTo)}
        isSelected={picking === which}
        isDisabled={!armed}
        onChange={(selected) => labelmaps.setPicking(selected ? which : null)}
        data-guide={which === "lower" ? "labelmap-pick-from" : "labelmap-pick-to"}
      />
    </FieldRow>
  );
  return (
    <div className="flex flex-col">
      <FieldRow label={intl.formatMessage(messages.range)}>
        <Checkbox
          isSelected={brush.ranged}
          onChange={(ranged) => {
            labelmaps.setBrush({ ranged });
            if (!ranged) labelmaps.setPicking(null);
          }}
          className="min-w-0"
          data-guide="labelmap-ranged"
        >
          <span className="sr-only">{intl.formatMessage(messages.ranged)}</span>
        </Checkbox>
        {brush.ranged && (
          <span className="min-w-0 wrap-anywhere font-mono text-xs text-fg tabular-nums">
            {range.lower === undefined ? "…" : number(range.lower)} –{" "}
            {range.upper === undefined ? "…" : number(range.upper)}
            {unit === "hu" ? " HU" : ""}
          </span>
        )}
      </FieldRow>
      {brush.ranged && (
        <>
          {row("lower")}
          {row("upper")}
        </>
      )}
      {(brush.ranged || brush.mode === "grow") && (
        <FieldRow label={intl.formatMessage(messages.pointerShort)}>
          <span
            className="min-w-0 wrap-anywhere font-mono text-xs text-fg tabular-nums"
            title={
              pointed
                ? intl.formatMessage(pointerValue, { value: number(pointed.value), unit })
                : intl.formatMessage(messages.noPointerValue)
            }
            data-guide="labelmap-pointer-value"
          >
            {pointed ? `${number(pointed.value)}${unit === "hu" ? " HU" : ""}` : "–"}
          </span>
        </FieldRow>
      )}
      {picking && (
        <PanelNote role="status" data-guide="labelmap-picking">
          {intl.formatMessage(pickingMessage, { bound: picking })}
        </PanelNote>
      )}
    </div>
  );
}

/**
 * An on-off setting of the brush or the mask as an icon, its name in a tooltip (the guide says
 * what it does).
 */
function OptionToggle({
  icon: Icon,
  label,
  ...props
}: {
  icon: typeof Eye;
  label: string;
  isSelected: boolean;
  isDisabled?: boolean;
  onChange: (selected: boolean) => void;
  "data-guide"?: string;
}) {
  return (
    <Tooltip content={label} placement="bottom">
      <ToggleButton {...props} aria-label={label} className="w-control px-0">
        <Icon aria-hidden />
      </ToggleButton>
    </Tooltip>
  );
}

/**
 * A video task's frames with a mask, in one line whatever their number: the frame on screen,
 * how many frames have one, and a step to the previous or next of them.
 */
function MaskedFrames({
  frame,
  frames,
}: {
  frame: number | null | undefined;
  frames: readonly { readonly frame: number; readonly key: string }[];
}) {
  const intl = useIntl();
  const { media } = useAnnotationServices();
  // Where the player is, read when a step is pressed (it may be between annotated frames).
  const here = () => media?.position()?.frame ?? frame ?? 0;
  const step = (direction: -1 | 1) => {
    const at = here();
    const to =
      direction < 0
        ? frames.filter((item) => item.frame < at).at(-1)
        : frames.find((item) => item.frame > at);
    if (to) media?.seek(to.frame);
  };
  const before = frame === null || frame === undefined || frames.some((i) => i.frame < frame);
  const after = frame === null || frame === undefined || frames.some((i) => i.frame > frame);
  return (
    <div className="flex min-w-0 items-center gap-1" data-guide="labelmap-masked-frames">
      <p className="min-w-0 flex-1 wrap-break-word text-xs">
        {frame !== null && frame !== undefined && (
          <span className="font-medium" data-guide="labelmap-frame">
            {intl.formatMessage(onFrame, { frame: frame + 1 })}
          </span>
        )}
        {frame !== null && frame !== undefined && " · "}
        <span className="text-fg-muted" data-guide="labelmap-frame-count">
          {intl.formatMessage(maskedCount, { count: frames.length })}
        </span>
      </p>
      {frames.length > 0 && (
        <>
          <IconButton
            icon={ChevronLeft}
            label={intl.formatMessage(previousMasked)}
            className="size-6.5 rtl:-scale-x-100 [&_svg]:size-3.5"
            isDisabled={!media || !before}
            onPress={() => step(-1)}
            data-guide="labelmap-frame-previous"
          />
          <IconButton
            icon={ChevronRight}
            label={intl.formatMessage(nextMasked)}
            className="size-6.5 rtl:-scale-x-100 [&_svg]:size-3.5"
            isDisabled={!media || !after}
            onPress={() => step(1)}
            data-guide="labelmap-frame-next"
          />
        </>
      )}
    </div>
  );
}
